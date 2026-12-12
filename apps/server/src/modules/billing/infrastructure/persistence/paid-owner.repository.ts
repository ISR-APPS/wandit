/**
 * Holds the one "paid owner" rule of pricing v8 (spec section 6): a paid subscription,
 * or net top-up credits of 100 credits or more. A refund can remove the paid state.
 * Each paid-owner gate (backend, device minutes, project move, badge, model choice) calls `isPaidOwner`.
 * `personalPaidOwnerFilter` in admin.repository.ts is a SQL copy of this rule for list queries: change both.
 * Reads `subscriptions` and `credit_ledger` through Drizzle.
 */
import { Inject, Injectable } from "@nestjs/common";
import {
	CENTI_CREDITS_PER_CREDIT,
	TOPUP_CREDITS_PER_USD,
	TOPUP_MIN_AMOUNT_USD,
} from "@wandit/contracts";
import {
	and,
	eq,
	gte,
	inArray,
	isNull,
	notInArray,
	or,
	type SQL,
	sql,
} from "@wandit/db";
import { subscriptions } from "@wandit/db/schema/billing";
import { creditLedger } from "@wandit/db/schema/credits";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import type { CreditOwner } from "../../../credits/domain/credit-owner";

/**
 * 10 000 centi-credits (100 credits): the credits of the smallest normal top-up (10 USD).
 * A smaller top-up, such as the 1 USD Starter pass, does not unlock the paid-owner perks.
 * It is also the floor of the net top-up sum. A full refund of the only top-up then removes the paid state.
 * `personalPaidOwnerFilter` in admin.repository.ts reads it too.
 */
export const PAID_OWNER_MIN_TOPUP_CENTI_CREDITS =
	TOPUP_MIN_AMOUNT_USD * TOPUP_CREDITS_PER_USD * CENTI_CREDITS_PER_CREDIT;

/**
 * SQL condition that is true when the pool of `owner` is a paid owner. A subscription that got past its
 * first payment makes it paid. Or one `topup` row and the net top-up sum are each
 * PAID_OWNER_MIN_TOPUP_CENTI_CREDITS or more.
 */
export function paidOwnerCondition(owner: CreditOwner): SQL {
	// A team subscription row holds the buyer in `user_id`. A personal check
	// without `organization_id is null` makes each team buyer a personal paid owner.
	const subscriptionOwner =
		owner.type === "user"
			? and(
					eq(subscriptions.userId, owner.userId),
					isNull(subscriptions.organizationId),
				)
			: eq(subscriptions.organizationId, owner.organizationId);
	const ledgerOwner =
		owner.type === "user"
			? and(
					eq(creditLedger.userId, owner.userId),
					isNull(creditLedger.organizationId),
				)
			: eq(creditLedger.organizationId, owner.organizationId);

	// Fraud rule: a refunded, disputed, or reversed top-up must not unlock a backend,
	// device minutes, and the badge removal.
	// Revoke rows are negative. A won dispute writes a positive clawback_restore grant.
	// The sum is the top-up credits that refunds and disputes did not take back, in centi-credits.
	// A top-up row holds base and bonus credits. Each revoke uses the bucket of its grant.
	// So the sum needs no link to a charge. Spent credits (`consume` rows) do not count.
	// LIMIT: the sum reads all topup-bucket rows of the pool, also the consume rows.
	// Upgrade: a partial index on (owner column, bucket) where kind <> 'consume'.
	const netTopupCentiCredits = sql`(
		select coalesce(sum(${creditLedger.delta}), 0)
		from ${creditLedger}
		where ${and(
			ledgerOwner,
			eq(creditLedger.bucket, "topup"),
			or(
				inArray(creditLedger.kind, ["topup", "revoke"]),
				and(
					eq(creditLedger.kind, "grant"),
					sql`${creditLedger.meta}->>'billingAdjustment' = 'clawback_restore'`,
				),
			),
		)}
	)`;

	// Product rule: a subscription row stays paid after a cancel, a refund, or a lost dispute.
	// No new subscription can start. Only a subscription whose first payment never completed is not paid.
	// LIMIT: no index serves `canceled` rows, so this half is a sequential scan.
	// The table stops growing (no new subscription). Upgrade: a plain index on
	// `user_id` and on `organization_id`.
	// `bucket = 'topup'` lets `credit_ledger_userId_bucket_idx` (personal) or
	// `credit_ledger_orgId_bucket_idx` (team) serve the two ledger reads.
	// The row test uses `kind = 'topup'`, so one row of 100 credits or more must exist.
	// Fraud rule: a 1 USD top-up must not buy a backend, device minutes, and the badge removal.
	return sql`(
		exists (
			select 1 from ${subscriptions}
			where ${and(
				subscriptionOwner,
				notInArray(subscriptions.status, ["incomplete", "incomplete_expired"]),
			)}
		)
		or (
			exists (
				select 1 from ${creditLedger}
				where ${and(
					ledgerOwner,
					eq(creditLedger.bucket, "topup"),
					eq(creditLedger.kind, "topup"),
					gte(creditLedger.delta, PAID_OWNER_MIN_TOPUP_CENTI_CREDITS),
				)}
			)
			and ${netTopupCentiCredits} >= ${PAID_OWNER_MIN_TOPUP_CENTI_CREDITS}
		)
	)`;
}

/** Not exported by BillingModule: each reader module lists it as its own provider. It needs only DATABASE. */
@Injectable()
export class PaidOwnerRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/**
	 * True when the pool had a subscription, or has a top-up of 10 USD or more.
	 * Refunds and disputes must leave 100 credits or more of top-ups.
	 * A refund or a lost dispute can make the pool free again; a won dispute makes it paid again.
	 */
	async isPaidOwner(owner: CreditOwner): Promise<boolean> {
		const result = await this.db.execute<{ paid: boolean }>(
			sql`select ${paidOwnerCondition(owner)} as paid`,
		);

		return result.rows[0]?.paid === true;
	}
}
