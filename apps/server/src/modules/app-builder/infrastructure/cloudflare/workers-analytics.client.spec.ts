import { describe, expect, it } from "vitest";

import {
	jsonResponse,
	type RecordedRequest,
	scriptedFetch,
} from "../supabase/fake-supabase-fetch";
import {
	WorkersAnalyticsClient,
	WorkersAnalyticsError,
} from "./workers-analytics.client";

const ACCOUNT_ID = "acc_1";
const NAMESPACE = "production";
const TOKEN = "cf_analytics_token_do_not_log";
const DAY = {
	start: new Date("2026-12-01T00:00:00.000Z"),
	end: new Date("2026-12-02T00:00:00.000Z"),
};

// One `workersInvocationsAdaptive` row of the GraphQL answer.
function usageRow(scriptName: string, requests: number, cpuTimeUs: number) {
	return { dimensions: { scriptName }, sum: { cpuTimeUs, requests } };
}

// A 200 GraphQL answer with one account that holds `rows`.
function usageAnswer(rows: ReturnType<typeof usageRow>[]): string {
	return JSON.stringify({
		data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } },
		errors: null,
	});
}

function makeClient(answer: Response) {
	const requests: RecordedRequest[] = [];
	const client = new WorkersAnalyticsClient({
		accountId: ACCOUNT_ID,
		fetch: scriptedFetch([answer], requests),
		namespace: NAMESPACE,
		token: TOKEN,
	});
	return { client, requests };
}

describe("WorkersAnalyticsClient.listScriptUsage", () => {
	it("maps each row to whole units and sends the namespace and the window", async () => {
		const { client, requests } = makeClient(
			jsonResponse(
				200,
				usageAnswer([
					usageRow("app-a", 1_000_000, 5_000_000_000),
					usageRow("app-b", 3, 1_500.2),
				]),
			),
		);

		await expect(client.listScriptUsage(DAY)).resolves.toEqual([
			{ cpuTimeUs: 5_000_000_000, requests: 1_000_000, scriptName: "app-a" },
			{ cpuTimeUs: 1_501, requests: 3, scriptName: "app-b" },
		]);
		expect(requests[0]?.url).toBe(
			"https://api.cloudflare.com/client/v4/graphql",
		);
		expect(JSON.parse(requests[0]?.body ?? "null").variables).toEqual({
			accountTag: ACCOUNT_ID,
			end: "2026-12-02T00:00:00.000Z",
			namespace: NAMESPACE,
			start: "2026-12-01T00:00:00.000Z",
		});
	});

	it.each([
		[
			"GraphQL errors next to data",
			jsonResponse(
				200,
				JSON.stringify({
					data: {
						viewer: { accounts: [{ workersInvocationsAdaptive: [] }] },
					},
					errors: [{ message: "unknown field dispatchNamespaceName" }],
				}),
			),
		],
		["null data", jsonResponse(200, JSON.stringify({ data: null }))],
		[
			"a 403 status",
			jsonResponse(
				403,
				JSON.stringify({ errors: [{ message: "not authorized" }] }),
			),
		],
		[
			"a full page of 10,000 rows",
			jsonResponse(
				200,
				usageAnswer(
					Array.from({ length: 10_000 }, (_, index) =>
						usageRow(`app-${index}`, 1, 1),
					),
				),
			),
		],
	])("throws WorkersAnalyticsError on %s", async (_case, answer) => {
		const { client } = makeClient(answer);

		const outcome = await client.listScriptUsage(DAY).then(
			() => null,
			(caught: unknown) => caught,
		);

		expect(outcome).toBeInstanceOf(WorkersAnalyticsError);
		expect(String(outcome)).not.toContain(TOKEN);
	});
});
