import { describe, expect, it } from "vitest";

import {
	assembleCostCheckRow,
	type CostCheckDbRow,
	costCheckRange,
} from "./admin-cost-check";

const AI_ANCHOR_USD_MICROS_PER_CREDIT = 35_000;

function dbRow(overrides: Partial<CostCheckDbRow>): CostCheckDbRow {
	return {
		day: "2026-11-22",
		operation: "agent_session",
		events: 1,
		costUsdMicros: 0,
		chargedCenti: 0,
		ledgerCenti: null,
		promoCenti: null,
		refundedCostUsdMicros: 0,
		unpricedEvents: 0,
		openHolds: 0,
		proxyCatalogUsdMicros: null,
		proxyGatewayUsdMicros: null,
		proxyTablePricedRequests: 0,
		...overrides,
	};
}

describe("assembleCostCheckRow", () => {
	it.each([
		{
			name: "an ai_anchor charge at the anchor",
			row: { costUsdMicros: 35_000, chargedCenti: 100, ledgerCenti: 100 },
			marginPct: 65,
			flags: [],
		},
		{
			name: "a gateway cost above the billed table cost",
			row: { costUsdMicros: 52_000, chargedCenti: 100, ledgerCenti: 100 },
			marginPct: 48,
			flags: ["below_ai_anchor"],
		},
		{
			name: "an anchor-priced charge on a day with a refunded turn",
			row: {
				costUsdMicros: 550_000,
				chargedCenti: 1000,
				ledgerCenti: 1000,
				refundedCostUsdMicros: 200_000,
			},
			marginPct: 45,
			flags: ["refunded_with_cost"],
		},
		{
			name: "a vendor charge at cost plus the markup",
			row: { operation: "web_search", costUsdMicros: 10_000, chargedCenti: 13 },
			marginPct: 23.1,
			flags: [],
		},
		{
			name: "a vendor charge below cost plus the markup",
			row: { operation: "web_search", costUsdMicros: 10_000, chargedCenti: 12 },
			marginPct: 16.7,
			flags: ["below_markup"],
		},
		{
			name: "a fixed price below the vendor cost",
			row: {
				operation: "mobile_build",
				costUsdMicros: 1_000_000,
				chargedCenti: 500,
			},
			marginPct: -100,
			flags: ["negative_margin"],
		},
		{
			name: "a refund after the vendor billed",
			row: {
				operation: "video",
				costUsdMicros: 990,
				chargedCenti: 0,
				refundedCostUsdMicros: 990,
			},
			marginPct: null,
			flags: ["negative_margin", "refunded_with_cost"],
		},
		{
			name: "a ledger that disagrees with the event charges",
			row: { costUsdMicros: 35_000, chargedCenti: 100, ledgerCenti: 90 },
			marginPct: 65,
			flags: ["ledger_drift"],
		},
		{
			name: "the project scope with no ledger",
			row: { costUsdMicros: 35_000, chargedCenti: 100, ledgerCenti: null },
			marginPct: 65,
			flags: [],
		},
		{
			name: "a platform cost with no charge",
			row: { operation: "sandbox", costUsdMicros: 5_000, chargedCenti: 0 },
			marginPct: null,
			flags: [],
		},
	])("flags $name", ({ row, marginPct, flags }) => {
		expect(
			assembleCostCheckRow(dbRow(row), AI_ANCHOR_USD_MICROS_PER_CREDIT),
		).toMatchObject({ marginPct, flags });
	});
});

describe("costCheckRange", () => {
	it("ends at 00:00 UTC of the next day, so a late event of today counts", () => {
		expect(costCheckRange(new Date("2026-11-22T23:30:00.000Z"), 1)).toEqual({
			from: new Date("2026-11-22T00:00:00.000Z"),
			to: new Date("2026-11-23T00:00:00.000Z"),
		});
	});
});
