/**
 * Reports the live spend of a page build and closes its usage after all provider references become durable.
 * The page-build task calls `reportPageBuildSpend` and `pageBuildCreditStopError` after each step,
 * and the close helpers on each terminal path.
 * These helpers call the capture buffer, the model prices, and the metering service without Nest.
 */
import type { GenerationCaptureBuffer } from "../modules/ai-chat/agent/site-builder/generation-capture-buffer";
import type { SiteBuildMeteringStep } from "../modules/ai-chat/agent/site-builder/site-builder-agent";
import { fromOpenRouterModelId } from "../modules/ai-provider/domain/llm-provider";
import { InsufficientCreditsError } from "../modules/credits/domain/errors/insufficient-credits.error";
import type {
	MeteringService,
	RunBudget,
} from "../modules/metering/application/services/metering.service";
import type { ModelPricingService } from "../modules/metering/application/services/model-pricing.service";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import { TaggedBuildError } from "../modules/pages/domain/build-failure";

type BuilderMeteringService = Pick<MeteringService, "refund" | "settle">;
type BuilderMeteringLogger = Pick<Console, "info">;

/**
 * A terminal page-build path may settle only after every observed provider
 * generation has been persisted. Returning false deliberately leaves the
 * reservation open for the scheduled recovery task.
 */
export async function flushPageBuildGenerationsForSettlement(
	buffer: GenerationCaptureBuffer | null,
	onFailure: (error: unknown) => void,
): Promise<boolean> {
	try {
		await buffer?.flush();
		return true;
	} catch (error) {
		onFailure(error);
		return false;
	}
}

/** Settles one model, refunds unused work, and leaves mixed-model usage for reconciliation. */
export async function closeBuilderMetering(
	meteringService: BuilderMeteringService,
	event: Pick<AiUsageEvent, "id">,
	steps: readonly SiteBuildMeteringStep[],
	failedProviderGenerationObserved: boolean,
	logger: BuilderMeteringLogger,
): Promise<void> {
	if (steps.length === 0) {
		// Failed provider evidence needs reconciliation even when the SDK records no usage step.
		if (failedProviderGenerationObserved) {
			return;
		}

		await meteringService.refund(event.id, "page_build_no_provider_usage");
		return;
	}

	const modelIds = steps.map((step) =>
		fromOpenRouterModelId(step.model.modelId),
	);
	const models = new Set(modelIds);

	// One price cannot represent a fallback chain. Reconciliation prices each recorded generation.
	// LIMIT: a fallback build holds its credits until the stale-reservation sweep reconciles them. Upgrade: settle each model's steps with its own price.
	if (models.size > 1) {
		logger.info(
			`Builder metering spans multiple models (${[...models].join(", ")}); reconciliation will settle each captured generation`,
		);
		return;
	}

	const settlementModel = modelIds[0];
	if (!settlementModel) {
		throw new Error("Builder metering step has no model identifier");
	}

	const usage = sumStepUsage(steps);
	const providers = new Set(steps.map((step) => step.model.provider));

	await meteringService.settle(event.id, {
		modelId: settlementModel,
		pricing: "token",
		provider: providers.size === 1 ? steps[0]?.model.provider : "multiple",
		rawUsage: { steps: steps.map((step) => step.usage) },
		usage,
	});
}

/**
 * Reports the catalog price of the steps so far as the live spend of the hold, in cc.
 * The page-build task stops the build when the returned pool or member budget is 0 or less.
 * A guard value only: settle and reconcile still make the bill. Throws ModelPriceUnavailableError for a model with no price.
 */
export async function reportPageBuildSpend(
	deps: {
		metering: Pick<MeteringService, "reportLiveSpend">;
		pricing: Pick<ModelPricingService, "quoteTokenUsage">;
	},
	eventId: string,
	steps: readonly SiteBuildMeteringStep[],
): Promise<{ budget: RunBudget; liveSpendCredits: number }> {
	// A fallback build mixes models, and each model has its own price.
	const stepsByModel = Map.groupBy(steps, (step) =>
		fromOpenRouterModelId(step.model.modelId),
	);
	let liveSpendCredits = 0;

	for (const [modelId, modelSteps] of stepsByModel) {
		const quote = await deps.pricing.quoteTokenUsage(
			modelId,
			sumStepUsage(modelSteps),
		);
		liveSpendCredits += quote.credits;
	}

	const budget = await deps.metering.reportLiveSpend(eventId, liveSpendCredits);

	return { budget, liveSpendCredits };
}

/**
 * Returns the reason that stops a page build, or null while the budget has credits. Amounts are in cc.
 * The pool stop is a 402 (insufficient_credits). The member stop is tagged member_limit (403).
 * Both classify as kind billing, so a stop opens no Sentry issue.
 */
export function pageBuildCreditStopError(
	budget: RunBudget,
	liveSpendCredits: number,
): Error | null {
	// Product rule: a build stops when the payer pool or the monthly member limit has no credits left.
	if (budget.poolCredits <= 0) {
		return new InsufficientCreditsError(liveSpendCredits, budget.poolCredits);
	}

	if (budget.memberCredits !== null && budget.memberCredits <= 0) {
		return new TaggedBuildError(
			"Workspace member credit limit reached during the page build",
			"member_limit",
		);
	}

	return null;
}

/** Adds the token usage of the steps. The settle and the live spend report price this sum. */
function sumStepUsage(steps: readonly SiteBuildMeteringStep[]) {
	return steps.reduce(
		(total, step) => {
			const inputTokens = step.usage.inputTokens ?? 0;
			const cacheReadTokens = step.usage.inputTokenDetails.cacheReadTokens ?? 0;
			const cacheWriteTokens =
				step.usage.inputTokenDetails.cacheWriteTokens ?? 0;
			const noCacheTokens =
				step.usage.inputTokenDetails.noCacheTokens ??
				Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);

			return {
				inputTokenDetails: {
					cacheReadTokens:
						total.inputTokenDetails.cacheReadTokens + cacheReadTokens,
					cacheWriteTokens:
						total.inputTokenDetails.cacheWriteTokens + cacheWriteTokens,
					noCacheTokens: total.inputTokenDetails.noCacheTokens + noCacheTokens,
				},
				inputTokens: total.inputTokens + inputTokens,
				outputTokens: total.outputTokens + (step.usage.outputTokens ?? 0),
			};
		},
		{
			inputTokenDetails: {
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				noCacheTokens: 0,
			},
			inputTokens: 0,
			outputTokens: 0,
		},
	);
}
