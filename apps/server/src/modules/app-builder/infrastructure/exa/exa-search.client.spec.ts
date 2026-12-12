import { afterEach, describe, expect, it, vi } from "vitest";

import { searchExa } from "./exa-search.client";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("searchExa", () => {
	// Exa bills each 2xx answer. An answer that the schema refuses keeps its cost for the admin.
	it.each([
		{
			name: "the reported cost",
			type: "auto",
			costDollars: { total: 0.012 },
			billedCostUsdMicros: 12_000,
		},
		{
			// $7 per 1,000 searches plus $1 per 1,000 result texts, for 10 results.
			name: "the documented auto price when Exa reports no cost",
			type: "auto",
			costDollars: undefined,
			billedCostUsdMicros: 17_000,
		},
		{
			// $12 per 1,000 deep searches plus $1 per 1,000 result texts, for 10 results.
			name: "the documented deep price when Exa reports no cost",
			type: "deep",
			costDollars: undefined,
			billedCostUsdMicros: 22_000,
		},
	] as const)("answers failed with $name on a 2xx answer that the schema refuses", async ({
		billedCostUsdMicros,
		costDollars,
		type,
	}) => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>(async () =>
				Response.json({
					costDollars,
					requestId: "exa-req-1",
					results: [{ title: "React", url: null }],
				}),
			),
		);

		const outcome = await searchExa(
			"exa-key",
			{ maxCharacters: 2_000, numResults: 10, query: "react useEffect", type },
			undefined,
		);

		expect(outcome).toMatchObject({
			billedCostUsdMicros,
			httpStatus: 200,
			status: "failed",
		});
	});
});
