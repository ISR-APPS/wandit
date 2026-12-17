/**
 * Describes one image in text for a builder model whose hosts cannot read images.
 * `LlmProxyService` calls `describe` when it rewrites a request for such a model.
 * It makes one AI SDK call to `IMAGE_DESCRIBER_MODEL`. The cost is the gateway cost of the call,
 * else the price of the tokens from `ModelPricingService`.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/nestjs";
import { type FinishReason, generateText } from "ai";

import {
	createLlmModel,
	withLlmAttribution,
} from "../../../ai-provider/domain/llm-provider";
import { ModelPricingService } from "../../../metering/application/services/model-pricing.service";
import { gatewayGenerationId } from "../../../metering/domain/metering";
import type { TokenUsageQuote } from "../../../metering/domain/model-pricing";
import type { LlmTokenUsage } from "../../domain/anthropic-sse-usage";
import { aiSdkGatewayCostUsdMicros } from "../../domain/app-ai-request";

/**
 * The vision model of the describer. The gateway lists it (`model-prices.seed.json`),
 * it reads images, and it costs $0.50 input and $3 output per million tokens.
 */
export const IMAGE_DESCRIBER_MODEL = "google/gemini-3-flash";

/** The `provider` of the `llm_proxy_requests` row of one description. */
export const IMAGE_DESCRIBER_PROVIDER = "google";

// 30 s. The builder request waits for the description, and Claude Code retries a slow request.
const IMAGE_DESCRIBER_TIMEOUT_MS = 30_000;

// 3 000 tokens, at most $0.009 per image. A full page with its text needs about 1 500.
// Thinking tokens count against this cap too, so the call sets a low thinking level.
const IMAGE_DESCRIBER_MAX_OUTPUT_TOKENS = 3_000;

const IMAGE_DESCRIBER_PROMPT = [
	"Describe this image for a coding agent that cannot see it. The agent builds or changes an app from your text.",
	"Give the layout from top to bottom and from left to right: regions, columns, and the position of each part.",
	"Copy every visible text verbatim, in quotes.",
	"Give each color as a hex code: backgrounds, text, borders, buttons, and gradients.",
	"Name each UI component: buttons, inputs, cards, lists, tabs, icons, images, and charts.",
	"Give the sizes and the spacing in pixels, as an estimate.",
	"Give the state: selected, disabled, hover, focus, errors, empty states, and loading states.",
	"If the image is a photo or an illustration, describe its subject, style, and colors.",
	"Write only the description, with no preamble.",
].join("\n");

/** One image of a builder request, from a base64 `image` block. */
export type DescribedImage = {
	/** `source.media_type` of the block, for example `image/png`. */
	mediaType: string;
	/** The decoded bytes of `source.data`. */
	bytes: Buffer;
};

/** The workspace that pays for the description, from the run token claims. */
export type DescriberPayer = {
	userId: string;
	/** Null for a personal workspace. */
	organizationId: string | null;
};

/** The answer of one description, with the cost that the turn pays. */
export type ImageDescription = {
	/** The description, trimmed. Can be empty when the model answered nothing. */
	text: string;
	/** Token counts in the `llm_proxy_requests` form. `inputTokens` holds only the uncached input. */
	usage: LlmTokenUsage;
	/**
	 * Billed cost in USD micros: `gatewayUsdMicros`, else the price-table cost of the tokens.
	 * Null when neither is available: the error is already logged.
	 */
	usdMicros: number | null;
	/** Real cost that the Vercel AI Gateway reports, in USD micros. Null on OpenRouter or when the answer has none. */
	gatewayUsdMicros: number | null;
	/** "length" when the text stops at `IMAGE_DESCRIBER_MAX_OUTPUT_TOKENS`. The caller then marks the text as cut. */
	finishReason: FinishReason;
	/**
	 * For the `upstream_request_id` of the row. The gateway generation id (`gen_...`) on the Vercel path,
	 * else the response id of the provider. The reconcile sweep looks up a `gen_` row that has no gateway cost.
	 */
	generationId: string;
	/** Wall time of the describer call, in milliseconds. */
	latencyMs: number;
};

/** The describer of the LLM proxy; see file header. */
@Injectable()
export class LlmProxyImageDescriber {
	private readonly logger = new Logger(LlmProxyImageDescriber.name);

	constructor(
		// The Pick keeps the seam small. A spec passes a plain fake.
		@Inject(ModelPricingService)
		private readonly pricing: Pick<ModelPricingService, "quoteTokenUsage">,
	) {}

	/**
	 * The description of `image`. Combines any caller `abortSignal` with the
	 * 30 s timeout so a cancelled proxy request aborts the describer call too.
	 * A model error or a timeout throws: the caller puts a fixed text instead.
	 */
	async describe(
		image: DescribedImage,
		payer: DescriberPayer,
		abortSignal?: AbortSignal,
	): Promise<ImageDescription> {
		const startedAt = Date.now();
		// The gateway tags the call with the builder turn operation and the user.
		const meteringContext = {
			operation: "agent_session" as const,
			organizationId: payer.organizationId,
			userId: payer.userId,
		};
		const timeoutSignal = AbortSignal.timeout(IMAGE_DESCRIBER_TIMEOUT_MS);
		const combinedSignal =
			abortSignal === undefined
				? timeoutSignal
				: AbortSignal.any([abortSignal, timeoutSignal]);
		const result = await generateText({
			abortSignal: combinedSignal,
			maxOutputTokens: IMAGE_DESCRIBER_MAX_OUTPUT_TOKENS,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: IMAGE_DESCRIBER_PROMPT },
						{ type: "image", image: image.bytes, mediaType: image.mediaType },
					],
				},
			],
			// No LLM task is for the proxy. "chat" keeps the describer on the default provider.
			model: createLlmModel(IMAGE_DESCRIBER_MODEL, {
				context: meteringContext,
				task: "chat",
			}),
			providerOptions: withLlmAttribution(
				// Gemini 3 Flash thinks at "high" by default, and the thinking can use most of the output cap.
				{ google: { thinkingConfig: { thinkingLevel: "low" } } },
				meteringContext,
				"chat",
			),
			telemetry: { functionId: "llm_proxy_image_description" },
		});

		const gatewayUsdMicros = aiSdkGatewayCostUsdMicros(result.providerMetadata);
		// The quote also gives the token counts of the row, so it runs when the gateway cost is known.
		let quote: TokenUsageQuote | null = null;
		try {
			quote = await this.pricing.quoteTokenUsage(
				IMAGE_DESCRIBER_MODEL,
				result.usage,
			);
		} catch (error) {
			// The description is good, so the request goes on. Without a gateway cost, a missing price loses this charge, so alert.
			this.logger.error("llm-proxy.image-describer.price-failed", {
				message: getErrorMessage(error),
				model: IMAGE_DESCRIBER_MODEL,
			});
			Sentry.captureException(error, {
				tags: { feature: "llm-proxy", model: IMAGE_DESCRIBER_MODEL },
			});
		}
		return {
			text: result.text.trim(),
			usage: {
				inputTokens:
					quote?.usage.uncachedInputTokens ?? result.usage.inputTokens ?? 0,
				outputTokens:
					quote?.usage.outputTokens ?? result.usage.outputTokens ?? 0,
				cacheReadTokens: quote?.usage.cacheReadTokens ?? 0,
				cacheWriteTokens: quote?.usage.cacheWriteTokens ?? 0,
				cacheWrite5mTokens: 0,
			},
			// Product rule (F5): the gateway cost wins. The price table bills only an answer without it.
			usdMicros: gatewayUsdMicros ?? quote?.costUsdMicros ?? null,
			gatewayUsdMicros,
			finishReason: result.finishReason,
			// The gateway path drops the provider id, so `response.id` is a local `aitxt-` id there.
			generationId:
				gatewayGenerationId(result.providerMetadata) ?? result.response.id,
			latencyMs: Date.now() - startedAt,
		};
	}
}
