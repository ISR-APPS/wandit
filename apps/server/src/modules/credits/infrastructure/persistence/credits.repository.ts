/**
 * Drizzle queries of the credit pools: `credit_ledger`, plan holds, and the
 * in-flight `ai_usage_events` that hold credits. CreditsService calls it.
 */
import { Inject, Injectable } from "@nestjs/common";
import {
	CREDIT_SPEND_ORDER,
	type CreditBucket,
	type CreditKind,
	type PaginationQuery,
} from "@wandit/contracts";
import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	notInArray,
	or,
	type SQL,
	sql,
} from "@wandit/db";
import { productSettings, starterPasses } from "@wandit/db/schema/billing";
import {
	aiUsageEvents,
	type aiUsageOperation,
	type aiUsageStatus,
	creditLedger,
	creditPlanHoldPools,
	creditPlanHolds,
} from "@wandit/db/schema/credits";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import { livePassOfOwner } from "../../../billing/infrastructure/persistence/starter-passes.repository";
import {
	type CreditOwner,
	creditOwnerLockValue,
	ownerColumns,
} from "../../domain/credit-owner";

export type CreditLedgerRow = typeof creditLedger.$inferSelect;
export type CreditPlanHoldRow = typeof creditPlanHolds.$inferSelect;
export type CreditPlanHoldPoolRow = typeof creditPlanHoldPools.$inferSelect;

/** UNIT: integer centi-credits (1 = 0.01 credit) — never whole credits. */
export type CreditBalance = {
	balance: number;
	plan: number;
	promo: number;
	topup: number;
};

/** UNIT: integer centi-credits. settledBalance = settledPlan+settledPromo+settledTopup. */
export type SettledBalanceSnapshot = CreditBalance & {
	settledBalance: number;
	settledPlan: number;
	settledPromo: number;
	settledTopup: number;
	/**
	 * True when `product_settings.starter_pass_required` is on and the pool has no live `starter_passes` row.
	 * The reserve admission refuses then. It comes from the same statement as the sums.
	 */
	starterPassRequired: boolean;
};

/** One activity feed row, still in integer centi-credits and raw DB enums. */
export type CreditActivityRow =
	| {
			createdAt: Date;
			finalCredits: number | null;
			finalizedAt: Date | null;
			id: string;
			operation: AiUsageOperationValue;
			reservedCredits: number;
			source: "usage";
			status: AiUsageStatusValue;
	  }
	| {
			bucket: CreditBucket;
			createdAt: Date;
			delta: number;
			id: string;
			ledgerKind: CreditKind;
			reason: string | null;
			source: "ledger";
	  };

type AiUsageOperationValue = (typeof aiUsageOperation.enumValues)[number];
type AiUsageStatusValue = (typeof aiUsageStatus.enumValues)[number];

/**
 * Fixed-price builds. A build hold settles at its full price or refunds in full, so getSpendableBalance counts it as spent.
 * MeteringService.reserveWithReplay admits these builds only when the spendable balance covers the full hold (founder rule G6).
 */
export const FIXED_PRICE_BUILD_OPERATIONS: readonly AiUsageOperationValue[] = [
	"mobile_build",
	"desktop_build",
];

/**
 * No budget read stops these holds, and they can spend the full hold. getSpendableBalance counts them as spent.
 * A device session (mobile_preview) holds up to 92 minutes and never reports live spend.
 */
const SPENT_AT_RESERVE_OPERATIONS: readonly AiUsageOperationValue[] = [
	...FIXED_PRICE_BUILD_OPERATIONS,
	"mobile_preview",
];

/**
 * These runs stop when MeteringService.reportLiveSpend reads a pool budget of 0 or less.
 * So only their unspent part can pay a fixed-price build. getBuildAdmissionBalance adds back only these holds.
 */
const POOL_BUDGET_OPERATIONS: readonly AiUsageOperationValue[] = [
	"agent_session",
	"page_build",
];

type RawActivityRow = {
	bucket: string | null;
	created_at: string;
	delta: number | null;
	final_credits: number | null;
	finalized_at: string | null;
	id: string;
	ledger_kind: string | null;
	operation: string | null;
	reason: string | null;
	reserved_credits: number | null;
	source: "ledger" | "usage";
	status: string | null;
};

function toCreditActivityRow(raw: RawActivityRow): CreditActivityRow {
	if (raw.source === "usage") {
		return {
			createdAt: new Date(raw.created_at),
			finalCredits: raw.final_credits,
			finalizedAt: raw.finalized_at ? new Date(raw.finalized_at) : null,
			id: raw.id,
			operation: raw.operation as AiUsageOperationValue,
			reservedCredits: Number(raw.reserved_credits ?? 0),
			source: "usage",
			status: raw.status as AiUsageStatusValue,
		};
	}

	return {
		bucket: raw.bucket as CreditBucket,
		createdAt: new Date(raw.created_at),
		delta: Number(raw.delta ?? 0),
		id: raw.id,
		ledgerKind: raw.ledger_kind as CreditKind,
		reason: raw.reason,
		source: "ledger",
	};
}

export type InsertCreditLedgerEntry = {
	bucket: CreditBucket;
	/** UNIT: integer centi-credits (signed). */
	delta: number;
	idempotencyKey?: string;
	kind: CreditKind;
	meta: Record<string, unknown>;
	organizationId?: string | null;
	userId: string | null;
};

export type CreditsTransaction = Parameters<
	Parameters<Database["transaction"]>[0]
>[0];

type CreditsDbClient = Pick<
	Database,
	"execute" | "insert" | "select" | "update"
>;

@Injectable()
export class CreditsRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/**
	 * Serializes every balance mutation for one pool owner.
	 * Lock-value rules live in creditOwnerLockValue — personal keys stay the
	 * raw user id for byte-compatibility with the four sibling repositories.
	 */
	async withOwnerLock<T>(
		owner: CreditOwner,
		fn: (tx: CreditsTransaction) => Promise<T>,
		transaction?: CreditsTransaction,
	): Promise<T> {
		return this.withLockValue(creditOwnerLockValue(owner), fn, transaction);
	}

	/**
	 * Raw advisory-lock variant for non-owner serialization points (the global
	 * consume/refund operation locks keyed by idempotency key). Shares the
	 * hashtext namespace with owner locks on purpose — key shapes are disjoint.
	 */
	async withLockValue<T>(
		lockValue: string,
		fn: (tx: CreditsTransaction) => Promise<T>,
		transaction?: CreditsTransaction,
	): Promise<T> {
		if (transaction) {
			await this.acquireLock(lockValue, transaction);

			return fn(transaction);
		}

		return this.db.transaction(async (tx) => {
			await this.acquireLock(lockValue, tx);

			return fn(tx);
		});
	}

	getBalance(owner: CreditOwner, client: CreditsDbClient = this.db) {
		return this.sumBalances(owner, client);
	}

	/**
	 * Net lifetime personal consumption in integer centi-credits.
	 *
	 * Reservations are consume rows. Settlement/reconciliation/failure refunds
	 * reverse those rows with narrowly keyed grants, so subtracting the matching
	 * refunds keeps failed or over-reserved work from counting as credits used.
	 * Organization rows are deliberately excluded even when user_id records the
	 * acting member. The sum is a bigint: a lifetime total can pass the int
	 * range (21.4M credits). The lifecycle emails and the spend badges read it.
	 */
	async netConsumedCentiCredits(
		userId: string,
		client: CreditsDbClient = this.db,
	): Promise<number> {
		const result = await client.execute(sql`
			select coalesce(-sum(${creditLedger.delta}), 0)::bigint as total
			from ${creditLedger}
			where ${creditLedger.userId} = ${userId}
				and ${creditLedger.organizationId} is null
				and ${this.netConsumptionRowPredicate()}
		`);
		const row = result.rows[0] as { total?: unknown } | undefined;

		return Number(row?.total ?? 0);
	}

	/**
	 * Net consumption of the pool of `owner` since `since`, in integer centi-credits.
	 * It uses the same rows as netConsumedCentiCredits, and it includes in-flight reserves.
	 * The wallet view calls it through CreditsService. The result can be negative when a refund is late.
	 */
	async netConsumedCentiCreditsSince(
		owner: CreditOwner,
		since: Date,
	): Promise<number> {
		// The user_id or organization_id index with created_at serves the owner and date filters.
		const [row] = await this.db
			.select({
				total: sql<string>`coalesce(-sum(${creditLedger.delta}), 0)::bigint`,
			})
			.from(creditLedger)
			.where(
				and(
					this.ledgerOwnerPredicate(owner),
					gte(creditLedger.createdAt, since),
					this.netConsumptionRowPredicate(),
				),
			);

		return Number(row?.total ?? 0);
	}

	/**
	 * Settled net consumption of the personal pools of `userIds`, in integer centi-credits.
	 * A user with an in-flight hold on the personal pool is absent, and so is a user with no consumption.
	 * The user referral sweep calls it through CreditsService to find the friends that built.
	 */
	async settledNetConsumedCentiCreditsByUser(
		userIds: string[],
	): Promise<Map<string, number>> {
		const consumedByUser = new Map<string, number>();

		// An empty id list makes an empty IN list. No user means no query.
		if (userIds.length === 0) {
			return consumedByUser;
		}

		const rows = await this.buildSettledNetConsumedQuery(userIds);

		for (const row of rows) {
			// The personal filter keeps only rows with a user id. The column type stays nullable.
			if (row.userId !== null) {
				consumedByUser.set(row.userId, row.total);
			}
		}

		return consumedByUser;
	}

	/**
	 * Reserved add-back for the settled balance. While an ai_usage_events row
	 * is in flight, its ledger dip equals exactly reserved_credits (every
	 * ledger adjustment commits atomically with a status transition), so
	 * settled = balance + this sum. UNIT: integer centi-credits.
	 */
	async sumReservedCentiCredits(
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	): Promise<number> {
		const [row] = await this.buildSumReservedQuery(owner, client);

		return Number(row?.total ?? 0);
	}

	/**
	 * Balance plus the per-bucket reserve holds as ONE SQL statement, so every
	 * sum comes from the same snapshot under READ COMMITTED. Two separate reads
	 * let a settle commit between them and double- or zero-count the hold.
	 *
	 * The hold per bucket comes from the reserve consume rows (idempotency key
	 * `reserve:<eventId>:<bucket>`, one row per bucket the spend order touched)
	 * of the owner's in-flight events. settledBalance is the sum of the three
	 * settled buckets. UNIT: integer centi-credits.
	 * starter_pass_required is false when the settings row is missing: a fresh database has the switch off.
	 * The settings id is the literal 1: the check product_settings_singleton_id_ck allows no other row.
	 */
	async getSettledBalanceSnapshot(
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	): Promise<SettledBalanceSnapshot> {
		const result = await client.execute(sql`
			with ledger as (
				select ${creditLedger.bucket} as bucket,
					coalesce(sum(${creditLedger.delta}), 0)::int as total
				from ${creditLedger}
				where ${this.ledgerOwnerPredicate(owner)}
				group by ${creditLedger.bucket}
			),
			inflight as (
				select ${aiUsageEvents.id} as id
				from ${aiUsageEvents}
				where ${this.inflightUsageEventPredicate()}
					and ${this.usageEventOwnerPredicate(owner)}
			),
			holds as (
				select ${creditLedger.bucket} as bucket,
					coalesce(sum(-${creditLedger.delta}), 0)::int as total
				from inflight
				join ${creditLedger}
					on ${creditLedger.idempotencyKey} = any(array[
						'reserve:' || inflight.id::text || ':plan',
						'reserve:' || inflight.id::text || ':promo',
						'reserve:' || inflight.id::text || ':topup'
					])
				where ${creditLedger.kind} = 'consume'
				group by ${creditLedger.bucket}
			)
			select
				coalesce((select total from ledger where bucket = 'plan'), 0) as plan,
				coalesce((select total from ledger where bucket = 'promo'), 0) as promo,
				coalesce((select total from ledger where bucket = 'topup'), 0) as topup,
				coalesce((select total from holds where bucket = 'plan'), 0) as hold_plan,
				coalesce((select total from holds where bucket = 'promo'), 0) as hold_promo,
				coalesce((select total from holds where bucket = 'topup'), 0) as hold_topup,
				coalesce((
					select ${productSettings.starterPassRequired} from ${productSettings}
					where ${productSettings.id} = 1
				), false) and not exists (
					select 1 from ${starterPasses}
					where ${livePassOfOwner(owner)}
				) as starter_pass_required
		`);
		// SAFETY: the select above names these seven columns; each value is parsed below.
		const row = result.rows[0] as
			| {
					hold_plan: unknown;
					hold_promo: unknown;
					hold_topup: unknown;
					plan: unknown;
					promo: unknown;
					starter_pass_required: unknown;
					topup: unknown;
			  }
			| undefined;
		const plan = Number(row?.plan ?? 0);
		const promo = Number(row?.promo ?? 0);
		const topup = Number(row?.topup ?? 0);
		const settledPlan = plan + Number(row?.hold_plan ?? 0);
		const settledPromo = promo + Number(row?.hold_promo ?? 0);
		const settledTopup = topup + Number(row?.hold_topup ?? 0);

		return {
			balance: plan + promo + topup,
			plan,
			promo,
			settledBalance: settledPlan + settledPromo + settledTopup,
			settledPlan,
			settledPromo,
			settledTopup,
			starterPassRequired: row?.starter_pass_required === true,
			topup,
		};
	}

	/**
	 * The centi-credits the pool of `owner` can still spend: the ledger balance plus the unspent part
	 * of each in-flight hold (reserved_credits - live_spend_credits). It can be below 0.
	 * One statement gives one snapshot under READ COMMITTED. A hold with no live spend counts as fully unspent.
	 * A build hold or a device-session hold (SPENT_AT_RESERVE_OPERATIONS) counts as spent.
	 */
	async getSpendableBalance(
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	): Promise<number> {
		return this.readSpendableBalance(
			this.buildSpendableBalanceQuery(owner, "live_budget"),
			client,
		);
	}

	/**
	 * The centi-credits that a fixed-price build can use (founder rule G6): the ledger balance plus the
	 * unspent part of the holds of POOL_BUDGET_OPERATIONS only. Every other in-flight hold counts as spent.
	 * MeteringService.reserveWithReplay reads it after the build debit. It can be below 0.
	 */
	async getBuildAdmissionBalance(
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	): Promise<number> {
		return this.readSpendableBalance(
			this.buildSpendableBalanceQuery(owner, "build_admission"),
			client,
		);
	}

	private async readSpendableBalance(
		query: SQL,
		client: CreditsDbClient,
	): Promise<number> {
		const result = await client.execute<{
			spendable: number | string | null;
		}>(query);

		// Postgres answers a bigint sum as a string.
		return Number(result.rows[0]?.spendable ?? 0);
	}

	/**
	 * Activity feed as ONE statement: every usage event (each event, child or
	 * not, owns its own ledger debit; gateway helper refs have no event row)
	 * UNION ALL ledger rows that belong to no usage event (grants, topups,
	 * expire, revoke). Refunded events that left no charge are dropped here.
	 * An in-flight event (reserved, or reconcile_failed straight from reserved)
	 * has no finalized_at. The count and the page come from the same snapshot.
	 */
	async listActivityByOwner(
		owner: CreditOwner,
		pagination: PaginationQuery,
		client: CreditsDbClient = this.db,
	): Promise<{
		items: CreditActivityRow[];
		page: number;
		pageSize: number;
		total: number;
	}> {
		const offset = (pagination.page - 1) * pagination.pageSize;
		const result = await client.execute(sql`
			with usage_rows as (
				select ${aiUsageEvents.id} as id,
					'usage' as source,
					${aiUsageEvents.operation}::text as operation,
					${aiUsageEvents.status}::text as status,
					${aiUsageEvents.reservedCredits} as reserved_credits,
					${aiUsageEvents.finalCredits} as final_credits,
					null::text as ledger_kind,
					null::text as bucket,
					null::text as reason,
					null::int as delta,
					${aiUsageEvents.createdAt} as created_at,
					case when ${this.inflightUsageEventPredicate()} then null
						else coalesce(${aiUsageEvents.reconciledAt}, ${aiUsageEvents.settledAt})
					end as finalized_at
				from ${aiUsageEvents}
				where ${this.usageEventOwnerPredicate(owner)}
					and not (
						${aiUsageEvents.status} = 'refunded'
						and coalesce(${aiUsageEvents.finalCredits}, 0) = 0
					)
			),
			ledger_rows as (
				select ${creditLedger.id} as id,
					'ledger' as source,
					null::text as operation,
					null::text as status,
					null::int as reserved_credits,
					null::int as final_credits,
					${creditLedger.kind}::text as ledger_kind,
					${creditLedger.bucket}::text as bucket,
					${creditLedger.meta} ->> 'reason' as reason,
					${creditLedger.delta} as delta,
					${creditLedger.createdAt} as created_at,
					null::timestamptz as finalized_at
				from ${creditLedger}
				where ${this.ledgerOwnerPredicate(owner)}
					and ${creditLedger.meta} ->> 'usageEventId' is null
			),
			combined as (
				select * from usage_rows
				union all
				select * from ledger_rows
			),
			page as (
				select * from combined
				order by created_at desc, id desc
				limit ${pagination.pageSize} offset ${offset}
			)
			select
				(select count(*)::int from combined) as total,
				coalesce((select json_agg(page) from page), '[]'::json) as items
		`);
		const row = result.rows[0] as
			| { items: unknown; total: unknown }
			| undefined;
		const rawItems = row?.items;
		const items = (
			typeof rawItems === "string" ? JSON.parse(rawItems) : (rawItems ?? [])
		) as RawActivityRow[];

		return {
			items: items.map(toCreditActivityRow),
			page: pagination.page,
			pageSize: pagination.pageSize,
			total: Number(row?.total ?? 0),
		};
	}

	async listByOwner(owner: CreditOwner, pagination: PaginationQuery) {
		const where = this.ledgerOwnerPredicate(owner);
		const offset = (pagination.page - 1) * pagination.pageSize;

		const [totalRow] = await this.db
			.select({ total: sql<number>`count(*)::int` })
			.from(creditLedger)
			.where(where);

		const items = await this.db
			.select()
			.from(creditLedger)
			.where(where)
			.orderBy(desc(creditLedger.createdAt), desc(creditLedger.id))
			.limit(pagination.pageSize)
			.offset(offset);

		return {
			items,
			page: pagination.page,
			pageSize: pagination.pageSize,
			total: totalRow?.total ?? 0,
		};
	}

	async insertLedgerEntry(
		input: InsertCreditLedgerEntry,
		client: CreditsDbClient = this.db,
	): Promise<CreditLedgerRow> {
		const values = {
			bucket: input.bucket,
			delta: input.delta,
			idempotencyKey: input.idempotencyKey ?? null,
			kind: input.kind,
			meta: input.meta,
			organizationId: input.organizationId ?? null,
			userId: input.userId,
		};

		if (!input.idempotencyKey) {
			const [inserted] = await client
				.insert(creditLedger)
				.values(values)
				.returning();

			return this.expectInsertedRow(inserted);
		}

		const [inserted] = await client
			.insert(creditLedger)
			.values(values)
			.onConflictDoNothing({
				target: creditLedger.idempotencyKey,
				where: sql`${creditLedger.idempotencyKey} IS NOT NULL`,
			})
			.returning();

		if (inserted) {
			return inserted;
		}

		const existing = await this.findByIdempotencyKey(
			input.idempotencyKey,
			client,
		);

		return this.expectInsertedRow(existing);
	}

	async findByIdempotencyKeys(
		owner: CreditOwner,
		idempotencyKeys: string[],
		client: CreditsDbClient = this.db,
	): Promise<CreditLedgerRow[]> {
		if (idempotencyKeys.length === 0) {
			return [];
		}

		return client
			.select()
			.from(creditLedger)
			.where(
				and(
					this.ledgerOwnerPredicate(owner),
					inArray(creditLedger.idempotencyKey, idempotencyKeys),
				),
			)
			.orderBy(desc(creditLedger.createdAt), desc(creditLedger.id));
	}

	async findByIdempotencyKey(
		idempotencyKey: string,
		client: CreditsDbClient = this.db,
	): Promise<CreditLedgerRow | null> {
		const [row] = await client
			.select()
			.from(creditLedger)
			.where(eq(creditLedger.idempotencyKey, idempotencyKey))
			.limit(1);

		return row ?? null;
	}

	async findPlanHold(
		consumeIdempotencyKey: string,
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldRow | null> {
		const [row] = await client
			.select()
			.from(creditPlanHolds)
			.where(eq(creditPlanHolds.consumeIdempotencyKey, consumeIdempotencyKey))
			.limit(1);

		return row ?? null;
	}

	async insertPlanHold(
		input: {
			active: boolean;
			consumeIdempotencyKey: string;
			consumeLedgerId: string;
			originalCredits: number;
			owner: CreditOwner;
		},
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldRow> {
		const [inserted] = await client
			.insert(creditPlanHolds)
			.values({
				active: input.active,
				consumeIdempotencyKey: input.consumeIdempotencyKey,
				consumeLedgerId: input.consumeLedgerId,
				originalCredits: input.originalCredits,
				refundableCredits: input.originalCredits,
				...ownerColumns(input.owner),
			})
			.onConflictDoNothing({
				target: creditPlanHolds.consumeIdempotencyKey,
			})
			.returning();

		if (inserted) {
			return inserted;
		}

		const existing = await this.findPlanHold(
			input.consumeIdempotencyKey,
			client,
		);

		if (!existing) {
			throw new Error(
				`Credit plan hold ${input.consumeIdempotencyKey} disappeared after conflict`,
			);
		}

		return existing;
	}

	async findPlanHoldPools(
		poolIds: string[],
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldPoolRow[]> {
		if (poolIds.length === 0) {
			return [];
		}

		return client
			.select()
			.from(creditPlanHoldPools)
			.where(inArray(creditPlanHoldPools.id, poolIds));
	}

	async updatePlanHoldRefundable(
		consumeIdempotencyKey: string,
		owner: CreditOwner,
		expectedCredits: number,
		refundableCredits: number,
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldRow | null> {
		const [updated] = await client
			.update(creditPlanHolds)
			.set({ refundableCredits, updatedAt: new Date() })
			.where(
				and(
					eq(creditPlanHolds.consumeIdempotencyKey, consumeIdempotencyKey),
					this.holdOwnerPredicate(owner),
					eq(creditPlanHolds.refundableCredits, expectedCredits),
				),
			)
			.returning();

		return updated ?? null;
	}

	async updatePlanHoldPoolRemaining(
		poolId: string,
		owner: CreditOwner,
		expectedCredits: number,
		remainingCredits: number,
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldPoolRow | null> {
		const [updated] = await client
			.update(creditPlanHoldPools)
			.set({ remainingCredits, updatedAt: new Date() })
			.where(
				and(
					eq(creditPlanHoldPools.id, poolId),
					this.poolOwnerPredicate(owner),
					eq(creditPlanHoldPools.remainingCredits, expectedCredits),
				),
			)
			.returning();

		return updated ?? null;
	}

	async markPlanHoldInactive(
		consumeIdempotencyKey: string,
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldRow | null> {
		const [updated] = await client
			.update(creditPlanHolds)
			.set({ active: false, updatedAt: new Date() })
			.where(
				and(
					eq(creditPlanHolds.consumeIdempotencyKey, consumeIdempotencyKey),
					this.holdOwnerPredicate(owner),
				),
			)
			.returning();

		return updated ?? null;
	}

	async closePlanHold(
		consumeIdempotencyKey: string,
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	): Promise<CreditPlanHoldRow | null> {
		const [updated] = await client
			.update(creditPlanHolds)
			.set({
				active: false,
				poolId: null,
				refundableCredits: 0,
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(creditPlanHolds.consumeIdempotencyKey, consumeIdempotencyKey),
					this.holdOwnerPredicate(owner),
				),
			)
			.returning();

		return updated ?? null;
	}

	// Personal predicates require organization_id IS NULL so an org row whose
	// userId records the acting member can never leak into a personal balance.
	private ledgerOwnerPredicate(owner: CreditOwner) {
		return owner.type === "user"
			? and(
					eq(creditLedger.userId, owner.userId),
					isNull(creditLedger.organizationId),
				)
			: eq(creditLedger.organizationId, owner.organizationId);
	}

	private holdOwnerPredicate(owner: CreditOwner) {
		return owner.type === "user"
			? and(
					eq(creditPlanHolds.userId, owner.userId),
					isNull(creditPlanHolds.organizationId),
				)
			: eq(creditPlanHolds.organizationId, owner.organizationId);
	}

	// Mirrors ledgerOwnerPredicate: a personal pool requires organization_id
	// IS NULL because org usage events record the acting member in user_id, and
	// those reserves must never inflate the member's personal settled balance.
	// A personal event names its payer in payer_user_id when another user's
	// pool pays (workspaces-sharing.md 4): it counts for that payer, never for
	// the actor in user_id.
	private usageEventOwnerPredicate(owner: CreditOwner) {
		return owner.type === "user"
			? this.personalUsageEventPredicate(owner.userId)
			: eq(aiUsageEvents.organizationId, owner.organizationId);
	}

	// The personal branch of usageEventOwnerPredicate. `payerUserId` is one user id,
	// or the `credit_ledger.user_id` column when a batch query correlates each ledger row.
	private personalUsageEventPredicate(
		payerUserId: string | typeof creditLedger.userId,
	) {
		return and(
			isNull(aiUsageEvents.organizationId),
			or(
				and(
					eq(aiUsageEvents.userId, payerUserId),
					isNull(aiUsageEvents.payerUserId),
				),
				eq(aiUsageEvents.payerUserId, payerUserId),
			),
		);
	}

	// The ledger rows that make net consumption. They are each consume row, and each grant
	// that gives a reserve back (settle, reconcile, failure refund). See netConsumedCentiCredits.
	private netConsumptionRowPredicate() {
		return sql`(
			${creditLedger.kind} = 'consume'
			or (
				${creditLedger.kind} = 'grant'
				and (
					${creditLedger.idempotencyKey} like 'settle-refund:%'
					or ${creditLedger.idempotencyKey} like 'reconcile-refund:%'
					or ${creditLedger.idempotencyKey} like 'refund:%'
				)
			)
		)`;
	}

	// Kept as a builder so specs can assert the compiled SQL.
	private buildSettledNetConsumedQuery(userIds: string[]) {
		return this.db
			.select({
				total: sql<number>`coalesce(-sum(${creditLedger.delta}), 0)::int`,
				userId: creditLedger.userId,
			})
			.from(creditLedger)
			.where(
				and(
					inArray(creditLedger.userId, userIds),
					// Personal pools only: an org row keeps the acting member in user_id.
					isNull(creditLedger.organizationId),
					this.netConsumptionRowPredicate(),
					// A reserve is a consume row before the turn ends. A user with an open hold
					// is left out, so a turn that fails later never counts as credits used.
					sql`not exists (
						select 1 from ${aiUsageEvents}
						where ${this.inflightUsageEventPredicate()}
							and ${this.personalUsageEventPredicate(creditLedger.userId)}
					)`,
				),
			)
			.groupBy(creditLedger.userId);
	}

	// An event whose reserve debit is still the only ledger movement. A
	// reconcile_failed row with no final_credits came straight from reserved
	// and is still awaiting retries, so its hold is still open. Dead-letter
	// (terminalizeReconciliationFailure) sets final_credits atomically with
	// its evidence charge + refund, which drops the row out of this predicate
	// in the same transaction.
	private inflightUsageEventPredicate() {
		return sql`(${aiUsageEvents.status} = 'reserved' or (${aiUsageEvents.status} = 'reconcile_failed' and ${aiUsageEvents.finalCredits} is null))`;
	}

	// Kept as a builder so specs can assert the compiled SQL. The partial index
	// ai_usage_events_reserved_status_idx serves the common status filter.
	private buildSumReservedQuery(
		owner: CreditOwner,
		client: CreditsDbClient = this.db,
	) {
		return client
			.select({
				total: sql<number>`coalesce(sum(${aiUsageEvents.reservedCredits}), 0)::int`,
			})
			.from(aiUsageEvents)
			.where(
				and(
					this.inflightUsageEventPredicate(),
					this.usageEventOwnerPredicate(owner),
				),
			);
	}

	// Kept as a builder so a PGlite spec can run the real statement.
	// "live_budget": a build or a device session never reports live spend, so its hold adds nothing back.
	// Without this filter, a running build or device session lets a second build or a turn spend the same credits.
	// "build_admission": only a hold that stops on the pool budget adds back. Any other hold can still spend its full reserve.
	private buildSpendableBalanceQuery(
		owner: CreditOwner,
		purpose: "live_budget" | "build_admission",
	) {
		const unspentHoldFilter =
			purpose === "live_budget"
				? notInArray(aiUsageEvents.operation, [...SPENT_AT_RESERVE_OPERATIONS])
				: inArray(aiUsageEvents.operation, [...POOL_BUDGET_OPERATIONS]);

		return sql`
			select (
				select coalesce(sum(${creditLedger.delta}), 0)
				from ${creditLedger}
				where ${this.ledgerOwnerPredicate(owner)}
			) + (
				select coalesce(sum(${aiUsageEvents.reservedCredits} - coalesce(${aiUsageEvents.liveSpendCredits}, 0)), 0)
				from ${aiUsageEvents}
				where ${this.inflightUsageEventPredicate()}
					and ${this.usageEventOwnerPredicate(owner)}
					and ${unspentHoldFilter}
			) as spendable
		`;
	}

	private poolOwnerPredicate(owner: CreditOwner) {
		return owner.type === "user"
			? and(
					eq(creditPlanHoldPools.userId, owner.userId),
					isNull(creditPlanHoldPools.organizationId),
				)
			: eq(creditPlanHoldPools.organizationId, owner.organizationId);
	}

	private async sumBalances(
		owner: CreditOwner,
		client: CreditsDbClient,
	): Promise<CreditBalance> {
		const rows = await client
			.select({
				bucket: creditLedger.bucket,
				total: sql<number>`coalesce(sum(${creditLedger.delta}), 0)::int`,
			})
			.from(creditLedger)
			.where(this.ledgerOwnerPredicate(owner))
			.groupBy(creditLedger.bucket);

		const balance: CreditBalance = {
			balance: 0,
			plan: 0,
			promo: 0,
			topup: 0,
		};

		for (const row of rows) {
			balance[row.bucket] = Number(row.total);
		}

		balance.balance = CREDIT_SPEND_ORDER.reduce(
			(sum, bucket) => sum + balance[bucket],
			0,
		);

		return balance;
	}

	private async acquireLock(
		lockValue: string,
		transaction: CreditsTransaction,
	): Promise<void> {
		await transaction.execute(
			sql`select pg_advisory_xact_lock(hashtext(${lockValue}))`,
		);
	}

	private expectInsertedRow(row: CreditLedgerRow | undefined | null) {
		if (!row) {
			throw new Error("Credit ledger write did not return a row");
		}

		return row;
	}
}
