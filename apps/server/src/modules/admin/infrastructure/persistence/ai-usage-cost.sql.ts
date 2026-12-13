/**
 * SQL fragments for the provider cost of one `ai_usage_events` row, its provenance, and the payer pool filter.
 * The admin repositories (user, team, overview, analytics) put them in their queries.
 * They read `ai_usage_events`, `ai_provider_call_evidence`, and `llm_proxy_requests`.
 */
import { type SQL, sql } from "@wandit/db";
import {
	aiProviderCallEvidence,
	aiUsageEvents,
} from "@wandit/db/schema/credits";
import { llmProxyRequests } from "@wandit/db/schema/llm-proxy-requests";

/**
 * Sum of the non-gateway provider receipts attached to one usage event
 * (Serper pages, Higgsfield/MCP submits), in USD micros; NULL when the
 * event has none. Gateway transports are excluded so a future mirroring of
 * gateway generations into the evidence table can never double count the
 * reconciled gateway cost.
 */
export const aiUsageEventEvidenceCostUsdMicros = sql`(
	select sum(${aiProviderCallEvidence.chargedUsdMicros})::bigint
	from ${aiProviderCallEvidence}
	where ${aiProviderCallEvidence.usageEventId} = ${aiUsageEvents.id}
		and ${aiProviderCallEvidence.transport} not in ('vercel', 'openrouter')
)`;

/**
 * The `builder_turns` id of an `agent_session` event, as a uuid. NULL for every other operation.
 * The turn reserve sets attempt_ref to the turn id.
 */
// The regex stops a cast error on a malformed ref. The CASE keeps the cast lazy: Postgres casts only a matching ref.
export const agentSessionTurnId = sql`case
	when ${aiUsageEvents.operation} = 'agent_session'
		and ${aiUsageEvents.attemptRef} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
		then ${aiUsageEvents.attemptRef}::uuid
end`;

/**
 * Provider cost of a V2 builder turn from its proxy rows, in USD micros: the gateway cost, else the price-table cost.
 * Rows of all statuses count, because a failed row with usage is real spend.
 * NULL when the event is no agent_session or the turn has no priced row.
 */
// LIMIT: one correlated probe of llm_proxy_requests_turnId_idx per event and per use. Upgrade: join per-turn sums once in a CTE.
export const agentSessionProxyCostUsdMicros = sql`(
	select sum(coalesce(${llmProxyRequests.gatewayUsdMicros}, ${llmProxyRequests.usdMicros}))::bigint
	from ${llmProxyRequests}
	where ${llmProxyRequests.turnId} = (${agentSessionTurnId})
)`;

// The rows that the reconcile sweep bills. Keep it equal to billedRowFilter of sumByTurn in llm-proxy-requests.repository.ts.
// A copy, so the admin module does not import an app-builder persistence file.
const billedProxyRowFilter = sql`(${llmProxyRequests.status} in ('ok', 'client_aborted') or (${llmProxyRequests.status} = 'upstream_error' and ${llmProxyRequests.reason} = 'stream_failed'))`;

// The usd_micros sum of the billed rows of a turn, in USD micros. The sweep adds its gateway lookup deltas to this sum.
const agentSessionBilledUsdMicros = sql`(
	select coalesce(sum(${llmProxyRequests.usdMicros}), 0)::bigint
	from ${llmProxyRequests}
	where ${llmProxyRequests.turnId} = (${agentSessionTurnId})
		and ${billedProxyRowFilter}
)`;

// The reconcile path that wrote reconciled_cost_usd_micros. NULL for the gateway reconciliation and a refund.
const reconciliationSource = sql`(${aiUsageEvents.pricingSnapshot} -> 'reconciliation' ->> 'source')`;

// True when the settle wrote a numeric costUsdMicros into pricing_snapshot.
const hasSnapshotCost = sql`coalesce(jsonb_typeof(${aiUsageEvents.pricingSnapshot} -> 'costUsdMicros') = 'number', false)`;

// finalizeSettledWithoutRefs writes a reconciled 0 when the settle had no cost. That 0 means "unknown", not "free".
const reconciledCostIsPlaceholder = sql`(${reconciliationSource} = 'no_generation_refs' and not ${hasSnapshotCost})`;

/**
 * Best-known provider cost of one usage event, in USD micros. NULL when no figure exists.
 * A V2 turn that the sweep reconciled takes its reconciled cost, corrected by its proxy rows (see the branch).
 * Another V2 turn takes the larger of its proxy row sum and its reconciled cost. A refunded turn reads its rows only.
 * Another refunded event takes the evidence cost, then the refund-with-provider-cost column.
 * Else the order is the reconciled cost, the settle-time snapshot cost, then the reservation estimate.
 * A refunded event never reads its estimate: the work did not run to the end (ruling 6: a failed scrape still paid Serper).
 * Reconciliation folds the evidence into reconciled_cost_usd_micros, so a live event reads its event cost only.
 */
// F5: the real gateway cost wins. The sweep bills the billed usd_micros sum plus a gateway lookup delta per unpriced row.
// Rows are insert-only, so only the reconciled cost holds that delta, and the delta can be negative.
// The proxy row sum minus the billed sum adds two costs that the sweep does not see.
// They are the gateway cost of an older row and the cost of a row that the sweep does not bill.
// Postgres greatest() ignores NULL.
export const aiUsageEventCostUsdMicros = sql`case
	when ${agentSessionProxyCostUsdMicros} is not null
		and ${aiUsageEvents.status} <> 'refunded'
		and ${reconciliationSource} = 'llm_proxy_rows'
		and ${aiUsageEvents.reconciledCostUsdMicros} is not null
		then ${aiUsageEvents.reconciledCostUsdMicros} + ${agentSessionProxyCostUsdMicros} - ${agentSessionBilledUsdMicros}
	when ${agentSessionProxyCostUsdMicros} is not null
		then greatest(
			${agentSessionProxyCostUsdMicros},
			case
				when ${aiUsageEvents.status} <> 'refunded'
					then ${aiUsageEvents.reconciledCostUsdMicros}
			end
		)
	when ${aiUsageEvents.status} = 'refunded'
		then coalesce(
			${aiUsageEventEvidenceCostUsdMicros},
			${aiUsageEvents.reconciledCostUsdMicros}
		)
	else coalesce(
		case
			when ${reconciledCostIsPlaceholder} then null
			else ${aiUsageEvents.reconciledCostUsdMicros}
		end,
		case
			when ${hasSnapshotCost}
				then (${aiUsageEvents.pricingSnapshot} ->> 'costUsdMicros')::bigint
		end,
		${aiUsageEvents.estimatedCostUsdMicros}
	)
end`;

/**
 * Statuses whose cost is money actually spent. Excludes in-flight
 * reservations. Refunded work is included because its provider evidence
 * (and refund-with-provider-cost) is real spend; the cost expression above
 * never reads a refunded event's estimate. AI_CHARGED_STATUSES is the same
 * list without `refunded`.
 */
export const AI_SPEND_STATUSES = [
	"settled",
	"reconciled",
	"reconcile_failed",
	"refunded",
] as const;

/** Statuses whose final_credits the payer paid. A refunded event charges 0, so it is not in the list. */
export const AI_CHARGED_STATUSES = [
	"settled",
	"reconciled",
	"reconcile_failed",
] as const;

/**
 * Where the figure of aiUsageEventCostUsdMicros comes from (decision D2).
 * `measured`: a vendor reported the charge (gateway reconciliation, evidence, a gateway cost on each proxy row,
 * a refund with provider cost). `contract`: the price table or the settle-time cost. `estimate`: the
 * reservation estimate, or a settle that had no cost.
 */
// A turn is `contract` when one row has no gateway cost: its table price can be in the figure.
// LIMIT: a row that the sweep looked up at the gateway also counts as `contract`. Upgrade: store the lookup cost on the row.
export const aiUsageEventCostProvenance = sql<string>`case
	when ${agentSessionProxyCostUsdMicros} is not null
		then case
			when exists (
				select 1
				from ${llmProxyRequests}
				where ${llmProxyRequests.turnId} = (${agentSessionTurnId})
					and ${llmProxyRequests.gatewayUsdMicros} is null
					and ${llmProxyRequests.usdMicros} is not null
			) then 'contract'
			else 'measured'
		end
	when ${aiUsageEvents.status} = 'refunded' then 'measured'
	when ${aiUsageEvents.reconciledCostUsdMicros} is not null
		and ${reconciliationSource} is null then 'measured'
	when ${aiUsageEvents.reconciledCostUsdMicros} is not null
		and ${reconciliationSource} = 'llm_proxy_rows' then 'contract'
	when ${hasSnapshotCost} then 'contract'
	else 'estimate'
end`;

export const AI_COST_PROVENANCES = [
	"measured",
	"contract",
	"estimate",
] as const;

/** The pool whose usage events an admin cost view reads. */
export type AdminCostScope =
	/** The personal pool of `userId` (a `user` row id). */
	| { kind: "user"; userId: string }
	/** The team pool of `organizationId` (an `organization` row id). */
	| { kind: "organization"; organizationId: string }
	/** The events of one V2 project (a `projects` row id), whatever pool paid. */
	| { kind: "project"; projectId: string };

/**
 * The user scope reads the pool that pays (payer_user_id, else user_id), not the actor.
 * The project scope ignores the pool.
 */
export function usageEventScopeFilter(scope: AdminCostScope): SQL {
	switch (scope.kind) {
		case "user":
			// A shared personal workspace sets payer_user_id to the owner and user_id to the member.
			return sql`(${aiUsageEvents.organizationId} is null and ((${aiUsageEvents.payerUserId} is null and ${aiUsageEvents.userId} = ${scope.userId}) or ${aiUsageEvents.payerUserId} = ${scope.userId}))`;
		case "organization":
			return sql`${aiUsageEvents.organizationId} = ${scope.organizationId}`;
		case "project":
			return sql`${aiUsageEvents.projectId} = ${scope.projectId}::uuid`;
	}
}
