import { describe, expect, it } from "vitest";
import { listPriceMarginPct } from "./admin-conversations";

describe("listPriceMarginPct", () => {
	// 100 centi-credits are 1 credit, sold at 0.10 USD (100,000 USD micros).
	it.each([
		{ costUsdMicros: 35_000, chargedCentiCredits: 100, marginPct: 65 },
		{ costUsdMicros: 52_345, chargedCentiCredits: 100, marginPct: 47.7 },
		{ costUsdMicros: 150_000, chargedCentiCredits: 100, marginPct: -50 },
		{ costUsdMicros: 990, chargedCentiCredits: 0, marginPct: null },
	])("cost $costUsdMicros and charge $chargedCentiCredits give $marginPct", ({
		costUsdMicros,
		chargedCentiCredits,
		marginPct,
	}) => {
		expect(listPriceMarginPct(costUsdMicros, chargedCentiCredits)).toBe(
			marginPct,
		);
	});
});
