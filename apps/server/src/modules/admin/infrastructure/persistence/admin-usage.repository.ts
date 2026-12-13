/**
 * Admin reads of the cost views: the proxy requests of one builder turn, the cost check rows, and the project infrastructure.
 * AdminUsageService calls it. It never writes.
 * It reads `llm_proxy_requests`, `builder_turns`, `ai_usage_events`, `credit_ledger`, `projects`, `app_backends`, and `app_builds`.
 */
import { Inject, Injectable } from "@nestjs/common";
import type {
	AdminProjectInfrastructure,
	AdminTurnRequest,
	AdminTurnRequestsResponse,
	PaginationQuery,
} from "@wandit/contracts";
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from "@wandit/db";
import { appBackends } from "@wandit/db/schema/app-backends";
import { appBuilds } from "@wandit/db/schema/app-builds";
import { builderTurns } from "@wandit/db/schema/builder-turns";
import { aiUsageEvents } from "@wandit/db/schema/credits";
import { llmProxyRequests } from "@wandit/db/schema/llm-proxy-requests";
import { projects } from "@wandit/db/schema/projects";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import type { CostCheckDbRow } from "../../application/services/admin-cost-check";
import {
	type AdminCostScope,
	AI_CHARGED_STATUSES,
	AI_SPEND_STATUSES,
	agentSessionTurnId,
	aiUsageEventCostProvenance,
	aiUsageEventCostUsdMicros,
	usageEventScopeFilter,
} from "./ai-usage-cost.sql";

/** The `builder_turns` fields of the turn drawer. AdminUsageService adds the request sums. */
export type AdminTurnRow = Omit<
	AdminTurnRequestsResponse["turn"],
	"requestCount" | "catalogUsdMicros" | "gatewayUsdMicros" | "realUsdMicros"
>;

/** The sums of all proxy rows of one turn, all statuses. The costs are in USD micros. */
export type AdminTurnRequestTotals = Pick<
	AdminTurnRequestsResponse["turn"],
	"requestCount" | "catalogUsdMicros" | "gatewayUsdMicros" | "realUsdMicros"
>;

/** The infrastructure of one project. AdminUsageService adds the Worker script name. */
export type AdminProjectInfrastructureRow = Omit<
	AdminProjectInfrastructure,
	"workerScriptName"
>;

// One (UTC day, operation) group of costCheckRows. node-postgres returns a bigint as a string.
type CostCheckSqlRow = {
	day: string;
	operation: string;
	events: number;
	cost_usd_micros: string | number;
	charged_centi: string | number;
	ledger_centi: string | number;
	promo_centi: string | number;
	refunded_cost_usd_micros: string | number;
	unpriced_events: number;
	open_holds: number;
	proxy_catalog_usd_micros: string | number | null;
	proxy_gateway_usd_micros: string | number | null;
	proxy_table_priced_requests: number;
};

// The card shows the recent publishes and their Trigger runs. Older builds are not useful for a cost lookup.
const INFRASTRUCTURE_BUILD_LIMIT = 20;

/** Read-only. The metering, credits, and app-builder modules own the writes to these tables. */
@Injectable()
export class AdminUsageRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/** The turn of the drawer, or null when no `builder_turns` row has this id. */
	async findTurn(turnId: string): Promise<AdminTurnRow | null> {
		const [turn] = await this.db
			.select({
				id: builderTurns.id,
				status: builderTurns.status,
				triggerRunId: builderTurns.triggerRunId,
				projectId: builderTurns.projectId,
				chatId: builderTurns.chatId,
				creditsCenti: builderTurns.credits,
				computeUsdMicros: builderTurns.computeUsdMicros,
			})
			.from(builderTurns)
			.where(eq(builderTurns.id, turnId))
			.limit(1);

		return turn ?? null;
	}

	/** One page of the proxy requests of a turn, oldest first, and the sums of all its requests. */
	async listTurnRequests(
		turnId: string,
		query: PaginationQuery,
	): Promise<{ items: AdminTurnRequest[]; totals: AdminTurnRequestTotals }> {
		const ofTurn = eq(llmProxyRequests.turnId, turnId);
		const [rows, [totals]] = await Promise.all([
			this.db
				.select({
					id: llmProxyRequests.id,
					createdAt: llmProxyRequests.createdAt,
					status: llmProxyRequests.status,
					reason: llmProxyRequests.reason,
					model: llmProxyRequests.model,
					provider: llmProxyRequests.provider,
					gatewayProvider: llmProxyRequests.gatewayProvider,
					inputTokens: llmProxyRequests.inputTokens,
					outputTokens: llmProxyRequests.outputTokens,
					cacheReadTokens: llmProxyRequests.cacheReadTokens,
					cacheWriteTokens: llmProxyRequests.cacheWriteTokens,
					catalogUsdMicros: llmProxyRequests.usdMicros,
					gatewayUsdMicros: llmProxyRequests.gatewayUsdMicros,
					upstreamRequestId: llmProxyRequests.upstreamRequestId,
					latencyMs: llmProxyRequests.latencyMs,
				})
				.from(llmProxyRequests)
				.where(ofTurn)
				.orderBy(asc(llmProxyRequests.createdAt), asc(llmProxyRequests.id))
				.limit(query.pageSize)
				.offset((query.page - 1) * query.pageSize),
			// Sum of an integer column is a bigint, which node-postgres returns as a string.
			this.db
				.select({
					requestCount: sql<number>`count(*)::int`,
					catalogUsdMicros:
						sql<number>`coalesce(sum(${llmProxyRequests.usdMicros}), 0)::bigint`.mapWith(
							Number,
						),
					gatewayUsdMicros:
						sql<number>`coalesce(sum(${llmProxyRequests.gatewayUsdMicros}), 0)::bigint`.mapWith(
							Number,
						),
					realUsdMicros:
						sql<number>`coalesce(sum(coalesce(${llmProxyRequests.gatewayUsdMicros}, ${llmProxyRequests.usdMicros})), 0)::bigint`.mapWith(
							Number,
						),
				})
				.from(llmProxyRequests)
				.where(ofTurn),
		]);

		return {
			items: rows.map((row) => ({
				...row,
				createdAt: row.createdAt.toISOString(),
			})),
			// An aggregate without group by always returns one row. The fallback is for the index type only.
			totals: totals ?? {
				requestCount: 0,
				catalogUsdMicros: 0,
				gatewayUsdMicros: 0,
				realUsdMicros: 0,
			},
		};
	}

	/**
	 * The events of one pool or project in the range, grouped by UTC day of the event and operation, newest day first.
	 * Charged means settled, reconciled, or reconcile_failed. A reserved hold counts only in openHolds.
	 */
	// LIMIT: one scan of every event of the scope in the range, with the per-event cost probes of aiUsageEventCostUsdMicros.
	// 90 days of a large team pool can take seconds. Upgrade: a daily rollup table.
	async costCheckRows(
		scope: AdminCostScope,
		range: { from: Date; to: Date },
	): Promise<CostCheckDbRow[]> {
		const from = range.from.toISOString();
		const to = range.to.toISOString();
		const result = await this.db.execute<CostCheckSqlRow>(sql`
			with events as (
				select
					ai_usage_events.id,
					to_char(ai_usage_events.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
					ai_usage_events.operation::text as operation,
					ai_usage_events.status::text as status,
					${inArray(aiUsageEvents.status, [...AI_SPEND_STATUSES])} as is_spent,
					${inArray(aiUsageEvents.status, [...AI_CHARGED_STATUSES])} as is_charged,
					ai_usage_events.final_credits,
					${agentSessionTurnId} as turn_id,
					${aiUsageEventCostUsdMicros} as cost_micros,
					${aiUsageEventCostProvenance} as provenance
				from ai_usage_events
				where ${usageEventScopeFilter(scope)}
					and ai_usage_events.created_at >= ${from}::timestamptz
					and ai_usage_events.created_at < ${to}::timestamptz
			),
			-- Net centi-credits per event: reserve, settle, and refund rows. No upper bound on created_at,
			-- because a settle or a reconcile writes after the event.
			ledger as (
				select
					l.meta ->> 'usageEventId' as usage_event_id,
					(-sum(l.delta))::bigint as net_centi,
					(-coalesce(sum(l.delta) filter (where l.bucket = 'promo'), 0))::bigint as promo_centi
				from credit_ledger l
				where ${ledgerPoolFilter(scope)}
					and l.created_at >= ${from}::timestamptz
					and l.meta ->> 'usageEventId' is not null
				group by 1
			),
			proxy as (
				select
					r.turn_id,
					coalesce(sum(r.usd_micros), 0)::bigint as catalog_micros,
					coalesce(sum(r.gateway_usd_micros), 0)::bigint as gateway_micros,
					(count(*) filter (where r.gateway_usd_micros is null and r.usd_micros is not null))::int as table_priced
				from llm_proxy_requests r
				where r.turn_id in (select e.turn_id from events e where e.turn_id is not null)
				group by r.turn_id
			)
			-- The ledger and proxy sums read the same events as the cost: every event that is not reserved.
			select
				e.day,
				e.operation,
				(count(*) filter (where e.is_spent))::int as events,
				coalesce(sum(e.cost_micros) filter (where e.is_spent), 0)::bigint as cost_usd_micros,
				coalesce(sum(e.final_credits) filter (where e.is_charged), 0)::bigint as charged_centi,
				coalesce(sum(l.net_centi) filter (where e.is_spent), 0)::bigint as ledger_centi,
				coalesce(sum(l.promo_centi) filter (where e.is_spent), 0)::bigint as promo_centi,
				coalesce(sum(e.cost_micros) filter (where e.status = 'refunded'), 0)::bigint as refunded_cost_usd_micros,
				(count(*) filter (
					where e.is_charged and (e.cost_micros is null or e.provenance = 'estimate')
				))::int as unpriced_events,
				(count(*) filter (where e.status = 'reserved'))::int as open_holds,
				(sum(p.catalog_micros) filter (where e.is_spent))::bigint as proxy_catalog_usd_micros,
				(sum(p.gateway_micros) filter (where e.is_spent))::bigint as proxy_gateway_usd_micros,
				coalesce(sum(p.table_priced) filter (where e.is_spent), 0)::int as proxy_table_priced_requests
			from events e
			left join ledger l on l.usage_event_id = e.id::text
			left join proxy p on p.turn_id = e.turn_id
			group by e.day, e.operation
			order by e.day desc, e.operation asc
		`);

		// The project scope has no pool, so it has no ledger column.
		const hasLedger = scope.kind !== "project";

		return result.rows.map((row) => ({
			day: row.day,
			operation: row.operation,
			events: row.events,
			costUsdMicros: Number(row.cost_usd_micros),
			chargedCenti: Number(row.charged_centi),
			ledgerCenti: hasLedger ? Number(row.ledger_centi) : null,
			promoCenti: hasLedger ? Number(row.promo_centi) : null,
			refundedCostUsdMicros: Number(row.refunded_cost_usd_micros),
			unpricedEvents: row.unpriced_events,
			openHolds: row.open_holds,
			proxyCatalogUsdMicros: nullableNumber(row.proxy_catalog_usd_micros),
			proxyGatewayUsdMicros: nullableNumber(row.proxy_gateway_usd_micros),
			proxyTablePricedRequests: row.proxy_table_priced_requests,
		}));
	}

	/**
	 * The engine, the Supabase backend, and the newest publish builds of a project. Null when the project is missing or deleted.
	 * It never reads the anon key, the database host, the Supabase organization id, or a secret id.
	 */
	async findProjectInfrastructure(
		projectId: string,
	): Promise<AdminProjectInfrastructureRow | null> {
		const [[project], [backend], builds] = await Promise.all([
			this.db
				.select({ engine: projects.engine })
				.from(projects)
				.where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
				.limit(1),
			this.db
				.select({
					provider: appBackends.provider,
					ref: appBackends.ref,
					region: appBackends.region,
					status: appBackends.status,
					createdAt: appBackends.createdAt,
					pausedAt: appBackends.pausedAt,
					lastActiveAt: appBackends.lastActiveAt,
					deletingAt: appBackends.deletingAt,
					triggerRunId: appBackends.triggerRunId,
				})
				.from(appBackends)
				.where(eq(appBackends.projectId, projectId))
				.limit(1),
			this.db
				.select({
					id: appBuilds.id,
					status: appBuilds.status,
					commitSha: appBuilds.commitSha,
					bytes: appBuilds.bytes,
					fileCount: appBuilds.fileCount,
					triggerRunId: appBuilds.triggerRunId,
					createdAt: appBuilds.createdAt,
					completedAt: appBuilds.completedAt,
				})
				.from(appBuilds)
				.where(eq(appBuilds.projectId, projectId))
				.orderBy(desc(appBuilds.createdAt), desc(appBuilds.id))
				.limit(INFRASTRUCTURE_BUILD_LIMIT),
		]);
		if (!project) return null;

		return {
			engine: project.engine,
			backend: backend
				? {
						...backend,
						createdAt: backend.createdAt.toISOString(),
						pausedAt: backend.pausedAt?.toISOString() ?? null,
						lastActiveAt: backend.lastActiveAt?.toISOString() ?? null,
						deletingAt: backend.deletingAt?.toISOString() ?? null,
					}
				: null,
			builds: builds.map((build) => ({
				...build,
				createdAt: build.createdAt.toISOString(),
				completedAt: build.completedAt?.toISOString() ?? null,
			})),
		};
	}
}

// The credit ledger rule of each pool. A personal row has no organization_id. The project scope has no pool.
function ledgerPoolFilter(scope: AdminCostScope): SQL {
	switch (scope.kind) {
		case "user":
			return sql`l.user_id = ${scope.userId} and l.organization_id is null`;
		case "organization":
			return sql`l.organization_id = ${scope.organizationId}`;
		case "project":
			return sql`false`;
	}
}

function nullableNumber(value: string | number | null): number | null {
	return value === null ? null : Number(value);
}
