/**
 * Provider price table for the V2 LLM proxy, in USD per million tokens.
 * `LlmProxyService` bills a request at this price only when the gateway
 * reports no cost for it. The turn estimates of `harness-price-table.ts`
 * and the models list also read the table. Pure data and math; no I/O.
 */
import {
	type BuilderModelKey,
	type BuilderModelsResponse,
	type BuilderTierId,
	type BuilderTierOption,
	isStandardModel,
	LEGACY_BUILDER_MODEL_KEY,
	type LlmModelPrice,
	STANDARD_MODEL_IDS,
	TYPICAL_TURN_USAGE,
} from "@wandit/contracts";

import type { LlmTokenUsage } from "./anthropic-sse-usage";

// 1 USD in the unit the tables and Redis counters carry.
const MICROS_PER_USD = 1_000_000n;

// Token counts per million-token unit, same scale as `usdPerMTok` fields.
const TOKENS_PER_MTOK = 1_000_000n;

/**
 * One price row per allow-listed model. `cacheWriteUsdPerMTok` is the
 * 1-hour cache-write rate. `priceUsdMicros` bills a 5-minute write on an
 * `anthropic` row at 1.25x input instead. Rows marked ESTIMATE wait on WANDIT-151's
 * measurements; add a row for `V2_DEFAULT_MODEL` when it is picked. When you
 * change a row, bump `HARNESS_PRICE_TABLE_VERSION` in
 * modules/metering/domain/harness-price-table.ts.
 * The builder model slider shows only the tier models of `BUILDER_TIERS`
 * (apps/web, app-builder lib/helpers.ts). A row `<id>-fast` is the Fast mode
 * of the tier model `<id>`.
 */
export const LLM_MODEL_PRICES: readonly LlmModelPrice[] = [
	{
		// Above 200,000 prompt tokens, Anthropic bills 2x input/cache and 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-sonnet-5",
		inputUsdPerMTok: 2,
		outputUsdPerMTok: 10,
		cacheReadUsdPerMTok: 0.2,
		cacheWriteUsdPerMTok: 4,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 4,
			outputUsdPerMTok: 15,
			cacheReadUsdPerMTok: 0.4,
			cacheWriteUsdPerMTok: 8,
		},
	},
	{
		// The builder default since 2026-09-25 (Zack). Vercel AI Gateway list
		// prices read that day. Cache write is the 1-hour rate, 2x input.
		// Above 200,000 prompt tokens: 2x input/cache, 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-opus-5.5",
		inputUsdPerMTok: 4,
		outputUsdPerMTok: 20,
		cacheReadUsdPerMTok: 0.2,
		cacheWriteUsdPerMTok: 8,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 8,
			outputUsdPerMTok: 30,
			cacheReadUsdPerMTok: 0.4,
			cacheWriteUsdPerMTok: 16,
		},
	},
	{
		// Vercel AI Gateway list prices read 2026-10-06: 2x the Opus 5.5 rates.
		// The gateway lists the 5-minute cache write ($10). This row uses the
		// 1-hour rate, 2x input, like the Opus 5.5 row.
		// Above 200,000 prompt tokens: 2x input/cache, 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-opus-5.5-fast",
		inputUsdPerMTok: 8,
		outputUsdPerMTok: 40,
		cacheReadUsdPerMTok: 0.4,
		cacheWriteUsdPerMTok: 16,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 16,
			outputUsdPerMTok: 60,
			cacheReadUsdPerMTok: 0.8,
			cacheWriteUsdPerMTok: 32,
		},
	},
	{
		// ESTIMATE: WANDIT-151 measures the real Opus rate before billing on it.
		// Above 200,000 prompt tokens: 2x input/cache, 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-opus-5",
		inputUsdPerMTok: 5,
		outputUsdPerMTok: 25,
		cacheReadUsdPerMTok: 0.5,
		cacheWriteUsdPerMTok: 10,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 10,
			outputUsdPerMTok: 37.5,
			cacheReadUsdPerMTok: 1,
			cacheWriteUsdPerMTok: 20,
		},
	},
	{
		// Gateway list prices read 2026-11-03: 2x the Opus 5 rates. Anthropic
		// is the only host. Its `/endpoints` row shows the Opus 5 rates, so
		// this row uses the higher list rates. Cache write is the 1-hour rate,
		// 2x input, like the Opus 5.5 rows.
		// Above 200,000 prompt tokens: 2x input/cache, 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-opus-5-fast",
		inputUsdPerMTok: 10,
		outputUsdPerMTok: 50,
		cacheReadUsdPerMTok: 1,
		cacheWriteUsdPerMTok: 20,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 20,
			outputUsdPerMTok: 75,
			cacheReadUsdPerMTok: 2,
			cacheWriteUsdPerMTok: 40,
		},
	},
	{
		// Gateway list prices read 2026-11-03, the same on Anthropic, Bedrock,
		// and Vertex. The gateway lists the 5-minute cache write ($12.50).
		// This row uses the 1-hour rate, 2x input, like the Opus 5.5 rows.
		// Above 200,000 prompt tokens: 2x input/cache, 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-fable-5.1",
		inputUsdPerMTok: 10,
		outputUsdPerMTok: 50,
		cacheReadUsdPerMTok: 0.25,
		cacheWriteUsdPerMTok: 20,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 20,
			outputUsdPerMTok: 75,
			cacheReadUsdPerMTok: 0.5,
			cacheWriteUsdPerMTok: 40,
		},
	},
	{
		// Paper Instruments list prices read 2026-10-17 (docs billing page).
		// Reasoning bills as output. Paper has no cache-write rate, so a
		// cache-creation token bills as plain input.
		provider: "paperinstruments",
		modelId: "paperinstruments/ultramarine-1-flash",
		inputUsdPerMTok: 0.15,
		outputUsdPerMTok: 0.5,
		cacheReadUsdPerMTok: 0.03,
		cacheWriteUsdPerMTok: 0.15,
	},
	{
		// Gateway rates read 2026-11-19 (/v1/models/<id>/endpoints). The list
		// rate is $0.30 / $1.20. The gateway tries our Fireworks key first:
		// $0.30 / $1.20, cache read $0.006. Then Baseten at the same rates,
		// cache read $0.007. Cache read is the Baseten rate, the higher of the
		// two. Cache write has no rate, so it bills as input.
		// This rate bills only a request without a gateway cost (an abort, an
		// upstream outside the gateway). A fallback host with system keys can
		// bill another rate there. The Fireworks US zone bills $0.45 / $1.80,
		// cache read $0.009.
		provider: "deepseek",
		modelId: "deepseek/deepseek-v4.1-flash-1017",
		inputUsdPerMTok: 0.3,
		outputUsdPerMTok: 1.2,
		cacheReadUsdPerMTok: 0.007,
		cacheWriteUsdPerMTok: 0.3,
	},
	{
		// Gateway rates read 2026-11-19. Baseten is the only host. Cache write
		// has no rate, so it bills as input.
		provider: "deepseek",
		modelId: "deepseek/deepseek-v4.1-flash-1017-fast",
		inputUsdPerMTok: 0.6,
		outputUsdPerMTok: 2.4,
		cacheReadUsdPerMTok: 0.014,
		cacheWriteUsdPerMTok: 0.6,
	},
	{
		// Gateway rates read 2026-11-03 (/v1/models/<id>/endpoints). The gateway
		// tries our Fireworks key first: $1.40 / $4.40, the list rate. Fireworks
		// bills cache read at $0.26, above the $0.14 list rate (Baseten), so
		// this row uses $0.26. Cache write has no rate, so it bills as input.
		// This rate bills only a request without a gateway cost (an abort, an
		// upstream outside the gateway). A fallback host with system keys can
		// bill more there, for example Bedrock at $1.68 / $5.28.
		provider: "zai",
		modelId: "zai/glm-5.3",
		inputUsdPerMTok: 1.4,
		outputUsdPerMTok: 4.4,
		cacheReadUsdPerMTok: 0.26,
		cacheWriteUsdPerMTok: 1.4,
	},
	{
		// Gateway rates read 2026-11-03. Baseten bills the list rate: $2.10 /
		// $6.60, cache read $0.21. Alibaba bills $2.80 / $8.80, cache read $0.56.
		// Fireworks does not host this model, so the gateway can pick either
		// host first. This row uses the higher Alibaba rates. Cache write has
		// no rate, so it bills as input.
		provider: "zai",
		modelId: "zai/glm-5.3-fast",
		inputUsdPerMTok: 2.8,
		outputUsdPerMTok: 8.8,
		cacheReadUsdPerMTok: 0.56,
		cacheWriteUsdPerMTok: 2.8,
	},
	{
		// Gateway rates read 2026-10-22: the same on Fireworks, Baseten, and
		// Z.ai. Cache write has no rate, so it bills as input.
		provider: "zai",
		modelId: "zai/glm-5.3-flash",
		inputUsdPerMTok: 0.15,
		outputUsdPerMTok: 0.5,
		cacheReadUsdPerMTok: 0.03,
		cacheWriteUsdPerMTok: 0.15,
	},
	{
		// Gateway list prices read 2026-11-03, the same on Google and Vertex.
		// Cache write has no rate, so it bills as input.
		provider: "google",
		modelId: "google/gemini-4-argon",
		inputUsdPerMTok: 2,
		outputUsdPerMTok: 10,
		cacheReadUsdPerMTok: 0.1,
		cacheWriteUsdPerMTok: 2,
	},
	{
		// Gateway list prices read 2026-11-19, the same on Google and Vertex.
		// Cache write has no rate, so it bills as input, like the Argon row.
		// This rate bills only a request without a gateway cost (an abort, an
		// upstream outside the gateway). The Vertex US and EU zones bill 10%
		// more ($1.65 / $8.25, cache read $0.0825). The row uses the global rate.
		provider: "google",
		modelId: "google/gemini-4-hydrogen",
		inputUsdPerMTok: 1.5,
		outputUsdPerMTok: 7.5,
		cacheReadUsdPerMTok: 0.075,
		cacheWriteUsdPerMTok: 1.5,
	},
	{
		// Gateway list prices read 2026-11-19, the same on Google and Vertex.
		// The gateway lists a cache-write rate of $3, equal to input.
		// This rate bills only a request without a gateway cost (an abort, an
		// upstream outside the gateway). The Vertex US and EU zones bill 10%
		// more ($3.30 / $16.50, cache read $0.165). The row uses the global rate.
		provider: "google",
		modelId: "google/gemini-4-neon",
		inputUsdPerMTok: 3,
		outputUsdPerMTok: 15,
		cacheReadUsdPerMTok: 0.15,
		cacheWriteUsdPerMTok: 3,
	},
	{
		// Gateway list prices read 2026-11-03, the same on OpenAI and Azure.
		// From 272,001 prompt tokens the gateway bills 2x input, cache read,
		// and cache write, and 1.5x output (`*_tiers`, read 2026-11-17).
		provider: "openai",
		modelId: "openai/gpt-6.1-terra",
		inputUsdPerMTok: 1,
		outputUsdPerMTok: 5,
		cacheReadUsdPerMTok: 0.05,
		cacheWriteUsdPerMTok: 1.25,
		longContext: {
			aboveTokens: 272_000,
			inputUsdPerMTok: 2,
			outputUsdPerMTok: 7.5,
			cacheReadUsdPerMTok: 0.1,
			cacheWriteUsdPerMTok: 2.5,
		},
	},
	{
		// Gateway list prices read 2026-11-03: 2x the Terra rates. OpenAI is
		// the only host. Its `/endpoints` row shows the Terra rates and a
		// `priority` tier at $2 / $10, so this row uses the higher list rates.
		// From 272,001 prompt tokens the gateway bills $4 / $15, and 2x cache
		// read and cache write (`*_tiers`, read 2026-11-17).
		provider: "openai",
		modelId: "openai/gpt-6.1-terra-fast",
		inputUsdPerMTok: 2,
		outputUsdPerMTok: 10,
		cacheReadUsdPerMTok: 0.1,
		cacheWriteUsdPerMTok: 2.5,
		longContext: {
			aboveTokens: 272_000,
			inputUsdPerMTok: 4,
			outputUsdPerMTok: 15,
			cacheReadUsdPerMTok: 0.2,
			cacheWriteUsdPerMTok: 5,
		},
	},
	{
		// Gateway list prices read 2026-11-09. From 100,001 prompt tokens the
		// gateway bills 5x every rate. Cache write is the 1-hour rate, 2x input.
		// priceUsdMicros bills a 5-minute write at 1.25x input, which is the
		// list rate of $0.125.
		provider: "anthropic",
		modelId: "anthropic/claude-haiku-5.5",
		inputUsdPerMTok: 0.1,
		outputUsdPerMTok: 0.5,
		cacheReadUsdPerMTok: 0.01,
		cacheWriteUsdPerMTok: 0.2,
		longContext: {
			aboveTokens: 100_000,
			inputUsdPerMTok: 0.5,
			outputUsdPerMTok: 2.5,
			cacheReadUsdPerMTok: 0.05,
			cacheWriteUsdPerMTok: 1,
		},
	},
	{
		// ESTIMATE: WANDIT-151 measures the real Haiku rate before billing on it.
		// Above 200,000 prompt tokens: 2x input/cache, 1.5x output.
		provider: "anthropic",
		modelId: "anthropic/claude-haiku-4-5",
		inputUsdPerMTok: 1,
		outputUsdPerMTok: 5,
		cacheReadUsdPerMTok: 0.1,
		cacheWriteUsdPerMTok: 2,
		longContext: {
			aboveTokens: 200_000,
			inputUsdPerMTok: 2,
			outputUsdPerMTok: 7.5,
			cacheReadUsdPerMTok: 0.2,
			cacheWriteUsdPerMTok: 4,
		},
	},
];

// Suffix that Claude Code appends to request a 1M context window.
const ONE_MILLION_CONTEXT_SUFFIX = "[1m]";

// Threshold for 1M-context eligibility in `modelSupports1mContext`.
const ONE_MILLION_CONTEXT_TOKENS = 1_000_000;

/**
 * Context window size in tokens per allow-listed model id.
 * Every row supports 1M tokens except `anthropic/claude-haiku-4-5` (200K).
 */
export const LLM_MODEL_CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([
	["anthropic/claude-sonnet-5", 1_000_000],
	["anthropic/claude-opus-5.5", 1_000_000],
	["anthropic/claude-opus-5.5-fast", 1_000_000],
	["anthropic/claude-opus-5", 1_000_000],
	["anthropic/claude-opus-5-fast", 1_000_000],
	["anthropic/claude-fable-5.1", 1_000_000],
	["paperinstruments/ultramarine-1-flash", 1_000_000],
	["deepseek/deepseek-v4.1-flash-1017", 1_000_000],
	["deepseek/deepseek-v4.1-flash-1017-fast", 1_000_000],
	["zai/glm-5.3", 1_000_000],
	["zai/glm-5.3-fast", 1_000_000],
	["zai/glm-5.3-flash", 1_000_000],
	["google/gemini-4-argon", 1_000_000],
	["google/gemini-4-hydrogen", 1_000_000],
	["google/gemini-4-neon", 1_000_000],
	["openai/gpt-6.1-terra", 1_000_000],
	["openai/gpt-6.1-terra-fast", 1_000_000],
	["anthropic/claude-haiku-5.5", 1_000_000],
	["anthropic/claude-haiku-4-5", 200_000],
]);

// Strips a trailing `[1m]` suffix when present.
function strip1mSuffix(modelId: string): string {
	return modelId.endsWith(ONE_MILLION_CONTEXT_SUFFIX)
		? modelId.slice(0, -ONE_MILLION_CONTEXT_SUFFIX.length)
		: modelId;
}

/**
 * True when `modelId` (with or without a `[1m]` suffix) has a context window
 * of at least 1,000,000 tokens. Unknown models return false.
 */
export function modelSupports1mContext(modelId: string): boolean {
	const windowTokens = LLM_MODEL_CONTEXT_WINDOWS.get(strip1mSuffix(modelId));
	return (
		windowTokens !== undefined && windowTokens >= ONE_MILLION_CONTEXT_TOKENS
	);
}

// Converts a dollars-per-MTok field into micros-per-MTok without float
// error; exact for any price with at most 6 decimals.
function microsPerMTok(usdPerMTok: number): bigint {
	return BigInt(Math.round(usdPerMTok * Number(MICROS_PER_USD)));
}

/**
 * The price row for one allow-list model id, or undefined. The proxy
 * refuses to forward a model this returns undefined for.
 */
export function llmModelPrice(modelId: string): LlmModelPrice | undefined {
	return LLM_MODEL_PRICES.find((row) => row.modelId === modelId);
}

/**
 * The tier model id of a model id: `<id>-fast` maps to `<id>` when `<id>` has
 * a price row. Any other id comes back unchanged. The chat model lock of
 * `TurnsService.create` compares these ids. Web mirrors it in `baseModelIdOf`.
 */
export function baseModelIdOf(modelId: string): string {
	const baseModelId = modelId.replace(/-fast$/, "");
	return baseModelId !== modelId && llmModelPrice(baseModelId) !== undefined
		? baseModelId
		: modelId;
}

/**
 * Cost of one request in USD micros, integer math throughout. Rounds the
 * total up so a partial million-token unit never underbills. Accepts a `[1m]`
 * suffix when the model supports 1M context. A prompt above
 * `longContext.aboveTokens` bills every token at the long-context rates.
 * On an `anthropic` row, `usage.cacheWrite5mTokens` bill at 1.25x input.
 * Returns null when the model has no price row — the caller still writes the usage row.
 */
export function priceUsdMicros(
	modelId: string,
	usage: LlmTokenUsage,
): number | null {
	const stripped = strip1mSuffix(modelId);
	const price =
		llmModelPrice(modelId) ??
		(stripped !== modelId && modelSupports1mContext(stripped)
			? llmModelPrice(stripped)
			: undefined);
	if (price === undefined) {
		return null;
	}
	// The provider picks the rate from the whole prompt, cached tokens included.
	const promptTokens =
		usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
	const rates =
		price.longContext !== undefined &&
		promptTokens > price.longContext.aboveTokens
			? price.longContext
			: price;
	// Anthropic bills a 5-minute cache write at 1.25x input and a 1-hour write
	// at 2x input (the row rate). Claude Code sends 5-minute TTLs by default.
	// Other rows have one cache-write rate. The upstream sends the split, so
	// min() stops a split above the total from billing extra tokens.
	const fiveMinuteWrites =
		price.provider === "anthropic"
			? Math.min(usage.cacheWrite5mTokens ?? 0, usage.cacheWriteTokens)
			: 0;
	const oneHourWrites = usage.cacheWriteTokens - fiveMinuteWrites;
	// All terms carry a factor of 4, so the 1.25x rate (5/4) stays exact.
	const numerator =
		4n *
			(BigInt(usage.inputTokens) * microsPerMTok(rates.inputUsdPerMTok) +
				BigInt(usage.outputTokens) * microsPerMTok(rates.outputUsdPerMTok) +
				BigInt(usage.cacheReadTokens) *
					microsPerMTok(rates.cacheReadUsdPerMTok) +
				BigInt(oneHourWrites) * microsPerMTok(rates.cacheWriteUsdPerMTok)) +
		5n * BigInt(fiveMinuteWrites) * microsPerMTok(rates.inputUsdPerMTok);
	const denominator = 4n * TOKENS_PER_MTOK;
	// Ceiling division: any token fraction rounds up to a whole micro.
	return Number((numerator + denominator - 1n) / denominator);
}

/**
 * Server-only mapping from each public builder tier to its base gateway model.
 * The browser receives only opaque tier ids and relative cost ratios.
 */
export const BUILDER_TIER_MODELS: readonly {
	id: BuilderTierId;
	modelId: string;
}[] = [
	{ id: "standard", modelId: STANDARD_MODEL_IDS[0] },
	{ id: "high", modelId: "openai/gpt-6.1-terra" },
	{ id: "max", modelId: "google/gemini-4-neon" },
	{ id: "nuclear", modelId: "anthropic/claude-opus-5.5" },
];

const FAST_SUFFIX = "-fast";
// Cost ratios show one decimal below 10 and whole numbers from 10.
const COST_RATIO_WHOLE_FROM = 10;

/**
 * Maps a raw gateway model id to its opaque public key, or `legacy` for a
 * retired model stored on an older chat. Never returns a provider or model name.
 */
export function toPublicBuilderModelKey(
	rawModelId: string | null,
): BuilderModelKey | typeof LEGACY_BUILDER_MODEL_KEY | null {
	if (rawModelId === null) {
		return null;
	}
	for (const tier of BUILDER_TIER_MODELS) {
		if (rawModelId === tier.modelId) {
			return tier.id;
		}
		if (rawModelId === `${tier.modelId}${FAST_SUFFIX}`) {
			return `${tier.id}${FAST_SUFFIX}`;
		}
	}
	return LEGACY_BUILDER_MODEL_KEY;
}

/**
 * Resolves an opaque public tier key (`standard`, `nuclear-fast`, etc.) to its
 * real gateway model id, or null for any unknown or raw provider string.
 */
export function resolvePublicBuilderModelId(picked: string): string | null {
	for (const tier of BUILDER_TIER_MODELS) {
		if (picked === tier.id) {
			return tier.modelId;
		}
		if (picked === `${tier.id}${FAST_SUFFIX}`) {
			const fastModelId = `${tier.modelId}${FAST_SUFFIX}`;
			return llmModelPrice(fastModelId) !== undefined ? fastModelId : null;
		}
	}
	return null;
}

/** Cost of one typical turn on a price row; used only for tier cost ratios. */
function typicalTurnCostOf(price: LlmModelPrice): number {
	const usage = TYPICAL_TURN_USAGE;
	const promptTokens =
		usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
	const rates =
		price.longContext !== undefined &&
		promptTokens > price.longContext.aboveTokens
			? price.longContext
			: price;
	return (
		usage.inputTokens * rates.inputUsdPerMTok +
		usage.outputTokens * rates.outputUsdPerMTok +
		usage.cacheReadTokens * rates.cacheReadUsdPerMTok +
		usage.cacheWriteTokens * rates.cacheWriteUsdPerMTok
	);
}

/** Rounded typical-turn cost ratio of `price` over `basePrice`. */
function costRatioOf(
	price: LlmModelPrice | undefined,
	basePrice: LlmModelPrice | undefined,
): number | undefined {
	if (price === undefined || basePrice === undefined) {
		return undefined;
	}
	const baseCost = typicalTurnCostOf(basePrice);
	if (baseCost === 0) {
		return undefined;
	}
	const ratio = typicalTurnCostOf(price) / baseCost;
	const tenths = Math.round(ratio * 10) / 10;
	return tenths < COST_RATIO_WHOLE_FROM ? tenths : Math.round(ratio);
}

/**
 * Builds the public `GET /api/v2/models` payload with opaque tiers and ratios.
 * Omits tiers that ops disabled in `v2DisabledModels` and never exposes model ids.
 */
export function listPublicBuilderTiers(
	disabledModels: readonly string[],
	defaultModel: string | null,
): BuilderModelsResponse {
	const activeModels = LLM_MODEL_PRICES.filter(
		(row) => !disabledModels.includes(row.modelId),
	);
	const activeById = new Map(activeModels.map((row) => [row.modelId, row]));
	const visibleTiers = BUILDER_TIER_MODELS.filter((tier) =>
		activeById.has(tier.modelId),
	);
	const baseTier = visibleTiers[0];
	const basePrice =
		baseTier === undefined ? undefined : activeById.get(baseTier.modelId);
	const tiers: BuilderTierOption[] = visibleTiers.map((tier) => {
		const price = activeById.get(tier.modelId);
		const fastPrice = activeById.get(`${tier.modelId}${FAST_SUFFIX}`);
		const costRatio = costRatioOf(price, basePrice);
		const fastCostRatio = costRatioOf(fastPrice, basePrice);
		return {
			...(costRatio === undefined ? {} : { costRatio }),
			...(fastCostRatio === undefined ? {} : { fastCostRatio }),
			hasFast: fastPrice !== undefined,
			// Product rule: Standard has no thinking control.
			hasThinking: tier.id !== "standard",
			id: tier.id,
			isStandard: isStandardModel(tier.modelId),
		};
	});
	const publicDefault = toPublicBuilderModelKey(defaultModel);
	const defaultTier: BuilderModelKey | null =
		publicDefault !== null && publicDefault !== LEGACY_BUILDER_MODEL_KEY
			? publicDefault
			: null;
	return { defaultTier, tiers };
}
