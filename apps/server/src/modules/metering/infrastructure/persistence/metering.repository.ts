/**
 * Drizzle reads and writes on `ai_usage_events` and its generation refs.
 * Called by `MeteringService`; holds the CAS updates and the sweep
 * selections behind the metering state machine.
 */
import { isDeepStrictEqual } from "node:util";

import { Inject, Injectable } from "@nestjs/common";
import {
	and,
	asc,
	eq,
	gt,
	inArray,
	isNull,
	lt,
	lte,
	ne,
	or,
	sql,
} from "@wandit/db";
import { connectorGenerationAttempts } from "@wandit/db/schema/connector-generation-attempts";
import {
	aiProviderCallEvidence,
	aiUsageEvents,
	aiUsageGenerationRefs,
} from "@wandit/db/schema/credits";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import type { AppAiUsageSummary } from "../../domain/metering";
import type {
	AiProviderCallEvidence,
	ProviderCallEvidenceCost,
	ProviderCallEvidenceInput,
} from "../../domain/provider-call-evidence";

export type MeteringTransaction = Parameters<
	Parameters<Database["transaction"]>[0]
>[0];

type MeteringDbClient = Pick<
	Database,
	"execute" | "insert" | "select" | "update"
>;

export type AiUsageEventRow = typeof aiUsageEvents.$inferSelect;
export type AiUsageGenerationRefRow = typeof aiUsageGenerationRefs.$inferSelect;
export type InsertAiUsageEvent = typeof aiUsageEvents.$inferInsert;

export type InsertAiUsageGenerationRef = Pick<
	typeof aiUsageGenerationRefs.$inferInsert,
	"gatewayGenerationId" | "providerSource" | "stepUsage" | "usageEventId"
>;

/**
 * The columns a state transition may write. `reservedCredits` grows only
 * through a checkpoint.
 */
export type AiUsageEventPatch = Partial<
	Pick<
		AiUsageEventRow,
		| "cacheReadTokens"
		| "cacheWriteTokens"
		| "executionLeaseExpiresAt"
		| "executionLeaseToken"
		| "finalCredits"
		| "inputTokens"
		| "model"
		| "nextReconcileAttemptAt"
		| "outputTokens"
		| "pricingSnapshot"
		| "provider"
		| "rawUsage"
		| "reconcileAttempts"
		| "reconciledAt"
		| "reconciledCostUsdMicros"
		| "reservedCredits"
		| "settledAt"
		| "status"
	>
>;

const PERSONAL_CLIPPER_RESERVATION_STALE_EXTENSION_MS = 30 * 60_000;

@Injectable()
export class MeteringRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	transaction<T>(
		fn: (transaction: MeteringTransaction) => Promise<T>,
	): Promise<T> {
		return this.db.transaction(fn);
	}

	async acquireOperationLock(
		operationKey: string,
		transaction: MeteringTransaction,
	): Promise<void> {
		await transaction.execute(
			sql`select pg_advisory_xact_lock(hashtext(${operationKey}))`,
		);
	}

	async findEventById(
		eventId: string,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow | null> {
		const [row] = await client
			.select()
			.from(aiUsageEvents)
			.where(eq(aiUsageEvents.id, eventId))
			.limit(1);

		return row ?? null;
	}

	async findEventByIdempotencyKey(
		idempotencyKey: string,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow | null> {
		const [row] = await client
			.select()
			.from(aiUsageEvents)
			.where(eq(aiUsageEvents.idempotencyKey, idempotencyKey))
			.limit(1);

		return row ?? null;
	}

	/**
	 * The final charge in cc of each event that exists for `idempotencyKeys`.
	 * The hosting meter reads it to skip a billed day. A key with no event is not in the result.
	 */
	async findChargesByKeys(
		idempotencyKeys: readonly string[],
	): Promise<{ idempotencyKey: string; finalCredits: number | null }[]> {
		if (idempotencyKeys.length === 0) {
			return [];
		}

		// LIMIT: one IN list, at most 65,535 keys. Upgrade: chunks of 10,000.
		return this.db
			.select({
				finalCredits: aiUsageEvents.finalCredits,
				idempotencyKey: aiUsageEvents.idempotencyKey,
			})
			.from(aiUsageEvents)
			.where(inArray(aiUsageEvents.idempotencyKey, [...idempotencyKeys]));
	}

	async insertEvent(
		input: InsertAiUsageEvent,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow> {
		const [inserted] = await client
			.insert(aiUsageEvents)
			.values(input)
			.onConflictDoNothing({ target: aiUsageEvents.idempotencyKey })
			.returning();

		if (inserted) {
			return inserted;
		}

		const existing = await this.findEventByIdempotencyKey(
			input.idempotencyKey,
			client,
		);

		if (!existing) {
			throw new Error(
				`AI usage event ${input.idempotencyKey} disappeared after conflict`,
			);
		}

		return existing;
	}

	async updateEvent(
		eventId: string,
		expectedStatuses: readonly AiUsageEventRow["status"][],
		patch: AiUsageEventPatch,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow | null> {
		if (expectedStatuses.length === 0) {
			throw new Error("AI usage event update requires an expected status");
		}

		const [updated] = await client
			.update(aiUsageEvents)
			.set(patch)
			.where(
				and(
					eq(aiUsageEvents.id, eventId),
					inArray(aiUsageEvents.status, [...expectedStatuses]),
				),
			)
			.returning();

		return updated ?? null;
	}

	async transitionEventAttemptRef(
		eventId: string,
		expectedAttemptRef: string,
		nextAttemptRef: string,
		expectedStatuses: readonly AiUsageEventRow["status"][],
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow | null> {
		if (expectedStatuses.length === 0) {
			throw new Error("Attempt-ref transition requires an expected status");
		}

		const [updated] = await client
			.update(aiUsageEvents)
			.set({ attemptRef: nextAttemptRef })
			.where(
				and(
					eq(aiUsageEvents.id, eventId),
					inArray(aiUsageEvents.status, [...expectedStatuses]),
					eq(aiUsageEvents.attemptRef, expectedAttemptRef),
				),
			)
			.returning();

		return updated ?? null;
	}

	async listGenerationRefs(
		usageEventId: string,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageGenerationRefRow[]> {
		return client
			.select()
			.from(aiUsageGenerationRefs)
			.where(eq(aiUsageGenerationRefs.usageEventId, usageEventId))
			.orderBy(asc(aiUsageGenerationRefs.id));
	}

	async insertGenerationRef(
		input: InsertAiUsageGenerationRef,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageGenerationRefRow> {
		const [inserted] = await client
			.insert(aiUsageGenerationRefs)
			.values({
				gatewayGenerationId: input.gatewayGenerationId,
				providerSource: input.providerSource ?? "vercel",
				stepUsage: input.stepUsage ?? null,
				usageEventId: input.usageEventId,
			})
			.onConflictDoNothing({
				target: aiUsageGenerationRefs.gatewayGenerationId,
			})
			.returning();

		if (inserted) {
			return inserted;
		}

		const [existing] = await client
			.select()
			.from(aiUsageGenerationRefs)
			.where(
				eq(
					aiUsageGenerationRefs.gatewayGenerationId,
					input.gatewayGenerationId,
				),
			)
			.limit(1);

		if (!existing) {
			throw new Error(
				`AI usage generation ${input.gatewayGenerationId} disappeared after conflict`,
			);
		}

		if (existing.usageEventId !== input.usageEventId) {
			throw new Error(
				`Gateway generation ${input.gatewayGenerationId} is already attached to another usage event`,
			);
		}

		const requestedStepUsage = input.stepUsage ?? null;

		// ID-only capture replays are intentionally weak assertions: they cannot
		// erase richer evidence already written by onStepEnd. When the first durable
		// capture had no usage, allow one monotonic enrichment under a compare-and-set.
		if (requestedStepUsage === null) {
			return existing;
		}

		if (existing.stepUsage === null) {
			const [enriched] = await client
				.update(aiUsageGenerationRefs)
				.set({ stepUsage: requestedStepUsage })
				.where(
					and(
						eq(aiUsageGenerationRefs.id, existing.id),
						isNull(aiUsageGenerationRefs.stepUsage),
					),
				)
				.returning();

			if (enriched) {
				return enriched;
			}

			const [current] = await client
				.select()
				.from(aiUsageGenerationRefs)
				.where(eq(aiUsageGenerationRefs.id, existing.id))
				.limit(1);

			if (!current) {
				throw new Error(
					`AI usage generation ${input.gatewayGenerationId} disappeared during evidence enrichment`,
				);
			}

			if (generationStepUsageMatches(current.stepUsage, requestedStepUsage)) {
				return current;
			}
		}

		if (!generationStepUsageMatches(existing.stepUsage, requestedStepUsage)) {
			throw new Error(
				`Gateway generation ${input.gatewayGenerationId} has conflicting step usage`,
			);
		}

		return existing;
	}

	async updateGenerationRefStepUsage(
		generationRefId: string,
		stepUsage: unknown,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageGenerationRefRow> {
		const [updated] = await client
			.update(aiUsageGenerationRefs)
			.set({ stepUsage })
			.where(eq(aiUsageGenerationRefs.id, generationRefId))
			.returning();

		if (!updated) {
			throw new Error(
				`AI usage generation ref ${generationRefId} disappeared during evidence upgrade`,
			);
		}

		return updated;
	}

	async markGenerationRefReconciled(
		generationRefId: string,
		costUsdMicros: number,
		reconciledAt: Date,
		client: MeteringDbClient = this.db,
	): Promise<void> {
		const [updated] = await client
			.update(aiUsageGenerationRefs)
			.set({
				reconciledAt,
				reconciledCostUsdMicros: costUsdMicros,
			})
			.where(eq(aiUsageGenerationRefs.id, generationRefId))
			.returning({ id: aiUsageGenerationRefs.id });

		if (!updated) {
			throw new Error(
				`AI usage generation ref ${generationRefId} disappeared during reconciliation`,
			);
		}
	}

	async listProviderCallEvidence(
		usageEventId: string,
		client: MeteringDbClient = this.db,
	): Promise<AiProviderCallEvidence[]> {
		return client
			.select()
			.from(aiProviderCallEvidence)
			.where(eq(aiProviderCallEvidence.usageEventId, usageEventId))
			.orderBy(
				asc(aiProviderCallEvidence.createdAt),
				asc(aiProviderCallEvidence.id),
			);
	}

	async findProviderCallEvidenceById(
		evidenceId: string,
		client: MeteringDbClient = this.db,
	): Promise<AiProviderCallEvidence | null> {
		const [row] = await client
			.select()
			.from(aiProviderCallEvidence)
			.where(eq(aiProviderCallEvidence.id, evidenceId))
			.limit(1);

		return row ?? null;
	}

	/** Idempotent on `idempotencyKey`: a replay returns the existing row. */
	async insertProviderCallEvidence(
		input: ProviderCallEvidenceInput & { usageEventId: string },
		client: MeteringDbClient = this.db,
	): Promise<AiProviderCallEvidence> {
		const [inserted] = await client
			.insert(aiProviderCallEvidence)
			.values({
				chargedUsdMicros: input.chargedUsdMicros ?? null,
				costSource: input.costSource ?? null,
				costStatus: input.costStatus,
				customerBillable: input.customerBillable,
				idempotencyKey: input.idempotencyKey,
				providerRequestId: input.providerRequestId ?? null,
				rateUsdMicrosPerUnit: input.rateUsdMicrosPerUnit ?? null,
				rawReceipt: input.rawReceipt ?? null,
				transport: input.transport,
				unitKind: input.unitKind,
				units: input.units,
				usageEventId: input.usageEventId,
			})
			.onConflictDoNothing({ target: aiProviderCallEvidence.idempotencyKey })
			.returning();

		if (inserted) {
			return inserted;
		}

		const [existing] = await client
			.select()
			.from(aiProviderCallEvidence)
			.where(eq(aiProviderCallEvidence.idempotencyKey, input.idempotencyKey))
			.limit(1);

		if (!existing) {
			throw new Error(
				`Provider call evidence ${input.idempotencyKey} disappeared after conflict`,
			);
		}

		if (existing.usageEventId !== input.usageEventId) {
			throw new Error(
				`Provider call evidence ${input.idempotencyKey} is already attached to another usage event`,
			);
		}

		return existing;
	}

	async updateProviderCallEvidenceCost(
		evidenceId: string,
		cost: ProviderCallEvidenceCost & { units: number },
		client: MeteringDbClient = this.db,
	): Promise<AiProviderCallEvidence> {
		const [updated] = await client
			.update(aiProviderCallEvidence)
			.set({
				chargedUsdMicros: cost.chargedUsdMicros,
				costSource: cost.costSource ?? null,
				costStatus: cost.costStatus,
				rateUsdMicrosPerUnit: cost.rateUsdMicrosPerUnit ?? null,
				...(cost.rawReceipt === undefined
					? {}
					: { rawReceipt: cost.rawReceipt }),
				units: cost.units,
				updatedAt: new Date(),
			})
			.where(eq(aiProviderCallEvidence.id, evidenceId))
			.returning();

		if (!updated) {
			throw new Error(
				`Provider call evidence ${evidenceId} disappeared during cost settlement`,
			);
		}

		return updated;
	}

	/**
	 * Cross-replica execution lease: single-statement compare-and-set, safe
	 * across replicas without advisory locks. Succeeds only on a still-reserved
	 * event whose lease is absent or expired; exactly one racer wins.
	 */
	async acquireExecutionLease(
		eventId: string,
		token: string,
		ttlMs: number,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow | null> {
		const [leased] = await client
			.update(aiUsageEvents)
			.set({
				executionLeaseExpiresAt: this.leaseExpiry(ttlMs),
				executionLeaseToken: token,
			})
			.where(
				and(
					eq(aiUsageEvents.id, eventId),
					eq(aiUsageEvents.status, "reserved"),
					or(
						isNull(aiUsageEvents.executionLeaseToken),
						lt(aiUsageEvents.executionLeaseExpiresAt, sql`now()`),
					),
				),
			)
			.returning();

		return leased ?? null;
	}

	/** Token CAS: extends the lease only while this holder still owns it. */
	async heartbeatExecutionLease(
		eventId: string,
		token: string,
		ttlMs: number,
		client: MeteringDbClient = this.db,
	): Promise<boolean> {
		const [renewed] = await client
			.update(aiUsageEvents)
			.set({ executionLeaseExpiresAt: this.leaseExpiry(ttlMs) })
			.where(
				and(
					eq(aiUsageEvents.id, eventId),
					eq(aiUsageEvents.status, "reserved"),
					eq(aiUsageEvents.executionLeaseToken, token),
				),
			)
			.returning({ id: aiUsageEvents.id });

		return renewed !== undefined;
	}

	/** Token CAS: clears both lease columns when this holder still owns it. */
	async releaseExecutionLease(
		eventId: string,
		token: string,
		client: MeteringDbClient = this.db,
	): Promise<void> {
		await client
			.update(aiUsageEvents)
			.set({ executionLeaseExpiresAt: null, executionLeaseToken: null })
			.where(
				and(
					eq(aiUsageEvents.id, eventId),
					eq(aiUsageEvents.executionLeaseToken, token),
				),
			);
	}

	/**
	 * `reserved` rows older than `createdBefore`; `agent_session` rows use
	 * `agentSessionCreatedBefore` when the caller passes one.
	 */
	listStaleReserved(
		createdBefore: Date,
		limit: number,
		client: MeteringDbClient = this.db,
		agentSessionCreatedBefore?: Date,
	): Promise<AiUsageEventRow[]> {
		const personalClipperCreatedBefore = new Date(
			createdBefore.getTime() - PERSONAL_CLIPPER_RESERVATION_STALE_EXTENSION_MS,
		);

		return client
			.select()
			.from(aiUsageEvents)
			.where(
				and(
					eq(aiUsageEvents.status, "reserved"),
					// A live builder turn keeps the longer agent-session window; every
					// other operation keeps the caller's cutoff.
					agentSessionCreatedBefore === undefined
						? lt(aiUsageEvents.createdAt, createdBefore)
						: or(
								and(
									eq(aiUsageEvents.operation, "agent_session"),
									lt(aiUsageEvents.createdAt, agentSessionCreatedBefore),
								),
								and(
									ne(aiUsageEvents.operation, "agent_session"),
									lt(aiUsageEvents.createdAt, createdBefore),
								),
							),
					// The scheduled sweep passes the normal 40-minute cutoff. Only a
					// reservation tied to a still-running Personal Clipper attempt gets
					// the additional 30 minutes; all other rows remain selectable.
					or(
						lt(aiUsageEvents.createdAt, personalClipperCreatedBefore),
						sql`not exists (
							select 1
							from ${connectorGenerationAttempts}
							where ${connectorGenerationAttempts.id}::text = ${aiUsageEvents.attemptRef}
								and ${connectorGenerationAttempts.status} = ${"running"}
								and ${connectorGenerationAttempts.toolName} = ${"personal_clipper_create"}
						)`,
					),
					// Never refund a hold whose stream is provably live on another
					// replica: an unexpired execution lease excludes the row.
					or(
						isNull(aiUsageEvents.executionLeaseExpiresAt),
						lt(aiUsageEvents.executionLeaseExpiresAt, sql`now()`),
					),
				),
			)
			.orderBy(asc(aiUsageEvents.createdAt), asc(aiUsageEvents.id))
			.limit(limit);
	}

	/**
	 * Median final charge of a project's recent events of one operation, in cc.
	 * `percentile_cont` is the Postgres median aggregate: one statement over the
	 * newest `limit` rows, no client-side pass. Null when no row qualifies.
	 */
	async medianSettledCredits(
		projectId: string,
		operation: AiUsageEventRow["operation"],
		limit = 10,
		client: MeteringDbClient = this.db,
	): Promise<number | null> {
		const result = await client.execute<{
			median: number | string | null;
		}>(sql`
			select percentile_cont(0.5) within group (order by t.final_credits) as median
			from (
				select final_credits
				from ai_usage_events
				where project_id = ${projectId}
					and operation = ${operation}
					and status in ('settled', 'reconciled')
					and final_credits is not null
				order by settled_at desc nulls last, created_at desc
				limit ${limit}
			) t
		`);

		const median = result.rows[0]?.median;

		return median === null || median === undefined
			? null
			: Math.round(Number(median));
	}

	/**
	 * The project's builder spend since `monthStartUtc`, in cc: the turns and the tool charges under them.
	 * A reserved hold counts at its reserve so a running turn cannot sneak under the cap.
	 * An app_ai_gateway row has no parent, so it stays out.
	 */
	async monthlySpendCredits(
		projectId: string,
		monthStartUtc: Date,
		client: MeteringDbClient = this.db,
	): Promise<number> {
		const result = await client.execute<{
			total: number | string | null;
		}>(sql`
			select coalesce(sum(coalesce(final_credits, reserved_credits)), 0) as total
			from ai_usage_events
			where project_id = ${projectId}
				and (operation = ${"agent_session"} or parent_event_id is not null)
				and created_at >= ${monthStartUtc}
				and status <> ${"refunded"}
		`);

		const total = result.rows[0]?.total;

		return total === null || total === undefined
			? 0
			: Math.round(Number(total));
	}

	/**
	 * The tool charges under the hold `parentEventId` of the project, in cc. An open child
	 * counts at its reserve, a refund counts 0. The builder-turn pulse adds it to the LLM spend.
	 */
	async childSpendCredits(
		projectId: string,
		parentEventId: string,
		client: MeteringDbClient = this.db,
	): Promise<number> {
		// LIMIT: direct children only. An image or video under a connector child of the turn is not counted,
		// but monthlySpendCredits counts it. No V2 caller reserves a connector under a turn today.
		// Upgrade: also sum the rows whose parent is a child of parentEventId.
		// The partial index ai_usage_events_parentEventId_idx serves the parent filter.
		const result = await client.execute<{
			total: number | string | null;
		}>(sql`
			select coalesce(sum(coalesce(final_credits, reserved_credits)), 0) as total
			from ai_usage_events
			where parent_event_id = ${parentEventId}
				and project_id = ${projectId}
				and status <> ${"refunded"}
		`);

		// Postgres answers a bigint sum as a string.
		return Math.round(Number(result.rows[0]?.total ?? 0));
	}

	/**
	 * Raises the live spend of a reserved hold to `liveSpendCredits` cc and returns the row.
	 * MeteringService.reportLiveSpend calls it. Null when the event is not reserved: a closed hold writes nothing.
	 */
	async reportLiveSpend(
		eventId: string,
		liveSpendCredits: number,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow | null> {
		const [updated] = await client
			.update(aiUsageEvents)
			// The Redis spend counter of a run can read 0 after a fault, so the stored value never goes down.
			.set({
				liveSpendCredits: sql`greatest(coalesce(${aiUsageEvents.liveSpendCredits}, 0), ${liveSpendCredits})`,
			})
			.where(
				and(
					eq(aiUsageEvents.id, eventId),
					eq(aiUsageEvents.status, "reserved"),
				),
			)
			.returning();

		return updated ?? null;
	}

	/**
	 * The spend of one project on one operation since `sinceUtc`, in cc. A
	 * reserved hold counts at its reserve, a refund counts 0. The project
	 * spend cap of MeteringService.reserveWithReplay reads it under the payer lock.
	 */
	async operationSpendCredits(
		projectId: string,
		operation: AiUsageEventRow["operation"],
		sinceUtc: Date,
		client: MeteringDbClient = this.db,
	): Promise<number> {
		const result = await client.execute<{
			total: number | string | null;
		}>(sql`
			select coalesce(sum(coalesce(final_credits, reserved_credits)), 0) as total
			from ai_usage_events
			where project_id = ${projectId}
				and operation = ${operation}
				and created_at >= ${sinceUtc}
				and status <> ${"refunded"}
		`);

		// Postgres answers a bigint sum as a string.
		return Math.round(Number(result.rows[0]?.total ?? 0));
	}

	/**
	 * Billed `operation` events of the project since `monthStartUtc`: their
	 * credit sum in cc and their count. Settled, reconciled, and
	 * reconcile_failed rows with a final charge count: each one holds a
	 * settle debit. An open hold or a refund is no bill. The AI panel reads it.
	 */
	async monthlyBilledUsage(
		projectId: string,
		operation: AiUsageEventRow["operation"],
		monthStartUtc: Date,
	): Promise<{ credits: number; requests: number }> {
		const result = await this.db.execute<{
			credits: number | string | null;
			requests: number | string | null;
		}>(sql`
			select coalesce(sum(final_credits), 0) as credits, count(*) as requests
			from ai_usage_events
			where project_id = ${projectId}
				and operation = ${operation}
				and created_at >= ${monthStartUtc}
				and status in ('settled', 'reconciled', 'reconcile_failed')
				and final_credits is not null
		`);

		// Postgres answers a bigint sum and count as strings.
		const row = result.rows[0];
		return {
			credits: Math.round(Number(row?.credits ?? 0)),
			requests: Number(row?.requests ?? 0),
		};
	}

	/**
	 * Billed usage summary for one project's `operation`: today, yesterday,
	 * this month, all time, last activity, daily buckets, and monthly breakdown
	 * by model. Settled, reconciled, and reconcile_failed rows with a final
	 * charge count. The AI panel reads it.
	 */
	async appAiUsageSummary(
		projectId: string,
		operation: AiUsageEventRow["operation"],
		windows: {
			/** UTC start of today. */
			dayStartUtc: Date;
			/** UTC start of yesterday. */
			yesterdayStartUtc: Date;
			/** UTC start of the current month. */
			monthStartUtc: Date;
			/** Earliest UTC day included in the daily history series. */
			historyStartUtc: Date;
		},
	): Promise<AppAiUsageSummary> {
		const [totalsResult, dailyResult, modelResult] = await Promise.all([
			this.db.execute<{
				today_credits: number | string | null;
				today_requests: number | string | null;
				yesterday_credits: number | string | null;
				month_credits: number | string | null;
				month_requests: number | string | null;
				all_time_credits: number | string | null;
				all_time_requests: number | string | null;
				last_used_at: Date | string | null;
			}>(sql`
				select
					coalesce(sum(final_credits) filter (where created_at >= ${windows.dayStartUtc}), 0) as today_credits,
					count(*) filter (where created_at >= ${windows.dayStartUtc}) as today_requests,
					coalesce(sum(final_credits) filter (where created_at >= ${windows.yesterdayStartUtc} and created_at < ${windows.dayStartUtc}), 0) as yesterday_credits,
					coalesce(sum(final_credits) filter (where created_at >= ${windows.monthStartUtc}), 0) as month_credits,
					count(*) filter (where created_at >= ${windows.monthStartUtc}) as month_requests,
					coalesce(sum(final_credits), 0) as all_time_credits,
					count(*) as all_time_requests,
					max(created_at) as last_used_at
				from ai_usage_events
				where project_id = ${projectId}
					and operation = ${operation}
					and status in ('settled', 'reconciled', 'reconcile_failed')
					and final_credits is not null
			`),
			this.db.execute<{
				day: string;
				credits: number | string | null;
				requests: number | string | null;
			}>(sql`
				select
					to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
					coalesce(sum(final_credits), 0) as credits,
					count(*) as requests
				from ai_usage_events
				where project_id = ${projectId}
					and operation = ${operation}
					and created_at >= ${windows.historyStartUtc}
					and status in ('settled', 'reconciled', 'reconcile_failed')
					and final_credits is not null
				group by 1
				order by 1 asc
			`),
			this.db.execute<{
				model: string;
				today_credits: number | string | null;
				month_credits: number | string | null;
				requests: number | string | null;
			}>(sql`
				select
					model,
					coalesce(sum(final_credits) filter (where created_at >= ${windows.dayStartUtc}), 0) as today_credits,
					coalesce(sum(final_credits), 0) as month_credits,
					count(*) as requests
				from ai_usage_events
				where project_id = ${projectId}
					and operation = ${operation}
					and created_at >= ${windows.monthStartUtc}
					and status in ('settled', 'reconciled', 'reconcile_failed')
					and final_credits is not null
					and model is not null
				group by model
				order by month_credits desc, requests desc
			`),
		]);

		const totals = totalsResult.rows[0];
		const rawLastUsed = totals?.last_used_at ?? null;
		const lastUsedAt =
			rawLastUsed === null
				? null
				: rawLastUsed instanceof Date
					? rawLastUsed
					: new Date(rawLastUsed);

		return {
			allTimeCredits: Math.round(Number(totals?.all_time_credits ?? 0)),
			allTimeRequests: Number(totals?.all_time_requests ?? 0),
			dailyUsage: dailyResult.rows.map((row) => ({
				credits: Math.round(Number(row.credits ?? 0)),
				date: row.day,
				requests: Number(row.requests ?? 0),
			})),
			lastUsedAt,
			modelUsage: modelResult.rows.map((row) => ({
				model: row.model,
				monthCredits: Math.round(Number(row.month_credits ?? 0)),
				requests: Number(row.requests ?? 0),
				todayCredits: Math.round(Number(row.today_credits ?? 0)),
			})),
			monthCredits: Math.round(Number(totals?.month_credits ?? 0)),
			monthRequests: Number(totals?.month_requests ?? 0),
			todayCredits: Math.round(Number(totals?.today_credits ?? 0)),
			todayRequests: Number(totals?.today_requests ?? 0),
			yesterdayCredits: Math.round(Number(totals?.yesterday_credits ?? 0)),
		};
	}

	/** Reserved (still-open) holds of one operation owned by one acting user. */
	async countReservedByActor(
		operation: AiUsageEventRow["operation"],
		actorUserId: string,
		client: MeteringDbClient = this.db,
	): Promise<number> {
		const [row] = await client
			.select({ count: sql<number>`count(*)::int` })
			.from(aiUsageEvents)
			.where(
				and(
					eq(aiUsageEvents.operation, operation),
					eq(aiUsageEvents.status, "reserved"),
					eq(aiUsageEvents.userId, actorUserId),
				),
			);

		return row?.count ?? 0;
	}

	/**
	 * Settled agent-session rows with `youngerThan` < settled_at < `olderThan`,
	 * oldest first. The reconcile sweep reads one page per call.
	 */
	listSettledAgentSessions(
		olderThan: Date,
		youngerThan: Date,
		limit = 200,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow[]> {
		return client
			.select()
			.from(aiUsageEvents)
			.where(
				and(
					eq(aiUsageEvents.operation, "agent_session"),
					eq(aiUsageEvents.status, "settled"),
					lt(aiUsageEvents.settledAt, olderThan),
					gt(aiUsageEvents.settledAt, youngerThan),
				),
			)
			.orderBy(asc(aiUsageEvents.settledAt))
			.limit(limit);
	}

	/** Due reconcile_failed retries; dead-lettered rows carry NULL and never match. */
	listRetryableReconcileFailed(
		now: Date,
		limit: number,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow[]> {
		return client
			.select()
			.from(aiUsageEvents)
			.where(
				and(
					eq(aiUsageEvents.status, "reconcile_failed"),
					lte(aiUsageEvents.nextReconcileAttemptAt, now),
				),
			)
			.orderBy(asc(aiUsageEvents.nextReconcileAttemptAt), asc(aiUsageEvents.id))
			.limit(limit);
	}

	/**
	 * Settled events with NO generation refs at all — invisible to
	 * listUnreconciledSettled's EXISTS clause. reconcile() finalizes them from
	 * the settlement evidence once they are old enough for late capture to win.
	 * agent_session events have no refs. reconcile-agent-sessions reprices them
	 * from llm_proxy_requests, so this sweep skips them.
	 */
	listSettledWithoutRefs(
		createdBefore: Date,
		limit: number,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow[]> {
		return client
			.select()
			.from(aiUsageEvents)
			.where(
				and(
					eq(aiUsageEvents.status, "settled"),
					ne(aiUsageEvents.operation, "agent_session"),
					lt(aiUsageEvents.createdAt, createdBefore),
					sql<boolean>`not exists (
						select 1
						from ${aiUsageGenerationRefs}
						where ${aiUsageGenerationRefs.usageEventId} = ${aiUsageEvents.id}
					)`,
				),
			)
			.orderBy(asc(aiUsageEvents.createdAt), asc(aiUsageEvents.id))
			.limit(limit);
	}

	private leaseExpiry(ttlMs: number) {
		if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
			throw new Error("Execution lease TTL must be a positive integer");
		}

		return sql<Date>`now() + (${ttlMs} * interval '1 millisecond')`;
	}

	listUnreconciledSettled(
		createdBefore: Date,
		limit: number,
		client: MeteringDbClient = this.db,
	): Promise<AiUsageEventRow[]> {
		return client
			.select()
			.from(aiUsageEvents)
			.where(
				and(
					eq(aiUsageEvents.status, "settled"),
					lt(aiUsageEvents.createdAt, createdBefore),
					sql<boolean>`exists (
						select 1
						from ${aiUsageGenerationRefs}
						where ${aiUsageGenerationRefs.usageEventId} = ${aiUsageEvents.id}
							and ${aiUsageGenerationRefs.reconciledAt} is null
					)`,
				),
			)
			.orderBy(asc(aiUsageEvents.createdAt), asc(aiUsageEvents.id))
			.limit(limit);
	}
}

function generationStepUsageMatches(left: unknown, right: unknown): boolean {
	return isDeepStrictEqual(jsonbComparable(left), jsonbComparable(right));
}

function jsonbComparable(value: unknown): unknown {
	const serialized = JSON.stringify(value);

	return serialized === undefined ? null : JSON.parse(serialized);
}
