import { PGlite } from "@electric-sql/pglite";
import {
	creditsToCentiCredits,
	STARTER_PASS_CREDITS,
	TOPUP_MIN_AMOUNT_USD,
	topupCreditsForUsd,
} from "@wandit/contracts";
import { PgDialect, sql } from "@wandit/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { userOwner } from "../../../credits/domain/credit-owner";
import {
	PAID_OWNER_MIN_TOPUP_CENTI_CREDITS,
	paidOwnerCondition,
} from "./paid-owner.repository";

// These two cases read the rendered SQL of the rule. The PGlite cases below run it.
function render(owner: Parameters<typeof paidOwnerCondition>[0]) {
	const query = new PgDialect().sqlToQuery(paidOwnerCondition(owner));
	return { params: query.params, sql: query.sql.replace(/\s+/gu, " ") };
}

describe("paidOwnerCondition", () => {
	it("does not make a team buyer a personal paid owner", () => {
		const { sql } = render(userOwner("buyer_1"));

		// A team row holds its buyer in `user_id`; both halves need the personal pin.
		expect(sql).toContain('"subscriptions"."organization_id" is null');
		expect(sql).toContain('"credit_ledger"."organization_id" is null');
	});

	it("needs a top-up of 100 credits or more, so the 2 USD Starter pass is not a paid owner", () => {
		const { params, sql } = render(userOwner("payer_1"));

		const index = Number(
			sql.match(/"credit_ledger"\."delta" >= \$(\d+)/u)?.[1],
		);
		const threshold = params[index - 1];

		// The ledger row of a top-up holds its credits in centi-credits.
		expect(threshold).toBeGreaterThan(
			creditsToCentiCredits(STARTER_PASS_CREDITS),
		);
		expect(threshold).toBeLessThanOrEqual(
			creditsToCentiCredits(topupCreditsForUsd(TOPUP_MIN_AMOUNT_USD)),
		);
	});
});

// Only the columns that the rule reads. The enum columns are text here.
const SCHEMA_SQL = `
	create table subscriptions (user_id text, organization_id text, status text);
	create table credit_ledger (user_id text, organization_id text, bucket text, kind text, delta integer, meta jsonb);
`;

const PAID_QUERY = new PgDialect().sqlToQuery(
	sql`select ${paidOwnerCondition(userOwner("payer_1"))} as paid`,
);

/** One `credit_ledger` row of the personal pool of `payer_1`. */
type LedgerRowFixture = {
	bucket: "promo" | "topup";
	kind: "consume" | "grant" | "revoke" | "topup";
	/** Centi-credits. A consume row and a revoke row are negative. */
	delta: number;
	/** The `meta.billingAdjustment` value. A won dispute writes `clawback_restore`. */
	billingAdjustment?: "clawback_restore";
};

const topup = {
	bucket: "topup",
	kind: "topup",
	delta: PAID_OWNER_MIN_TOPUP_CENTI_CREDITS,
} as const;
const fullRefund = {
	bucket: "topup",
	kind: "revoke",
	delta: -PAID_OWNER_MIN_TOPUP_CENTI_CREDITS,
} as const;

describe("paidOwnerCondition in Postgres", () => {
	let db: PGlite;

	// The first start compiles the WASM file of PGlite. 60 s covers a busy CI machine.
	beforeAll(async () => {
		db = new PGlite();
		await db.exec(SCHEMA_SQL);
	}, 60_000);

	beforeEach(async () => {
		await db.exec("delete from subscriptions; delete from credit_ledger;");
	});

	afterAll(async () => {
		await db.close();
	});

	it.each<{ name: string; rows: LedgerRowFixture[]; paid: boolean }>([
		{ name: "one top-up of 100 credits is paid", rows: [topup], paid: true },
		{
			name: "a full refund of the only top-up is not paid",
			rows: [topup, fullRefund],
			paid: false,
		},
		{
			name: "a won dispute after the full refund is paid again",
			rows: [
				topup,
				fullRefund,
				{
					bucket: "topup",
					kind: "grant",
					delta: PAID_OWNER_MIN_TOPUP_CENTI_CREDITS,
					billingAdjustment: "clawback_restore",
				},
			],
			paid: true,
		},
		{
			name: "spending all top-up credits keeps the pool paid",
			rows: [
				topup,
				{
					bucket: "topup",
					kind: "consume",
					delta: -PAID_OWNER_MIN_TOPUP_CENTI_CREDITS,
				},
			],
			paid: true,
		},
		{
			name: "a full refund of one of two top-ups is paid",
			rows: [topup, topup, fullRefund],
			paid: true,
		},
		{
			name: "a partial refund that leaves less than 100 credits is not paid",
			rows: [
				topup,
				{
					bucket: "topup",
					kind: "revoke",
					delta: -PAID_OWNER_MIN_TOPUP_CENTI_CREDITS / 10,
				},
			],
			paid: false,
		},
		{
			name: "a referral reward revoke in the promo bucket keeps the pool paid",
			rows: [
				topup,
				{
					bucket: "promo",
					kind: "revoke",
					delta: -PAID_OWNER_MIN_TOPUP_CENTI_CREDITS,
				},
			],
			paid: true,
		},
	])("$name", async ({ rows, paid }) => {
		for (const row of rows) {
			await db.query(
				"insert into credit_ledger (user_id, organization_id, bucket, kind, delta, meta) values ('payer_1', null, $1, $2, $3, $4::jsonb)",
				[
					row.bucket,
					row.kind,
					row.delta,
					row.billingAdjustment === undefined
						? null
						: JSON.stringify({ billingAdjustment: row.billingAdjustment }),
				],
			);
		}

		const result = await db.query<{ paid: boolean }>(
			PAID_QUERY.sql,
			PAID_QUERY.params,
		);

		expect(result.rows).toEqual([{ paid }]);
	});
});
