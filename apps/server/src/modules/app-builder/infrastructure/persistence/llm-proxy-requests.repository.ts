/**
 * Writes and reads `llm_proxy_requests` rows for the V2 LLM proxy.
 * `LlmProxyService` calls `insert` once per request.
 * The builder-turn runtime and the reconcile sweep call `sumByTurn` to
 * settle a turn's spend; the runtime's timing line calls
 * `firstRequestStartedAtMs`, and its end calls `capRejectionReason`.
 * `AppProjectsService` calls `sumByChat` for the cost of one chat.
 * The reconcile sweep calls `listUnpricedGatewayRows` to look up gateway costs.
 * `sumUsdMicrosByRun` has no production caller yet.
 */
import { Inject, Injectable } from "@nestjs/common";
import type { ChatCostResponse } from "@wandit/contracts";
import { sql } from "@wandit/db";
import { builderTurns } from "@wandit/db/schema/builder-turns";
import { llmProxyRequests } from "@wandit/db/schema/llm-proxy-requests";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";

/** Row shape the service inserts; `id` and `createdAt` default in Postgres. */
export type NewLlmProxyRequest = Omit<
	typeof llmProxyRequests.$inferInsert,
	"id" | "createdAt"
>;

/**
 * The service only needs `insert`; the type is structural so a spec can
 * pass a plain object without a cast.
 */
export type LlmProxyRequestWriter = Pick<LlmProxyRequestsRepository, "insert">;

/** Spend and token sums of one turn for one model, in whole tokens/micros. */
export type LlmProxyModelSum = {
	model: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	usdMicros: number;
};

/** Spend and token sums of one turn across all models, with the per-model rows. */
export type LlmProxyTurnSum = {
	usdMicros: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	byModel: LlmProxyModelSum[];
	/** Billed rows that still wait for their gateway cost. The reconcile sweep reads that cost by generation id. */
	unpricedGatewayRows: number;
};

/** One billed row of a turn that has no gateway cost yet. */
export type LlmProxyUnpricedRow = {
	model: string;
	/** Gateway generation id, `gen_...`, from the `x-generation-id` header. */
	generationId: string;
	/** What the row bills now, in USD micros: the table price of the counts seen before the stream ended. */
	usdMicros: number;
};

// The rows that a settle bills: an answered request, a client abort, and a
// stream that died after the status line. The provider bills the tokens of all three.
const billedRowFilter = sql`(${llmProxyRequests.status} in ('ok', 'client_aborted') or (${llmProxyRequests.status} = 'upstream_error' and ${llmProxyRequests.reason} = 'stream_failed'))`;

// A billed row of the Vercel AI Gateway (generation id `gen_...`) whose stream
// ended before the final event: it has no gateway cost and only partial counts.
// starts_with, not LIKE: `_` is a LIKE wildcard.
const unpricedGatewayRowFilter = sql`(${llmProxyRequests.gatewayUsdMicros} is null and starts_with(${llmProxyRequests.upstreamRequestId}, 'gen_') and (${llmProxyRequests.status} <> 'ok' or ${llmProxyRequests.reason} is not null))`;

// Raw Postgres row of the per-model sums; bigint columns come back as
// strings under node-postgres.
type LlmProxyModelSumDbRow = {
	model: string | null;
	usd_micros: number | string;
	input_tokens: number | string;
	output_tokens: number | string;
	cache_read_tokens: number | string;
	cache_write_tokens: number | string;
};

// Raw Postgres row for the `sumByTurn` query: the per-model sums plus the
// count of the unpriced gateway rows of the group.
type LlmProxyTurnModelDbRow = LlmProxyModelSumDbRow & {
	unpriced_gateway_rows: number | string;
};

// Raw Postgres row for the `listUnpricedGatewayRows` query; bigint columns
// come back as strings under node-postgres. `model` and `generation_id` are
// never null: the query drops a null model, and starts_with drops a null id.
type LlmProxyUnpricedDbRow = {
	model: string;
	generation_id: string;
	usd_micros: number | string;
};

// Raw Postgres row for the per-model query of `sumByChat`; bigint columns
// come back as strings under node-postgres. `model` is never null: the
// query drops rows with a null model.
type LlmProxyChatModelDbRow = LlmProxyModelSumDbRow & {
	model: string;
	request_count: number | string;
};

// Raw Postgres row for the turn query of `sumByChat`.
type ChatTurnsDbRow = {
	turn_count: number | string;
	credits: number | string;
};

// Default and max row cap for `listUnpricedGatewayRows`.
const DEFAULT_UNPRICED_GATEWAY_LIMIT = 500;
const MAX_UNPRICED_GATEWAY_LIMIT = 1_000;

/** Drizzle repository for the `llm_proxy_requests` table. */
@Injectable()
export class LlmProxyRequestsRepository {
	// The Pick keeps the constructor param structural: specs pass a literal.
	constructor(
		@Inject(DATABASE)
		private readonly db: Pick<Database, "insert" | "execute">,
	) {}

	async insert(row: NewLlmProxyRequest): Promise<{ id: string }> {
		const [inserted] = await this.db
			.insert(llmProxyRequests)
			.values(row)
			.returning({ id: llmProxyRequests.id });
		if (inserted === undefined) {
			throw new Error("llm_proxy_requests insert returned no row");
		}
		return { id: inserted.id };
	}

	/** Total spend of one run in USD micros; 0 when the run has no rows. */
	async sumUsdMicrosByRun(runId: string): Promise<number> {
		const result = await this.db.execute<{ usd_micros: number | string }>(
			sql`select coalesce(sum(${llmProxyRequests.usdMicros}), 0)::bigint as usd_micros from ${llmProxyRequests} where ${llmProxyRequests.runId} = ${runId}`,
		);
		const row = result.rows[0];
		// bigint comes back as a string under node-postgres.
		return Number(row?.usd_micros ?? 0);
	}

	/**
	 * When the turn's first proxy request left the sandbox, as epoch ms:
	 * the earliest `createdAt` minus its `latencyMs`, over every status.
	 * Null when the turn has no row. Only the `builder-turn.timing` log
	 * line reads it; money never does.
	 */
	async firstRequestStartedAtMs(turnId: string): Promise<number | null> {
		const result = await this.db.execute<{
			started_at_ms: number | string | null;
		}>(sql`
			select (extract(epoch from min(
				${llmProxyRequests.createdAt}
				- coalesce(${llmProxyRequests.latencyMs}, 0) * interval '1 millisecond'
			)) * 1000)::bigint as started_at_ms
			from ${llmProxyRequests}
			where ${llmProxyRequests.turnId} = ${turnId}
		`);
		const value = result.rows[0]?.started_at_ms ?? null;
		// bigint comes back as a string under node-postgres.
		return value === null ? null : Number(value);
	}

	/**
	 * The cap of the first spend-cap refusal of the turn: `run_cap` (402
	 * V2_RUN_CAP_REACHED) or `daily_cap` (402 V2_DAILY_CAP_REACHED). Null
	 * when the proxy refused no request of the turn on a cap. The runtime
	 * reads it at the stream end to stop the turn on that cap.
	 */
	async capRejectionReason(
		turnId: string,
	): Promise<"run_cap" | "daily_cap" | null> {
		const result = await this.db.execute<{ reason: string | null }>(sql`
			select ${llmProxyRequests.reason} as reason
			from ${llmProxyRequests}
			where
				${llmProxyRequests.turnId} = ${turnId}
				and ${llmProxyRequests.status} = 'cap_rejected'
				and ${llmProxyRequests.reason} in ('run_cap', 'daily_cap')
			order by ${llmProxyRequests.createdAt}
			limit 1
		`);
		const reason = result.rows[0]?.reason;
		return reason === "run_cap" || reason === "daily_cap" ? reason : null;
	}

	/**
	 * Spend and token sums of one turn, grouped by model. Only billed rows
	 * count: `ok`, `client_aborted`, and `upstream_error` with reason
	 * `stream_failed`. The last two carry the usage that the upstream sent
	 * before the stream ended. Rejected rows and failures before the status
	 * line carry none. Also counts the unpriced gateway rows. All zeros when
	 * the turn has no rows.
	 */
	async sumByTurn(turnId: string): Promise<LlmProxyTurnSum> {
		const result = await this.db.execute<LlmProxyTurnModelDbRow>(sql`
			select
				${llmProxyRequests.model} as model,
				coalesce(sum(${llmProxyRequests.usdMicros}), 0)::bigint as usd_micros,
				coalesce(sum(${llmProxyRequests.inputTokens}), 0)::bigint as input_tokens,
				coalesce(sum(${llmProxyRequests.outputTokens}), 0)::bigint as output_tokens,
				coalesce(sum(${llmProxyRequests.cacheReadTokens}), 0)::bigint as cache_read_tokens,
				coalesce(sum(${llmProxyRequests.cacheWriteTokens}), 0)::bigint as cache_write_tokens,
				count(*) filter (where ${unpricedGatewayRowFilter})::bigint as unpriced_gateway_rows
			from ${llmProxyRequests}
			where
				${llmProxyRequests.turnId} = ${turnId}
				and ${billedRowFilter}
			group by ${llmProxyRequests.model}
			order by ${llmProxyRequests.model}
		`);

		const sum: LlmProxyTurnSum = {
			usdMicros: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			byModel: [],
			unpricedGatewayRows: 0,
		};
		for (const row of result.rows) {
			// `model` is nullable (rejected rows store null); a counted row
			// always carries one, so a null group cannot carry billable usage.
			if (row.model === null) {
				continue;
			}
			const modelSum: LlmProxyModelSum = {
				model: row.model,
				inputTokens: Number(row.input_tokens),
				outputTokens: Number(row.output_tokens),
				cacheReadTokens: Number(row.cache_read_tokens),
				cacheWriteTokens: Number(row.cache_write_tokens),
				usdMicros: Number(row.usd_micros),
			};
			sum.byModel.push(modelSum);
			sum.usdMicros += modelSum.usdMicros;
			sum.inputTokens += modelSum.inputTokens;
			sum.outputTokens += modelSum.outputTokens;
			sum.cacheReadTokens += modelSum.cacheReadTokens;
			sum.cacheWriteTokens += modelSum.cacheWriteTokens;
			sum.unpricedGatewayRows += Number(row.unpriced_gateway_rows);
		}
		return sum;
	}

	/**
	 * The billed rows of one turn that wait for their gateway cost, oldest
	 * first. The reconcile-agent-sessions sweep looks each one up at the
	 * gateway. Empty when the turn has no such row.
	 */
	async listUnpricedGatewayRows(
		turnId: string,
		limit = DEFAULT_UNPRICED_GATEWAY_LIMIT,
	): Promise<LlmProxyUnpricedRow[]> {
		// LIMIT: caller-supplied cap up to 1,000 rows (default 500). Upgrade: cursor pagination if a turn exceeds 1,000 aborted requests.
		const safeLimit = Math.max(
			1,
			Math.min(Math.trunc(limit), MAX_UNPRICED_GATEWAY_LIMIT),
		);
		const result = await this.db.execute<LlmProxyUnpricedDbRow>(sql`
			select
				${llmProxyRequests.model} as model,
				${llmProxyRequests.upstreamRequestId} as generation_id,
				coalesce(${llmProxyRequests.usdMicros}, 0)::bigint as usd_micros
			from ${llmProxyRequests}
			where
				${llmProxyRequests.turnId} = ${turnId}
				and ${billedRowFilter}
				and ${unpricedGatewayRowFilter}
				and ${llmProxyRequests.model} is not null
			order by ${llmProxyRequests.createdAt}
			limit ${safeLimit}
		`);
		// bigint comes back as a string under node-postgres.
		return result.rows.map((row) => ({
			model: row.model,
			generationId: row.generation_id,
			usdMicros: Number(row.usd_micros),
		}));
	}

	/**
	 * The full cost of one chat: the proxy rows of its turns, summed per
	 * model, plus the settled credits and the turn count. Only turns of
	 * `projectId` count. All zeros when the chat has no turns.
	 */
	async sumByChat(
		projectId: string,
		chatId: string,
	): Promise<ChatCostResponse> {
		// Every status counts, so a failed stream adds the usage it streamed.
		// The settle counts ok, client_aborted and stream_failed rows. A null model
		// marks a refused request with no tokens and no price: no entry.
		const modelRows = await this.db.execute<LlmProxyChatModelDbRow>(sql`
			select
				${llmProxyRequests.model} as model,
				coalesce(sum(${llmProxyRequests.usdMicros}), 0)::bigint as usd_micros,
				coalesce(sum(${llmProxyRequests.inputTokens}), 0)::bigint as input_tokens,
				coalesce(sum(${llmProxyRequests.outputTokens}), 0)::bigint as output_tokens,
				coalesce(sum(${llmProxyRequests.cacheReadTokens}), 0)::bigint as cache_read_tokens,
				coalesce(sum(${llmProxyRequests.cacheWriteTokens}), 0)::bigint as cache_write_tokens,
				count(*)::bigint as request_count
			from ${llmProxyRequests}
			inner join ${builderTurns}
				on ${builderTurns.id} = ${llmProxyRequests.turnId}
			where
				${builderTurns.chatId} = ${chatId}
				and ${builderTurns.projectId} = ${projectId}
				and ${llmProxyRequests.model} is not null
			group by ${llmProxyRequests.model}
			order by ${llmProxyRequests.model}
		`);
		// A separate query: the join above repeats a turn once per proxy
		// row, so a sum of `credits` over it would count a turn many times.
		const turnRows = await this.db.execute<ChatTurnsDbRow>(sql`
			select
				count(*)::bigint as turn_count,
				coalesce(sum(${builderTurns.credits}), 0)::bigint as credits
			from ${builderTurns}
			where
				${builderTurns.chatId} = ${chatId}
				and ${builderTurns.projectId} = ${projectId}
		`);

		// bigint comes back as a string under node-postgres. A chat stays far
		// below 2^53 micros or tokens, so Number() is exact.
		const cost: ChatCostResponse = {
			usdMicros: 0,
			credits: Number(turnRows.rows[0]?.credits ?? 0),
			turnCount: Number(turnRows.rows[0]?.turn_count ?? 0),
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			byModel: [],
		};
		for (const row of modelRows.rows) {
			const usdMicros = Number(row.usd_micros);
			cost.byModel.push({
				model: row.model,
				usdMicros,
				requestCount: Number(row.request_count),
			});
			cost.usdMicros += usdMicros;
			cost.inputTokens += Number(row.input_tokens);
			cost.outputTokens += Number(row.output_tokens);
			cost.cacheReadTokens += Number(row.cache_read_tokens);
			cost.cacheWriteTokens += Number(row.cache_write_tokens);
		}
		return cost;
	}
}
