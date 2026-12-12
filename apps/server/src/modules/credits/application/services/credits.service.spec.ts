import type { CreditBucket } from "@wandit/contracts";
import { describe, expect, it } from "vitest";

import {
	type CreditOwner,
	orgOwner,
	ownerColumns,
	userOwner,
} from "../../domain/credit-owner";
import { InsufficientCreditsError } from "../../domain/errors/insufficient-credits.error";
import type {
	CreditLedgerRow,
	CreditPlanHoldPoolRow,
	CreditPlanHoldRow,
	CreditsRepository,
	CreditsTransaction,
	InsertCreditLedgerEntry,
} from "../../infrastructure/persistence/credits.repository";
import { CreditsService } from "./credits.service";

type SeedLedgerEntry = Pick<
	InsertCreditLedgerEntry,
	"bucket" | "delta" | "kind" | "userId"
> &
	Partial<
		Pick<InsertCreditLedgerEntry, "idempotencyKey" | "meta" | "organizationId">
	>;

type SeedUsageEvent = {
	organizationId?: string | null;
	/** Bucket the fake attributes the whole reserve hold to (default plan). */
	holdBucket?: CreditBucket;
	reservedCredits: number;
	status?: "reserved" | "settled" | "reconciled";
	userId: string;
};

class InMemoryCreditsRepository {
	readonly planHoldPools = new Map<string, CreditPlanHoldPoolRow>();
	readonly planHolds = new Map<string, CreditPlanHoldRow>();
	readonly rows: CreditLedgerRow[] = [];
	readonly usageEvents: Required<SeedUsageEvent>[] = [];
	readonly transactionInputs: Array<CreditsTransaction | undefined> = [];
	readonly writeClients: unknown[] = [];
	/** What the snapshot SQL answers for `starter_pass_required`, for every pool. */
	starterPassRequired = false;
	private lock: Promise<void> = Promise.resolve();
	private nextId = 1;
	private readonly tx = {} as CreditsTransaction;

	async withOwnerLock<T>(
		_owner: CreditOwner,
		fn: (tx: CreditsTransaction) => Promise<T>,
		transaction?: CreditsTransaction,
	): Promise<T> {
		this.transactionInputs.push(transaction);

		if (transaction) {
			return fn(transaction);
		}

		return this.runLocked(fn);
	}

	async withLockValue<T>(
		_lockValue: string,
		fn: (tx: CreditsTransaction) => Promise<T>,
		transaction?: CreditsTransaction,
	): Promise<T> {
		if (transaction) {
			return fn(transaction);
		}

		return this.runLocked(fn);
	}

	async getBalance(owner: CreditOwner, _client?: unknown) {
		const balance = {
			balance: 0,
			plan: 0,
			promo: 0,
			topup: 0,
		};

		for (const row of this.rows) {
			if (!this.ownerMatches(row, owner)) {
				continue;
			}

			balance[row.bucket] += row.delta;
		}

		balance.balance = balance.plan + balance.promo + balance.topup;

		return balance;
	}

	async sumReservedCentiCredits(
		owner: CreditOwner,
		_client?: unknown,
	): Promise<number> {
		return this.usageEvents
			.filter(
				(event) =>
					event.status === "reserved" && this.ownerMatches(event, owner),
			)
			.reduce((total, event) => total + event.reservedCredits, 0);
	}

	async getSettledBalanceSnapshot(owner: CreditOwner, _client?: unknown) {
		const balance = await this.getBalance(owner);
		const holds = { plan: 0, promo: 0, topup: 0 };

		for (const event of this.usageEvents) {
			if (event.status === "reserved" && this.ownerMatches(event, owner)) {
				holds[event.holdBucket] += event.reservedCredits;
			}
		}

		return {
			...balance,
			settledBalance: balance.balance + holds.plan + holds.promo + holds.topup,
			settledPlan: balance.plan + holds.plan,
			settledPromo: balance.promo + holds.promo,
			settledTopup: balance.topup + holds.topup,
			starterPassRequired: this.starterPassRequired,
		};
	}

	async insertLedgerEntry(
		input: InsertCreditLedgerEntry,
		client?: unknown,
	): Promise<CreditLedgerRow> {
		this.writeClients.push(client);

		if (input.idempotencyKey) {
			const existing = this.rows.find(
				(row) => row.idempotencyKey === input.idempotencyKey,
			);

			if (existing) {
				return existing;
			}
		}

		const row = this.makeRow(input);
		this.rows.push(row);

		return row;
	}

	async findByIdempotencyKeys(
		owner: CreditOwner,
		idempotencyKeys: string[],
		_client?: unknown,
	): Promise<CreditLedgerRow[]> {
		return this.rows.filter(
			(row) =>
				this.ownerMatches(row, owner) &&
				row.idempotencyKey !== null &&
				idempotencyKeys.includes(row.idempotencyKey),
		);
	}

	async findByIdempotencyKey(
		idempotencyKey: string,
		_client?: unknown,
	): Promise<CreditLedgerRow | null> {
		return (
			this.rows.find((row) => row.idempotencyKey === idempotencyKey) ?? null
		);
	}

	async findPlanHold(
		consumeIdempotencyKey: string,
		_client?: unknown,
	): Promise<CreditPlanHoldRow | null> {
		return this.planHolds.get(consumeIdempotencyKey) ?? null;
	}

	async insertPlanHold(input: {
		active: boolean;
		consumeIdempotencyKey: string;
		consumeLedgerId: string;
		originalCredits: number;
		owner: CreditOwner;
	}): Promise<CreditPlanHoldRow> {
		const existing = this.planHolds.get(input.consumeIdempotencyKey);

		if (existing) {
			return existing;
		}

		const now = new Date(this.nextId * 1000);
		const row = {
			active: input.active,
			consumeIdempotencyKey: input.consumeIdempotencyKey,
			consumeLedgerId: input.consumeLedgerId,
			createdAt: now,
			originalCredits: input.originalCredits,
			poolId: null,
			refundableCredits: input.originalCredits,
			updatedAt: now,
			...ownerColumns(input.owner),
		} satisfies CreditPlanHoldRow;

		this.planHolds.set(input.consumeIdempotencyKey, row);
		return row;
	}

	async findPlanHoldPools(
		poolIds: string[],
		_client?: unknown,
	): Promise<CreditPlanHoldPoolRow[]> {
		return poolIds.flatMap((poolId) => {
			const pool = this.planHoldPools.get(poolId);
			return pool ? [pool] : [];
		});
	}

	async updatePlanHoldRefundable(
		consumeIdempotencyKey: string,
		owner: CreditOwner,
		expectedCredits: number,
		refundableCredits: number,
	): Promise<CreditPlanHoldRow | null> {
		const hold = this.planHolds.get(consumeIdempotencyKey);

		if (
			!hold ||
			!this.ownerMatches(hold, owner) ||
			hold.refundableCredits !== expectedCredits
		) {
			return null;
		}

		const updated = { ...hold, refundableCredits, updatedAt: new Date() };
		this.planHolds.set(consumeIdempotencyKey, updated);
		return updated;
	}

	async updatePlanHoldPoolRemaining(
		poolId: string,
		owner: CreditOwner,
		expectedCredits: number,
		remainingCredits: number,
	): Promise<CreditPlanHoldPoolRow | null> {
		const pool = this.planHoldPools.get(poolId);

		if (
			!pool ||
			!this.ownerMatches(pool, owner) ||
			pool.remainingCredits !== expectedCredits
		) {
			return null;
		}

		const updated = { ...pool, remainingCredits, updatedAt: new Date() };
		this.planHoldPools.set(poolId, updated);
		return updated;
	}

	async markPlanHoldInactive(
		consumeIdempotencyKey: string,
		owner: CreditOwner,
	): Promise<CreditPlanHoldRow | null> {
		const hold = this.planHolds.get(consumeIdempotencyKey);

		if (!hold || !this.ownerMatches(hold, owner)) {
			return null;
		}

		const updated = { ...hold, active: false, updatedAt: new Date() };
		this.planHolds.set(consumeIdempotencyKey, updated);
		return updated;
	}

	async closePlanHold(
		consumeIdempotencyKey: string,
		owner: CreditOwner,
	): Promise<CreditPlanHoldRow | null> {
		const hold = this.planHolds.get(consumeIdempotencyKey);

		if (!hold || !this.ownerMatches(hold, owner)) {
			return null;
		}

		const updated = {
			...hold,
			active: false,
			poolId: null,
			refundableCredits: 0,
			updatedAt: new Date(),
		};
		this.planHolds.set(consumeIdempotencyKey, updated);
		return updated;
	}

	seed(input: SeedLedgerEntry) {
		const row = this.makeRow({
			...input,
			meta: input.meta ?? { reason: "seed" },
		});
		this.rows.push(row);

		return row;
	}

	seedUsageEvent(input: SeedUsageEvent) {
		this.usageEvents.push({
			holdBucket: input.holdBucket ?? "plan",
			organizationId: input.organizationId ?? null,
			reservedCredits: input.reservedCredits,
			status: input.status ?? "reserved",
			userId: input.userId,
		});
	}

	private async runLocked<T>(
		fn: (tx: CreditsTransaction) => Promise<T>,
	): Promise<T> {
		const previousLock = this.lock;
		let releaseLock!: () => void;

		this.lock = new Promise((resolve) => {
			releaseLock = resolve;
		});

		await previousLock;

		try {
			return await fn(this.tx);
		} finally {
			releaseLock();
		}
	}

	private ownerMatches(
		row: { organizationId: string | null; userId: string | null },
		owner: CreditOwner,
	): boolean {
		return owner.type === "user"
			? row.userId === owner.userId && row.organizationId === null
			: row.organizationId === owner.organizationId;
	}

	private makeRow(input: InsertCreditLedgerEntry): CreditLedgerRow {
		const row = {
			bucket: input.bucket,
			createdAt: new Date(this.nextId * 1000),
			delta: input.delta,
			id: `ledger_${this.nextId}`,
			idempotencyKey: input.idempotencyKey ?? null,
			kind: input.kind,
			meta: input.meta,
			organizationId: input.organizationId ?? null,
			userId: input.userId,
		} satisfies CreditLedgerRow;

		this.nextId += 1;

		return row;
	}
}

function setup() {
	const repository = new InMemoryCreditsRepository();
	const service = new CreditsService(
		repository as unknown as CreditsRepository,
	);

	return { repository, service };
}

describe("CreditsService", () => {
	it("consumes plan, promo, then top-up credits across bucket boundaries", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 2,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "promo",
			delta: 3,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: 10,
			kind: "topup",
			userId: "user_1",
		});

		const rows = await service.consume(userOwner("user_1"), 7, {
			idempotencyKey: "consume:job_1",
		});

		expect(rows).toMatchObject([
			{
				bucket: "plan",
				delta: -2,
				idempotencyKey: "consume:job_1:plan",
				kind: "consume",
			},
			{
				bucket: "promo",
				delta: -3,
				idempotencyKey: "consume:job_1:promo",
				kind: "consume",
			},
			{
				bucket: "topup",
				delta: -2,
				idempotencyKey: "consume:job_1:topup",
				kind: "consume",
			},
		]);
		expect(await service.getBalance(userOwner("user_1"))).toEqual({
			balance: 8,
			plan: 0,
			promo: 0,
			topup: 8,
		});
	});

	it("allows metering settlement debt only when explicitly requested", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 1,
			kind: "grant",
			userId: "user_1",
		});

		const rows = await service.consume(userOwner("user_1"), 3, {
			allowOverdraft: true,
			idempotencyKey: "settle:event_1",
			meta: { action: "chat" },
		});

		expect(rows).toMatchObject([
			{
				bucket: "plan",
				delta: -1,
				idempotencyKey: "settle:event_1:plan",
			},
			{
				bucket: "topup",
				delta: -2,
				idempotencyKey: "settle:event_1:topup",
			},
		]);
		expect(await service.getBalance(userOwner("user_1"))).toMatchObject({
			balance: -2,
			plan: 0,
			topup: -2,
		});
		await expect(
			service.consume(userOwner("user_1"), 3, {
				idempotencyKey: "settle:event_1",
				meta: { action: "chat" },
			}),
		).rejects.toThrow("Credit consume idempotency replay conflict");
	});

	it("rejects when total balance is below the amount, including top-up debt", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 15,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: -10,
			kind: "revoke",
			userId: "user_1",
		});

		await expect(
			service.consume(userOwner("user_1"), 8),
		).rejects.toBeInstanceOf(InsufficientCreditsError);
		expect(repository.rows).toHaveLength(2);

		const rows = await service.consume(userOwner("user_1"), 5);

		expect(rows).toMatchObject([
			{
				bucket: "plan",
				delta: -5,
				kind: "consume",
			},
		]);
		expect(await service.getBalance(userOwner("user_1"))).toEqual({
			balance: 0,
			plan: 10,
			promo: 0,
			topup: -10,
		});
	});

	it("serializes concurrent reservations so credits cannot be overspent", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 25,
			kind: "grant",
			userId: "user_1",
		});

		const results = await Promise.allSettled([
			service.consume(userOwner("user_1"), 25, {
				idempotencyKey: "generation:attempt_1",
			}),
			service.consume(userOwner("user_1"), 25, {
				idempotencyKey: "generation:attempt_2",
			}),
		]);
		const fulfilled = results.filter((result) => result.status === "fulfilled");
		const rejected = results.filter((result) => result.status === "rejected");

		expect(fulfilled).toHaveLength(1);
		expect(rejected).toMatchObject([
			{ reason: expect.any(InsufficientCreditsError) },
		]);
		expect(
			repository.rows.filter((row) => row.kind === "consume"),
		).toHaveLength(1);
		expect(await service.getBalance(userOwner("user_1"))).toEqual({
			balance: 0,
			plan: 0,
			promo: 0,
			topup: 0,
		});
	});

	it("returns the original consume result for an identical replay", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 5,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: 10,
			kind: "topup",
			userId: "user_1",
		});

		const firstRows = await service.consume(userOwner("user_1"), 8, {
			idempotencyKey: "consume:job_1",
			meta: { action: "chatMessage" },
		});
		const rowCount = repository.rows.length;
		const secondRows = await service.consume(userOwner("user_1"), 8, {
			idempotencyKey: "consume:job_1",
			meta: { action: "chatMessage" },
		});

		expect(firstRows).toHaveLength(2);
		for (const row of firstRows) {
			expect(row.meta).toMatchObject({
				idempotencyFingerprint: {
					action: "chatMessage",
					amount: 8,
					bucketSplit: { plan: 5, promo: 0, topup: 3 },
					userId: "user_1",
				},
			});
		}
		expect(secondRows).toEqual(firstRows);
		expect(repository.rows).toHaveLength(rowCount);
	});

	it("rejects a consume replay whose amount fingerprint does not match", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 5,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: 10,
			kind: "topup",
			userId: "user_1",
		});

		await service.consume(userOwner("user_1"), 8, {
			idempotencyKey: "consume:job_1",
			meta: { action: "chatMessage" },
		});
		const rowCount = repository.rows.length;

		await expect(
			service.consume(userOwner("user_1"), 9, {
				idempotencyKey: "consume:job_1",
				meta: { action: "chatMessage" },
			}),
		).rejects.toThrow("Credit consume idempotency replay conflict");
		expect(repository.rows).toHaveLength(rowCount);
	});

	it("rejects a consume replay whose action fingerprint does not match", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 10,
			kind: "grant",
			userId: "user_1",
		});
		await service.consume(userOwner("user_1"), 5, {
			idempotencyKey: "consume:job_1",
			meta: { action: "imageGeneration" },
		});

		await expect(
			service.consume(userOwner("user_1"), 5, {
				idempotencyKey: "consume:job_1",
				meta: { action: "marketingAssetGeneration" },
			}),
		).rejects.toThrow("Credit consume idempotency replay conflict");
	});

	it("rejects a consume key already owned by another user", async () => {
		const { repository, service } = setup();

		for (const userId of ["user_1", "user_2"]) {
			repository.seed({
				bucket: "plan",
				delta: 10,
				kind: "grant",
				userId,
			});
		}
		await service.consume(userOwner("user_1"), 5, {
			idempotencyKey: "consume:job_1",
			meta: { action: "imageGeneration" },
		});

		await expect(
			service.consume(userOwner("user_2"), 5, {
				idempotencyKey: "consume:job_1",
				meta: { action: "imageGeneration" },
			}),
		).rejects.toThrow("Credit consume idempotency replay conflict");
	});

	it("rejects a consume replay with an incomplete bucket split", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: -5,
			idempotencyKey: "consume:job_1:plan",
			kind: "consume",
			meta: {
				action: "chatMessage",
				idempotencyFingerprint: {
					action: "chatMessage",
					amount: 8,
					bucketSplit: { plan: 5, promo: 0, topup: 3 },
					userId: "user_1",
				},
			},
			userId: "user_1",
		});

		await expect(
			service.consume(userOwner("user_1"), 8, {
				idempotencyKey: "consume:job_1",
				meta: { action: "chatMessage" },
			}),
		).rejects.toThrow("Credit consume idempotency replay conflict");
	});

	it("refunds the original plan/promo/top-up split exactly once", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 2,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "promo",
			delta: 3,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: 10,
			kind: "topup",
			userId: "user_1",
		});
		await service.consume(userOwner("user_1"), 8, {
			idempotencyKey: "generation:attempt_1",
		});

		const firstRefund = await service.refundConsume(
			userOwner("user_1"),
			"generation:attempt_1",
			{ attemptId: "attempt_1" },
		);
		const rowCount = repository.rows.length;
		const replayedRefund = await service.refundConsume(
			userOwner("user_1"),
			"generation:attempt_1",
			{ attemptId: "attempt_1" },
		);

		expect(firstRefund).toMatchObject([
			{
				bucket: "plan",
				delta: 2,
				idempotencyKey: "refund:generation:attempt_1:plan",
				kind: "grant",
				meta: {
					attemptId: "attempt_1",
					consumeLedgerId: "ledger_4",
					reason: "generation_refund",
				},
			},
			{
				bucket: "promo",
				delta: 3,
				idempotencyKey: "refund:generation:attempt_1:promo",
				kind: "grant",
				meta: {
					attemptId: "attempt_1",
					consumeLedgerId: "ledger_5",
					reason: "generation_refund",
				},
			},
			{
				bucket: "topup",
				delta: 3,
				idempotencyKey: "refund:generation:attempt_1:topup",
				kind: "grant",
				meta: {
					attemptId: "attempt_1",
					consumeLedgerId: "ledger_6",
					reason: "generation_refund",
				},
			},
		]);
		expect(replayedRefund).toEqual(firstRefund);
		expect(repository.rows).toHaveLength(rowCount);
		expect(await service.getBalance(userOwner("user_1"))).toEqual({
			balance: 15,
			plan: 2,
			promo: 3,
			topup: 10,
		});
	});

	it("partially refunds a reservation in reverse spend order with stable keys", async () => {
		const { repository, service } = setup();

		for (const [bucket, delta, kind] of [
			["plan", 2, "grant"],
			["promo", 3, "grant"],
			["topup", 10, "topup"],
		] as const) {
			repository.seed({ bucket, delta, kind, userId: "user_1" });
		}
		await service.consume(userOwner("user_1"), 8, {
			idempotencyKey: "reserve:event_1",
		});

		const first = await service.refundConsumeAmount(
			userOwner("user_1"),
			"reserve:event_1",
			{
				amount: 4,
				idempotencyKey: "settle-refund:event_1",
			},
		);
		const rowCount = repository.rows.length;
		const replay = await service.refundConsumeAmount(
			userOwner("user_1"),
			"reserve:event_1",
			{
				amount: 4,
				idempotencyKey: "settle-refund:event_1",
			},
		);

		expect(first).toMatchObject([
			{
				bucket: "promo",
				delta: 1,
				idempotencyKey: "settle-refund:event_1:promo",
			},
			{
				bucket: "topup",
				delta: 3,
				idempotencyKey: "settle-refund:event_1:topup",
			},
		]);
		expect(replay).toEqual(first);
		expect(repository.rows).toHaveLength(rowCount);
		expect(await service.getBalance(userOwner("user_1"))).toEqual({
			balance: 11,
			plan: 0,
			promo: 1,
			topup: 10,
		});
	});

	it("revokes from top-up by default and replays the idempotency key without a new row", async () => {
		const { repository, service } = setup();

		const first = await service.revoke(userOwner("user_1"), 25, {
			idempotencyKey: "refund:ch_1:250",
			meta: {
				chargeId: "ch_1",
				reason: "charge_refunded",
			},
		});
		const rowCount = repository.rows.length;
		const replay = await service.revoke(userOwner("user_1"), 25, {
			idempotencyKey: "refund:ch_1:250",
			meta: {
				chargeId: "ch_1",
				reason: "charge_refunded",
			},
		});

		expect(first).toMatchObject({
			bucket: "topup",
			delta: -25,
			idempotencyKey: "refund:ch_1:250",
			kind: "revoke",
			meta: {
				chargeId: "ch_1",
				reason: "charge_refunded",
			},
		});
		expect(replay).toEqual(first);
		expect(repository.rows).toHaveLength(rowCount);
	});

	it("revokes from an explicitly selected original bucket", async () => {
		const { repository, service } = setup();

		const row = await service.revoke(userOwner("user_1"), 40, {
			bucket: "plan",
			idempotencyKey: "refund:ch_plan:400",
			meta: {
				chargeId: "ch_plan",
				reason: "charge_refunded",
			},
		});

		expect(row).toMatchObject({
			bucket: "plan",
			delta: -40,
			idempotencyKey: "refund:ch_plan:400",
			kind: "revoke",
		});
		expect(repository.rows).toHaveLength(1);
	});

	it("reuses an existing transaction for a charge-locked revocation", async () => {
		const { repository, service } = setup();
		const transaction = {
			kind: "existing-charge-lock-transaction",
		} as unknown as CreditsTransaction;

		await service.revoke(
			userOwner("user_1"),
			40,
			{
				bucket: "plan",
				idempotencyKey: "dispute:dp_1",
				meta: { chargeId: "ch_1" },
			},
			transaction,
		);

		expect(repository.transactionInputs).toEqual([transaction]);
		expect(repository.writeClients).toEqual([transaction]);
	});

	it("reuses an external transaction for grants", async () => {
		const { repository, service } = setup();
		const transaction = {
			kind: "existing-beta-enroll-transaction",
		} as unknown as CreditsTransaction;

		await service.grant(
			userOwner("user_1"),
			20,
			{
				bucket: "promo",
				idempotencyKey:
					"beta-enroll:user_1:11111111-1111-4111-8111-111111111111",
			},
			transaction,
		);

		expect(repository.transactionInputs).toEqual([transaction]);
		expect(repository.writeClients).toEqual([transaction]);
	});

	it("rejects a grant replay whose amount fingerprint does not match", async () => {
		const { service } = setup();
		const idempotencyKey =
			"beta-enroll:user_1:11111111-1111-4111-8111-111111111111";

		await service.grant(userOwner("user_1"), 20, {
			bucket: "promo",
			idempotencyKey,
		});

		await expect(
			service.grant(userOwner("user_1"), 21, {
				bucket: "promo",
				idempotencyKey,
			}),
		).rejects.toThrow("Credit grant idempotency replay conflict");
	});

	it("rejects a grant replay owned by another user", async () => {
		const { service } = setup();
		const idempotencyKey =
			"admin-grant:user_1:11111111-1111-4111-8111-111111111111";

		await service.grant(userOwner("user_1"), 20, {
			bucket: "promo",
			idempotencyKey,
		});

		await expect(
			service.grant(userOwner("user_2"), 20, {
				bucket: "promo",
				idempotencyKey,
			}),
		).rejects.toThrow("Credit grant idempotency replay conflict");
	});

	it("rejects a grant replay without the owner and amount fingerprint", async () => {
		const { repository, service } = setup();
		const idempotencyKey = "signup:user_legacy";
		repository.seed({
			bucket: "promo",
			delta: 20,
			idempotencyKey,
			kind: "grant",
			meta: { reason: "legacy_signup_grant" },
			userId: "user_legacy",
		});

		await expect(
			service.grant(userOwner("user_legacy"), 20, {
				bucket: "promo",
				idempotencyKey,
			}),
		).rejects.toThrow("Credit grant idempotency replay conflict");
	});

	it("grants signup credits with the expected amount and idempotency key", async () => {
		const { service } = setup();

		const row = await service.grantSignupCredits("user_1");

		expect(row).toMatchObject({
			bucket: "promo",
			// 20 display credits = 2000 centi-credits in the ledger.
			delta: 2000,
			idempotencyKey: "signup:user_1",
			kind: "grant",
			meta: { reason: "signup_grant" },
		});
	});

	it("rejects zero, negative, and non-integer amounts", async () => {
		const { service } = setup();

		for (const amount of [0, -1, 1.5]) {
			await expect(
				service.consume(userOwner("user_1"), amount),
			).rejects.toThrow("Credit amount must be a positive integer");
		}
	});
});

describe("CreditsService.consume admission requirePositiveBalance", () => {
	it("admits a reserve far above a 1 cc balance into overdraft", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "plan",
			delta: 1,
			kind: "grant",
			userId: "user_1",
		});

		const rows = await service.consume(userOwner("user_1"), 5000, {
			admission: "requirePositiveBalance",
			idempotencyKey: "reserve:event_1",
			meta: { action: "chat" },
		});

		expect(rows).toMatchObject([
			{ bucket: "plan", delta: -1 },
			{ bucket: "topup", delta: -4999 },
		]);
		expect(await service.getBalance(userOwner("user_1"))).toMatchObject({
			balance: -4999,
		});
	});

	it("rejects a zero balance and a negative balance", async () => {
		const { repository, service } = setup();

		await expect(
			service.consume(userOwner("user_1"), 5000, {
				admission: "requirePositiveBalance",
			}),
		).rejects.toBeInstanceOf(InsufficientCreditsError);

		repository.seed({
			bucket: "topup",
			delta: -50,
			kind: "consume",
			userId: "user_1",
		});

		await expect(
			service.consume(userOwner("user_1"), 1, {
				admission: "requirePositiveBalance",
			}),
		).rejects.toBeInstanceOf(InsufficientCreditsError);
		expect(repository.rows).toHaveLength(1);
	});

	it.each([
		{ outcome: "admits", parentHoldCredits: 0, requireUnheldBalance: false },
		// The running hold is another page build.
		{ outcome: "rejects", parentHoldCredits: 0, requireUnheldBalance: true },
		// The running hold is the chat turn of the child page build.
		{ outcome: "admits", parentHoldCredits: 1000, requireUnheldBalance: true },
	])("$outcome on the settled balance while a reserve hold dips the raw balance negative (requireUnheldBalance $requireUnheldBalance, parent hold $parentHoldCredits cc)", async ({
		outcome,
		parentHoldCredits,
		requireUnheldBalance,
	}) => {
		const { repository, service } = setup();
		// 7 credits granted, then a 10-credit hold: raw -300, settled 700.
		repository.seed({
			bucket: "plan",
			delta: 700,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "plan",
			delta: -700,
			kind: "consume",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: -300,
			kind: "consume",
			userId: "user_1",
		});
		repository.seedUsageEvent({ reservedCredits: 1000, userId: "user_1" });

		const consume = service.consume(userOwner("user_1"), 10, {
			admission: "requirePositiveBalance",
			idempotencyKey: "reserve:event_settled",
			meta: { action: "chat" },
			parentHoldCredits,
			requireUnheldBalance,
		});

		if (outcome === "admits") {
			await expect(consume).resolves.toMatchObject([{ delta: -10 }]);
		} else {
			// A second page build does not start while the running hold uses the whole balance.
			await expect(consume).rejects.toBeInstanceOf(InsufficientCreditsError);
			expect(repository.rows).toHaveLength(3);
		}
	});

	it("rejects below the raw stacking floor even with a positive settled balance", async () => {
		const { repository, service } = setup();
		// Settled stays positive (holds add back), but raw is past -2000 cc.
		repository.seed({
			bucket: "plan",
			delta: 100,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: -2500,
			kind: "consume",
			userId: "user_1",
		});
		repository.seedUsageEvent({ reservedCredits: 2500, userId: "user_1" });

		await expect(
			service.consume(userOwner("user_1"), 10, {
				admission: "requirePositiveBalance",
			}),
		).rejects.toBeInstanceOf(InsufficientCreditsError);
	});

	it("reports the settled balance and the held slice on the 402", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "topup",
			delta: -1159,
			kind: "consume",
			userId: "user_1",
		});
		repository.seedUsageEvent({ reservedCredits: 1000, userId: "user_1" });

		const error = await service
			.consume(userOwner("user_1"), 10, {
				admission: "requirePositiveBalance",
			})
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(InsufficientCreditsError);
		const insufficient = error as InsufficientCreditsError;
		// raw -11.59, hold 10 -> settled -1.59: the user-facing number matches
		// the header pill, never the hold-dipped raw value.
		expect(insufficient.availableCredits).toBeCloseTo(-1.59);
		expect(insufficient.rawAvailableCredits).toBeCloseTo(-11.59);
		expect(insufficient.heldCredits).toBeCloseTo(10);
	});

	it("refuses a new reserve with the Starter pass reason and still admits its replay", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "promo",
			delta: 2000,
			kind: "grant",
			userId: "user_1",
		});
		const reserve = {
			admission: "requirePositiveBalance",
			idempotencyKey: "reserve:event_pass",
			meta: { action: "chat" },
		} as const;
		const rows = await service.consume(userOwner("user_1"), 100, reserve);

		// The switch goes on while the run is in flight: the replay keeps its debit.
		repository.starterPassRequired = true;
		await expect(
			service.consume(userOwner("user_1"), 100, reserve),
		).resolves.toEqual(rows);

		const error = await service
			.consume(userOwner("user_1"), 100, {
				...reserve,
				idempotencyKey: "reserve:event_new",
			})
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(InsufficientCreditsError);
		// SAFETY: the line above proves the class.
		const refused = error as InsufficientCreditsError;
		expect(refused.getResponse()).toMatchObject({
			code: "INSUFFICIENT_CREDITS",
			details: { availableCredits: 19, reason: "starter_pass_required" },
		});
		expect(refused.message).toMatch(/^Insufficient credits: required 1, /);
		expect(repository.rows).toHaveLength(2);
	});

	it("records the admission mode in the fingerprint and validates replays", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "plan",
			delta: 10,
			kind: "grant",
			userId: "user_1",
		});

		const rows = await service.consume(userOwner("user_1"), 4, {
			admission: "requirePositiveBalance",
			idempotencyKey: "reserve:event_2",
			meta: { action: "chat" },
		});

		expect(rows[0]?.meta).toMatchObject({
			idempotencyFingerprint: { admission: "requirePositiveBalance" },
		});
		await expect(
			service.consume(userOwner("user_1"), 4, {
				admission: "requirePositiveBalance",
				idempotencyKey: "reserve:event_2",
				meta: { action: "chat" },
			}),
		).resolves.toEqual(rows);
		await expect(
			service.consume(userOwner("user_1"), 4, {
				idempotencyKey: "reserve:event_2",
				meta: { action: "chat" },
			}),
		).rejects.toThrow("Credit consume idempotency replay conflict");
	});
});

describe("CreditsService topup/revoke replay fingerprints", () => {
	it("returns the original row for an identical topup replay", async () => {
		const { repository, service } = setup();

		const first = await service.topup(userOwner("user_1"), 500, {
			idempotencyKey: "topup:pi_1",
		});
		const replay = await service.topup(userOwner("user_1"), 500, {
			idempotencyKey: "topup:pi_1",
		});

		expect(first.meta).toMatchObject({
			idempotencyFingerprint: { amount: 500, userId: "user_1" },
		});
		expect(replay).toEqual(first);
		expect(repository.rows).toHaveLength(1);
	});

	it("rejects a topup replay with a different amount or owner", async () => {
		const { service } = setup();

		await service.topup(userOwner("user_1"), 500, {
			idempotencyKey: "topup:pi_2",
		});

		await expect(
			service.topup(userOwner("user_1"), 600, {
				idempotencyKey: "topup:pi_2",
			}),
		).rejects.toThrow("Credit topup idempotency replay conflict");
		await expect(
			service.topup(userOwner("user_2"), 500, {
				idempotencyKey: "topup:pi_2",
			}),
		).rejects.toThrow("Credit topup idempotency replay conflict");
		await expect(
			service.topup(orgOwner("org_1"), 500, {
				idempotencyKey: "topup:pi_2",
			}),
		).rejects.toThrow("Credit topup idempotency replay conflict");
	});

	it("validates a legacy topup row without a fingerprint by its columns", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "topup",
			delta: 500,
			idempotencyKey: "topup:legacy",
			kind: "topup",
			meta: { reason: "topup" },
			userId: "user_1",
		});

		await expect(
			service.topup(userOwner("user_1"), 500, {
				idempotencyKey: "topup:legacy",
			}),
		).resolves.toMatchObject({ delta: 500, idempotencyKey: "topup:legacy" });
		await expect(
			service.topup(userOwner("user_1"), 501, {
				idempotencyKey: "topup:legacy",
			}),
		).rejects.toThrow("Credit topup idempotency replay conflict");
	});

	it("rejects a revoke replay with a different amount, owner, or bucket", async () => {
		const { service } = setup();

		await service.revoke(userOwner("user_1"), 25, {
			bucket: "plan",
			idempotencyKey: "refund:ch_2",
		});

		await expect(
			service.revoke(userOwner("user_1"), 26, {
				bucket: "plan",
				idempotencyKey: "refund:ch_2",
			}),
		).rejects.toThrow("Credit revoke idempotency replay conflict");
		await expect(
			service.revoke(userOwner("user_2"), 25, {
				bucket: "plan",
				idempotencyKey: "refund:ch_2",
			}),
		).rejects.toThrow("Credit revoke idempotency replay conflict");
		await expect(
			service.revoke(userOwner("user_1"), 25, {
				idempotencyKey: "refund:ch_2",
			}),
		).rejects.toThrow("Credit revoke idempotency replay conflict");
	});

	it("validates a legacy revoke row without a fingerprint by its columns", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "topup",
			delta: -25,
			idempotencyKey: "refund:legacy",
			kind: "revoke",
			meta: { reason: "revoke" },
			userId: "user_1",
		});

		await expect(
			service.revoke(userOwner("user_1"), 25, {
				idempotencyKey: "refund:legacy",
			}),
		).resolves.toMatchObject({ delta: -25 });
		await expect(
			service.revoke(userOwner("user_1"), 25, {
				bucket: "plan",
				idempotencyKey: "refund:legacy",
			}),
		).rejects.toThrow("Credit revoke idempotency replay conflict");
	});
});

describe("CreditsService.getSettledBalance", () => {
	it("adds only still-reserved holds back onto the ledger balance", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "plan",
			delta: 500,
			kind: "grant",
			userId: "user_1",
		});
		// The reserve's ledger dip: while the event stays reserved, the dip
		// equals reserved_credits exactly.
		repository.seed({
			bucket: "plan",
			delta: -120,
			kind: "consume",
			userId: "user_1",
		});
		repository.seedUsageEvent({ reservedCredits: 120, userId: "user_1" });
		// Settled events already reconciled their dip: no add-back.
		repository.seedUsageEvent({
			reservedCredits: 999,
			status: "settled",
			userId: "user_1",
		});

		expect(await service.getSettledBalance(userOwner("user_1"))).toEqual({
			balance: 380,
			plan: 380,
			promo: 0,
			settledBalance: 500,
			settledPlan: 500,
			settledPromo: 0,
			settledTopup: 0,
			starterPassRequired: false,
			topup: 0,
		});
	});

	it("keeps an org member's reserves out of their personal settled balance", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "promo",
			delta: 300,
			kind: "grant",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: 1000,
			kind: "topup",
			organizationId: "org_1",
			userId: null,
		});
		// Org usage events record the acting member in userId — the org pool
		// pays, so the personal owner must not see this add-back.
		repository.seedUsageEvent({
			organizationId: "org_1",
			reservedCredits: 250,
			userId: "user_1",
		});
		repository.seedUsageEvent({ reservedCredits: 40, userId: "user_1" });

		expect(await service.getSettledBalance(userOwner("user_1"))).toMatchObject({
			balance: 300,
			settledBalance: 340,
		});
		expect(await service.getSettledBalance(orgOwner("org_1"))).toMatchObject({
			balance: 1000,
			settledBalance: 1250,
		});
	});

	it("returns settledBalance equal to balance when nothing is reserved", async () => {
		const { repository, service } = setup();

		repository.seed({
			bucket: "topup",
			delta: 700,
			kind: "topup",
			userId: "user_1",
		});

		expect(await service.getSettledBalance(userOwner("user_1"))).toEqual({
			balance: 700,
			plan: 0,
			promo: 0,
			settledBalance: 700,
			settledPlan: 0,
			settledPromo: 0,
			settledTopup: 700,
			starterPassRequired: false,
			topup: 700,
		});
	});
});

describe("CreditsService.assertPayerCanSpend", () => {
	it.each([
		["a pool with no Starter pass", 2000, true, "starter_pass_required"],
		["a settled balance of 0", 0, false, null],
	] as const)("refuses %s with a 402", async (_label, topup, passRequired, reason) => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "topup",
			delta: topup,
			kind: "topup",
			userId: "user_1",
		});
		repository.starterPassRequired = passRequired;

		const error = await service
			.assertPayerCanSpend(userOwner("user_1"), "user_1", 1)
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(InsufficientCreditsError);
		// SAFETY: the line above proves the class.
		const response = (error as InsufficientCreditsError).getResponse();
		expect(response).toMatchObject({
			code: "INSUFFICIENT_CREDITS",
			details: { payer: { isActor: true, kind: "user" } },
		});
		if (reason === null) {
			expect(response).not.toHaveProperty("details.reason");
		} else {
			expect(response).toHaveProperty("details.reason", reason);
		}
	});

	// A running hold dips the raw balance to -119 cc. The settled view still has 1 cc, so the payer passes.
	it("admits a settled balance of 1 cc while a hold makes the raw balance negative", async () => {
		const { repository, service } = setup();
		repository.seed({
			bucket: "topup",
			delta: 1,
			kind: "topup",
			userId: "user_1",
		});
		repository.seed({
			bucket: "topup",
			delta: -120,
			kind: "consume",
			userId: "user_1",
		});
		repository.seedUsageEvent({
			holdBucket: "topup",
			reservedCredits: 120,
			userId: "user_1",
		});

		await expect(
			service.assertPayerCanSpend(userOwner("user_1"), "user_1", 1),
		).resolves.toBeUndefined();
	});
});
