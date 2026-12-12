import { PGlite } from "@electric-sql/pglite";
import { PgDialect, sql } from "@wandit/db";
import { aiUsageEvents } from "@wandit/db/schema/credits";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
	aiUsageEventCostProvenance,
	aiUsageEventCostUsdMicros,
	usageEventScopeFilter,
} from "./ai-usage-cost.sql";

// Only the columns that the fragments read. The enum columns are text here.
const SCHEMA_SQL = `
	create table ai_usage_events (
		id uuid primary key,
		operation text not null,
		status text not null,
		user_id text,
		organization_id text,
		payer_user_id text,
		attempt_ref text,
		estimated_cost_usd_micros integer,
		reconciled_cost_usd_micros integer,
		pricing_snapshot jsonb
	);
	create table ai_provider_call_evidence (
		usage_event_id uuid not null,
		transport text not null,
		charged_usd_micros integer
	);
	create table llm_proxy_requests (
		turn_id uuid,
		usd_micros integer,
		gateway_usd_micros integer,
		status text not null,
		reason text
	);
`;

const EVENT_ID = "00000000-0000-4000-8000-000000000001";
const TURN_ID = "00000000-0000-4000-8000-0000000000aa";
const OWNER_ID = "user-owner";

// The int cast gives a JS number. All fixture costs fit in an int.
const COST_QUERY = new PgDialect().sqlToQuery(
	sql`select (${aiUsageEventCostUsdMicros})::int as cost, ${aiUsageEventCostProvenance} as provenance from ${aiUsageEvents}`,
);

const OWNER_SCOPE_QUERY = new PgDialect().sqlToQuery(
	sql`select count(*)::int as matched from ${aiUsageEvents} where ${usageEventScopeFilter({ kind: "user", userId: OWNER_ID })}`,
);

type UsageEventFixture = {
	operation: "agent_session" | "web_search";
	status: "settled" | "reconciled" | "refunded";
	attemptRef: string | null;
	reconciledCostUsdMicros: number | null;
	estimatedCostUsdMicros: number | null;
	/** The keys of pricing_snapshot that the fragments read. */
	pricingSnapshot: {
		costUsdMicros?: number;
		reconciliation?: { source: "llm_proxy_rows" | "no_generation_refs" };
	} | null;
};

/** One `llm_proxy_requests` row of TURN_ID. */
type ProxyRowFixture = {
	usdMicros: number;
	gatewayUsdMicros: number | null;
	/** A billed status of the row. The insert uses `ok` when the fixture gives none. */
	status?: "ok" | "client_aborted";
};

const agentSession = {
	operation: "agent_session",
	attemptRef: TURN_ID,
	estimatedCostUsdMicros: null,
} as const;

const webSearch = {
	operation: "web_search",
	attemptRef: null,
	estimatedCostUsdMicros: null,
} as const;

describe("ai-usage-cost.sql", () => {
	let db: PGlite;

	// The first start compiles the WASM file of PGlite. 60 s covers a busy CI machine.
	beforeAll(async () => {
		db = new PGlite();
		await db.exec(SCHEMA_SQL);
	}, 60_000);

	beforeEach(async () => {
		await db.exec(
			"delete from ai_usage_events; delete from ai_provider_call_evidence; delete from llm_proxy_requests;",
		);
	});

	afterAll(async () => {
		await db.close();
	});

	it.each<{
		name: string;
		event: UsageEventFixture;
		proxyRows: ProxyRowFixture[];
		cost: number | null;
		provenance: string;
	}>([
		{
			name: "a refunded turn costs its proxy rows, gateway cost first, not its larger refund cost",
			event: {
				...agentSession,
				status: "refunded",
				reconciledCostUsdMicros: 1_000,
				pricingSnapshot: null,
			},
			proxyRows: [
				{ usdMicros: 100, gatewayUsdMicros: 150 },
				{ usdMicros: 40, gatewayUsdMicros: null },
			],
			cost: 190,
			provenance: "contract",
		},
		{
			name: "a reconciled turn takes the gateway cost of its rows over a lower reconciled cost",
			event: {
				...agentSession,
				status: "reconciled",
				reconciledCostUsdMicros: 100,
				pricingSnapshot: { reconciliation: { source: "llm_proxy_rows" } },
			},
			proxyRows: [{ usdMicros: 100, gatewayUsdMicros: 150 }],
			cost: 150,
			provenance: "measured",
		},
		{
			name: "a reconciled turn keeps a gateway lookup cost that its rows do not hold",
			event: {
				...agentSession,
				status: "reconciled",
				reconciledCostUsdMicros: 1_300_000,
				pricingSnapshot: { reconciliation: { source: "llm_proxy_rows" } },
			},
			proxyRows: [
				{ usdMicros: 600_000, gatewayUsdMicros: 600_000 },
				{ usdMicros: 400_000, gatewayUsdMicros: null },
			],
			cost: 1_300_000,
			provenance: "contract",
		},
		{
			name: "a reconciled turn takes the lower gateway cost of an older row over its table-priced sweep cost",
			event: {
				...agentSession,
				status: "reconciled",
				reconciledCostUsdMicros: 1_000_000,
				pricingSnapshot: { reconciliation: { source: "llm_proxy_rows" } },
			},
			proxyRows: [{ usdMicros: 1_000_000, gatewayUsdMicros: 800_000 }],
			cost: 800_000,
			provenance: "measured",
		},
		{
			name: "a reconciled turn keeps a gateway lookup cost below the table price of its aborted row",
			event: {
				...agentSession,
				status: "reconciled",
				reconciledCostUsdMicros: 600_000,
				pricingSnapshot: { reconciliation: { source: "llm_proxy_rows" } },
			},
			proxyRows: [
				{
					usdMicros: 1_000_000,
					gatewayUsdMicros: null,
					status: "client_aborted",
				},
			],
			cost: 600_000,
			provenance: "contract",
		},
		{
			name: "the placeholder 0 of a settle with no cost is unknown",
			event: {
				...webSearch,
				status: "reconciled",
				reconciledCostUsdMicros: 0,
				pricingSnapshot: { reconciliation: { source: "no_generation_refs" } },
			},
			proxyRows: [],
			cost: null,
			provenance: "estimate",
		},
		{
			name: "a settle-time cost that the finalize copied is the price table cost",
			event: {
				...webSearch,
				status: "reconciled",
				reconciledCostUsdMicros: 17_000,
				pricingSnapshot: {
					costUsdMicros: 17_000,
					reconciliation: { source: "no_generation_refs" },
				},
			},
			proxyRows: [],
			cost: 17_000,
			provenance: "contract",
		},
		{
			name: "a malformed turn ref falls back to the event cost with no cast error",
			event: {
				...agentSession,
				attemptRef: "not-a-uuid",
				status: "reconciled",
				reconciledCostUsdMicros: 500,
				pricingSnapshot: { reconciliation: { source: "llm_proxy_rows" } },
			},
			proxyRows: [],
			cost: 500,
			provenance: "contract",
		},
	])("$name", async ({ event, proxyRows, cost, provenance }) => {
		await db.query(
			`insert into ai_usage_events
				(id, operation, status, attempt_ref, estimated_cost_usd_micros, reconciled_cost_usd_micros, pricing_snapshot)
				values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
			[
				EVENT_ID,
				event.operation,
				event.status,
				event.attemptRef,
				event.estimatedCostUsdMicros,
				event.reconciledCostUsdMicros,
				event.pricingSnapshot === null
					? null
					: JSON.stringify(event.pricingSnapshot),
			],
		);
		for (const row of proxyRows) {
			await db.query(
				"insert into llm_proxy_requests (turn_id, usd_micros, gateway_usd_micros, status) values ($1, $2, $3, $4)",
				[TURN_ID, row.usdMicros, row.gatewayUsdMicros, row.status ?? "ok"],
			);
		}

		const { rows } = await db.query<{
			cost: number | null;
			provenance: string;
		}>(COST_QUERY.sql, COST_QUERY.params);

		expect(rows).toEqual([{ cost, provenance }]);
	});

	it.each<{
		name: string;
		/** The actor of the event. */
		userId: string;
		payerUserId: string | null;
		organizationId: string | null;
		matched: number;
	}>([
		{
			name: "the owner scope counts the work of the owner in the own pool",
			userId: OWNER_ID,
			payerUserId: null,
			organizationId: null,
			matched: 1,
		},
		{
			name: "the owner scope counts the work of a member that the owner pays",
			userId: "user-member",
			payerUserId: OWNER_ID,
			organizationId: null,
			matched: 1,
		},
		{
			name: "the owner scope skips the work of the owner that another user pays",
			userId: OWNER_ID,
			payerUserId: "user-other",
			organizationId: null,
			matched: 0,
		},
		{
			name: "the owner scope skips the work of the owner that a team pays",
			userId: OWNER_ID,
			payerUserId: null,
			organizationId: "org-team",
			matched: 0,
		},
	])("$name", async ({ userId, payerUserId, organizationId, matched }) => {
		await db.query(
			`insert into ai_usage_events (id, operation, status, user_id, payer_user_id, organization_id)
				values ($1, 'web_search', 'settled', $2, $3, $4)`,
			[EVENT_ID, userId, payerUserId, organizationId],
		);

		const { rows } = await db.query<{ matched: number }>(
			OWNER_SCOPE_QUERY.sql,
			OWNER_SCOPE_QUERY.params,
		);

		expect(rows).toEqual([{ matched }]);
	});
});
