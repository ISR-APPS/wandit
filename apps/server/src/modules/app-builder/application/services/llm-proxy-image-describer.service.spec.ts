import type { ProviderMetadata } from "ai";
import { MockLanguageModelV4, MockProviderV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { TokenUsageQuote } from "../../../metering/domain/model-pricing";
import {
	IMAGE_DESCRIBER_MODEL,
	LlmProxyImageDescriber,
} from "./llm-proxy-image-describer.service";

// The price-table quote of the answer: 1 000 input and 200 output tokens for 1 100 micros.
const QUOTE: TokenUsageQuote = {
	costUsdMicros: 1_100,
	credits: 4,
	pricingSnapshot: {
		cacheReadUsdMicrosPerMTok: null,
		cacheWriteUsdMicrosPerMTok: null,
		imageUsdMicros: null,
		inputUsdMicrosPerMTok: 500_000,
		modelId: IMAGE_DESCRIBER_MODEL,
		modelType: "language",
		outputUsdMicrosPerMTok: 3_000_000,
		provider: "google",
		refreshedAt: "2026-11-01T00:00:00.000Z",
		source: "seed",
		transcriptionUsdMicrosPerSecond: null,
		usdMicrosPerCredit: 35_000,
	},
	usage: {
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		inputTokens: 1_000,
		outputTokens: 200,
		uncachedInputTokens: 1_000,
	},
};

// One model answer and the cost and the id that the describer must take from it.
type DescriberCase = {
	name: string;
	providerMetadata: ProviderMetadata;
	/** The response metadata of the model answer. Undefined on the gateway path. */
	response: { id: string } | undefined;
	usdMicros: number;
	gatewayUsdMicros: number | null;
	generationId: string;
};

afterEach(() => {
	globalThis.AI_SDK_DEFAULT_PROVIDER = undefined;
});

describe("LlmProxyImageDescriber", () => {
	it.each<DescriberCase>([
		{
			name: "bills the gateway cost and keeps the gateway generation id on the Vercel path",
			providerMetadata: {
				gateway: {
					cost: "0.0021",
					marketCost: "0.0018",
					generationId: "gen_describe_1",
				},
			},
			// Like @ai-sdk/gateway: the answer has no response id, so the AI SDK makes a local `aitxt-` id.
			response: undefined,
			usdMicros: 2_100,
			gatewayUsdMicros: 2_100,
			generationId: "gen_describe_1",
		},
		{
			name: "bills the price-table cost and keeps the response id when the answer has no gateway cost",
			providerMetadata: { openrouter: { generationId: "gen-openrouter-1" } },
			response: { id: "gen-openrouter-1" },
			usdMicros: 1_100,
			gatewayUsdMicros: null,
			generationId: "gen-openrouter-1",
		},
	])("$name", async ({
		providerMetadata,
		response,
		usdMicros,
		gatewayUsdMicros,
		generationId,
	}) => {
		// The describer passes a bare model id on the Vercel path. The AI SDK resolves it through this global provider.
		globalThis.AI_SDK_DEFAULT_PROVIDER = new MockProviderV4({
			languageModels: {
				[IMAGE_DESCRIBER_MODEL]: new MockLanguageModelV4({
					doGenerate: {
						content: [{ type: "text", text: "A blue button." }],
						finishReason: { unified: "stop", raw: "stop" },
						usage: {
							inputTokens: {
								total: 1_000,
								noCache: 1_000,
								cacheRead: 0,
								cacheWrite: 0,
							},
							outputTokens: { total: 200, text: 200, reasoning: 0 },
						},
						providerMetadata,
						response,
						warnings: [],
					},
				}),
			},
		});
		const describer = new LlmProxyImageDescriber({
			quoteTokenUsage: async () => QUOTE,
		});

		const description = await describer.describe(
			{ mediaType: "image/png", bytes: Buffer.from("png-bytes") },
			{ userId: "user-1", organizationId: null },
		);

		expect(description).toMatchObject({
			usdMicros,
			gatewayUsdMicros,
			generationId,
		});
	});

	it("aborts generateText when the caller AbortSignal is aborted", async () => {
		let receivedSignal: AbortSignal | undefined;
		globalThis.AI_SDK_DEFAULT_PROVIDER = new MockProviderV4({
			languageModels: {
				[IMAGE_DESCRIBER_MODEL]: new MockLanguageModelV4({
					doGenerate: async (options) => {
						receivedSignal = options.abortSignal;
						if (options.abortSignal?.aborted) {
							throw options.abortSignal.reason ?? new Error("Aborted");
						}
						return {
							content: [{ type: "text", text: "ok" }],
							finishReason: { unified: "stop", raw: "stop" },
							usage: {
								inputTokens: {
									total: 10,
									noCache: 10,
									cacheRead: 0,
									cacheWrite: 0,
								},
								outputTokens: { total: 5, text: 5, reasoning: 0 },
							},
							warnings: [],
						};
					},
				}),
			},
		});
		const describer = new LlmProxyImageDescriber({
			quoteTokenUsage: async () => QUOTE,
		});
		const controller = new AbortController();
		controller.abort(new Error("client disconnected"));

		await expect(
			describer.describe(
				{ mediaType: "image/png", bytes: Buffer.from("png-bytes") },
				{ userId: "user-1", organizationId: null },
				controller.signal,
			),
		).rejects.toThrow("client disconnected");
		expect(receivedSignal?.aborted).toBe(true);
	});
});
