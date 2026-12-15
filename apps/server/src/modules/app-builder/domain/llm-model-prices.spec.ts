import { llmModelPriceSchema } from "@wandit/contracts";
import { describe, expect, it } from "vitest";

import {
	BUILDER_TIER_MODELS,
	LLM_MODEL_CONTEXT_WINDOWS,
	LLM_MODEL_PRICES,
	listPublicBuilderTiers,
	modelSupports1mContext,
	priceUsdMicros,
	resolvePublicBuilderModelId,
	toPublicBuilderModelKey,
} from "./llm-model-prices";

describe("LLM_MODEL_PRICES", () => {
	it("pins the table shape WANDIT-174 reads", () => {
		for (const row of LLM_MODEL_PRICES) {
			expect(llmModelPriceSchema.safeParse(row).success).toBe(true);
			expect(LLM_MODEL_CONTEXT_WINDOWS.has(row.modelId)).toBe(true);
		}
		// The allow-listed Anthropic models each need a row.
		const ids = LLM_MODEL_PRICES.map((row) => row.modelId);
		expect(ids).toContain("anthropic/claude-sonnet-5");
		expect(ids).toContain("anthropic/claude-opus-5.5");
		expect(ids).toContain("anthropic/claude-opus-5");
		expect(ids).toContain("anthropic/claude-haiku-4-5");
	});
});

describe("modelSupports1mContext", () => {
	it.each([
		["anthropic/claude-opus-5.5", true],
		["anthropic/claude-opus-5.5[1m]", true],
		["anthropic/claude-sonnet-5", true],
		["anthropic/claude-haiku-4-5", false],
		["anthropic/claude-haiku-4-5[1m]", false],
		["unknown/model", false],
	])("%s -> %s", (modelId, expected) => {
		expect(modelSupports1mContext(modelId)).toBe(expected);
	});
});

describe("priceUsdMicros", () => {
	it("prices base-tier tokens below the 200k long-context threshold exactly", () => {
		// Sonnet: 100k x $2 in + 100k x $10 out = $1.20 → 1_200_000 micros.
		expect(
			priceUsdMicros("anthropic/claude-sonnet-5", {
				inputTokens: 100_000,
				outputTokens: 100_000,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			}),
		).toBe(1_200_000);
	});

	it("prices the Opus 5.5 default at $4 in and $20 out below 200k prompt tokens", () => {
		// 100k x $4 in + 100k x $20 out = $2.40 → 2_400_000 micros.
		expect(
			priceUsdMicros("anthropic/claude-opus-5.5", {
				inputTokens: 100_000,
				outputTokens: 100_000,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			}),
		).toBe(2_400_000);
	});

	it("applies cache-read and cache-write rates below 200k prompt tokens", () => {
		// Sonnet cache read $0.20/MTok, 1h write $4/MTok (100k each = 200k prompt).
		expect(
			priceUsdMicros("anthropic/claude-sonnet-5", {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 100_000,
				cacheWriteTokens: 100_000,
			}),
		).toBe(420_000);
	});

	// Anthropic bills >200k prompt tokens at 2x input/cache and 1.5x output.
	it.each([
		// Exactly 200,000 prompt tokens stays on base rates: 200k x $4 + 10k x $20 = 1_000_000.
		{
			modelId: "anthropic/claude-opus-5.5",
			inputTokens: 100_000,
			cacheReadTokens: 100_000,
			outputTokens: 10_000,
			expected: 620_000,
		},
		// 200,001 prompt tokens switches to 2x input/cache ($8/$0.40) and 1.5x output ($30).
		// 100,000 x $8 + 100,001 x $0.40 + 10,000 x $30 = 800,000 + 40,000.4 + 300,000 = 1_140_001.
		{
			modelId: "anthropic/claude-opus-5.5",
			inputTokens: 100_000,
			cacheReadTokens: 100_001,
			outputTokens: 10_000,
			expected: 1_140_001,
		},
		// `[1m]` variant bills the same long-context tier above 200k tokens.
		// Sonnet 5 long context: 300k x $4 + 10k x $15 = 1_200_000 + 150_000 = 1_350_000.
		{
			modelId: "anthropic/claude-sonnet-5[1m]",
			inputTokens: 300_000,
			cacheReadTokens: 0,
			outputTokens: 10_000,
			expected: 1_350_000,
		},
	])("prices $modelId with $inputTokens input + $cacheReadTokens cacheRead at $expected micros", ({
		modelId,
		inputTokens,
		cacheReadTokens,
		outputTokens,
		expected,
	}) => {
		expect(
			priceUsdMicros(modelId, {
				inputTokens,
				outputTokens,
				cacheReadTokens,
				cacheWriteTokens: 0,
			}),
		).toBe(expected);
	});

	// Anthropic bills a 5-minute write at 1.25x input, a 1-hour write at 2x.
	it.each([
		// Opus 5.5 below 200k: 60,000 x $5 + 40,000 x $8 = 620,000.
		{
			modelId: "anthropic/claude-opus-5.5",
			cacheWriteTokens: 100_000,
			cacheWrite5mTokens: 60_000,
			expected: 620_000,
		},
		// A split above the total bills only the total, at the 5-minute rate.
		{
			modelId: "anthropic/claude-opus-5.5",
			cacheWriteTokens: 1_000,
			cacheWrite5mTokens: 5_000,
			expected: 5_000,
		},
		// Gemini has one cache-write rate ($1.50), whatever the TTL.
		{
			modelId: "google/gemini-4-hydrogen",
			cacheWriteTokens: 1_000_000,
			cacheWrite5mTokens: 1_000_000,
			expected: 1_500_000,
		},
	])("prices $cacheWrite5mTokens of $cacheWriteTokens cache writes as 5-minute on $modelId", ({
		modelId,
		cacheWriteTokens,
		cacheWrite5mTokens,
		expected,
	}) => {
		expect(
			priceUsdMicros(modelId, {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens,
				cacheWrite5mTokens,
			}),
		).toBe(expected);
	});

	// Terra bills every token of a prompt above 272,000 tokens at the long rates.
	// The prompt counts cached tokens too. $1/MTok is 1 micro per token.
	it.each([
		// 200,000 x $1 + 72,000 x $0.05 + 1,000 x $5.
		{ cacheReadTokens: 72_000, expected: 208_600 },
		// 200,000 x $2 + 72,001 x $0.10 + 1,000 x $7.50, rounded up.
		{ cacheReadTokens: 72_001, expected: 414_701 },
	])("prices a Terra prompt of 200,000 + $cacheReadTokens tokens", ({
		cacheReadTokens,
		expected,
	}) => {
		expect(
			priceUsdMicros("openai/gpt-6.1-terra", {
				inputTokens: 200_000,
				outputTokens: 1_000,
				cacheReadTokens,
				cacheWriteTokens: 0,
			}),
		).toBe(expected);
	});

	// Haiku 5.5 bills $0.10 / $0.50 up to 100,000 prompt tokens, then 5x every rate.
	it.each([
		// 50,000 x $0.10 + 2,000 x $0.50.
		{ inputTokens: 50_000, outputTokens: 2_000, expected: 6_000 },
		// The boundary stays on the base rate.
		{ inputTokens: 100_000, outputTokens: 0, expected: 10_000 },
		// 100,001 x $0.50 = 50,000.5, rounded up.
		{ inputTokens: 100_001, outputTokens: 0, expected: 50_001 },
		// 150,000 x $0.50 + 2,000 x $2.50.
		{ inputTokens: 150_000, outputTokens: 2_000, expected: 80_000 },
	])("prices a Haiku 5.5 prompt of $inputTokens tokens with $outputTokens output", ({
		inputTokens,
		outputTokens,
		expected,
	}) => {
		expect(
			priceUsdMicros("anthropic/claude-haiku-5.5", {
				inputTokens,
				outputTokens,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			}),
		).toBe(expected);
	});

	it("rounds a partial million-token unit up to whole micros", () => {
		// 1 sonnet input token = $2/MTok → 2 micros exactly.
		expect(
			priceUsdMicros("anthropic/claude-sonnet-5", {
				inputTokens: 1,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			}),
		).toBe(2);
		// 1 sonnet cache-read token = $0.20/MTok → 0.2 micros → 1 (ceil).
		expect(
			priceUsdMicros("anthropic/claude-sonnet-5", {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 1,
				cacheWriteTokens: 0,
			}),
		).toBe(1);
	});

	it("returns 0 for zero usage and null for an unpriced model", () => {
		expect(
			priceUsdMicros("anthropic/claude-sonnet-5", {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			}),
		).toBe(0);
		expect(
			priceUsdMicros("unknown/model", {
				inputTokens: 10,
				outputTokens: 10,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			}),
		).toBeNull();
	});
});

describe("public builder tier mapping", () => {
	it("maps raw gateway ids to opaque tier keys and hides retired or fast ids behind legacy", () => {
		expect(toPublicBuilderModelKey(null)).toBeNull();
		expect(toPublicBuilderModelKey("deepseek/deepseek-v4.1-flash-1214")).toBe(
			"standard",
		);
		expect(toPublicBuilderModelKey("deepseek/deepseek-v4.1-flash-1017")).toBe(
			"legacy",
		);
		expect(
			toPublicBuilderModelKey("deepseek/deepseek-v4.1-flash-1017-fast"),
		).toBe("legacy");
		expect(toPublicBuilderModelKey("anthropic/claude-opus-5.5")).toBe(
			"nuclear",
		);
		expect(toPublicBuilderModelKey("anthropic/claude-opus-5.5-fast")).toBe(
			"legacy",
		);
		expect(toPublicBuilderModelKey("anthropic/claude-opus-5")).toBe("legacy");
	});

	it("resolves opaque tier keys and rejects fast keys and raw provider model ids", () => {
		expect(resolvePublicBuilderModelId("standard")).toBe(
			"deepseek/deepseek-v4.1-flash-1214",
		);
		// Security: fast keys and raw provider/model strings must never resolve.
		expect(resolvePublicBuilderModelId("standard-fast")).toBeNull();
		expect(resolvePublicBuilderModelId("nuclear-fast")).toBeNull();
		expect(resolvePublicBuilderModelId("anthropic/claude-opus-5.5")).toBeNull();
		expect(resolvePublicBuilderModelId("max-fast")).toBeNull();
		expect(resolvePublicBuilderModelId("legacy")).toBeNull();
	});

	it("lists opaque tiers without disabled models, fast fields, or raw provider ids", () => {
		const nuclearModel = BUILDER_TIER_MODELS.find(
			(tier) => tier.id === "nuclear",
		)?.modelId;
		const payload = listPublicBuilderTiers(
			nuclearModel ? [nuclearModel] : [],
			"openai/gpt-6.1-terra",
		);

		expect(payload.defaultTier).toBe("high");
		expect(payload.tiers.map((tier) => tier.id)).toEqual([
			"standard",
			"high",
			"max",
		]);
		const serialized = JSON.stringify(payload);
		expect(serialized).not.toContain("anthropic");
		expect(serialized).not.toContain("openai");
		expect(serialized).not.toContain("deepseek");
		expect(serialized).not.toContain("google");
		expect(serialized.toLowerCase()).not.toContain("fast");
	});
});
