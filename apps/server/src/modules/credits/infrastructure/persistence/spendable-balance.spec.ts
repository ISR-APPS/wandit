import { PGlite } from "@electric-sql/pglite";
import { db, PgDialect } from "@wandit/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { userOwner } from "../../domain/credit-owner";
import { CreditsRepository } from "./credits.repository";

// Only the columns that the statement reads. The enum columns are text here.
const SCHEMA_SQL = `
	create table credit_ledger (user_id text, organization_id text, delta integer not null);
	create table ai_usage_events (
		operation text not null,
		status text not null,
		user_id text,
		organization_id text,
		payer_user_id text,
		reserved_credits integer not null,
		live_spend_credits integer,
		final_credits integer
	);
`;

const PAYER_ID = "payer_1";

type BalancePurpose = "live_budget" | "build_admission";

// The builder only renders SQL. It never runs a query on `db`.
function renderBalanceQuery(purpose: BalancePurpose) {
	return new PgDialect().sqlToQuery(
		// biome-ignore lint/complexity/useLiteralKeys: bracket access keeps the production query builder private.
		new CreditsRepository(db)["buildSpendableBalanceQuery"](
			userOwner(PAYER_ID),
			purpose,
		),
	);
}

/** One `reserved` hold of the personal pool of PAYER_ID. */
type HoldFixture = {
	operation:
		| "agent_session"
		| "app_ai_gateway"
		| "mobile_build"
		| "mobile_preview";
	/** Centi-credits debited at reserve. */
	reservedCredits: number;
	/** Centi-credits that the run reported. Null when the run never reports, like a build. */
	liveSpendCredits: number | null;
};

describe("getSpendableBalance and getBuildAdmissionBalance in Postgres", () => {
	let pg: PGlite;

	// The first start compiles the WASM file of PGlite. 60 s covers a busy CI machine.
	beforeAll(async () => {
		pg = new PGlite();
		await pg.exec(SCHEMA_SQL);
	}, 60_000);

	beforeEach(async () => {
		await pg.exec("truncate credit_ledger; truncate ai_usage_events;");
	});

	afterAll(async () => {
		await pg.close();
	});

	it.each([
		{
			name: "adds back the unspent part of a running turn hold",
			purpose: "live_budget",
			// A grant, then the debit of the turn hold.
			ledgerDeltas: [5_000, -1_400],
			holds: [
				{
					liveSpendCredits: 600,
					operation: "agent_session",
					reservedCredits: 1_400,
				},
			],
			spendable: 4_400,
		},
		{
			name: "counts an open Android build hold as spent, so a desktop build debit reads below 0",
			purpose: "live_budget",
			// A grant, the debit of the Android build, and the desktop build debit before its event row exists.
			ledgerDeltas: [5_000, -5_000, -2_500],
			holds: [
				{
					liveSpendCredits: null,
					operation: "mobile_build",
					reservedCredits: 5_000,
				},
			],
			spendable: -2_500,
		},
		{
			name: "counts an open device-session hold with no live spend as spent",
			purpose: "live_budget",
			// A grant, then the debit of the 15-minute device session.
			ledgerDeltas: [5_000, -1_080],
			holds: [
				{
					liveSpendCredits: null,
					operation: "mobile_preview",
					reservedCredits: 1_080,
				},
			],
			spendable: 3_920,
		},
		{
			name: "counts an open app AI hold as spent for a build, so the build debit reads below 0",
			purpose: "build_admission",
			// A grant, the debit of the app AI hold, and the Android build debit before its event row exists.
			ledgerDeltas: [6_000, -5_000, -5_000],
			holds: [
				{
					liveSpendCredits: 0,
					operation: "app_ai_gateway",
					reservedCredits: 5_000,
				},
			],
			spendable: -4_000,
		},
		{
			name: "adds back the unspent part of a running turn hold for a build, because the turn stops on the pool budget",
			purpose: "build_admission",
			ledgerDeltas: [6_000, -5_000, -5_000],
			holds: [
				{
					liveSpendCredits: 0,
					operation: "agent_session",
					reservedCredits: 5_000,
				},
			],
			spendable: 1_000,
		},
	] satisfies {
		name: string;
		/** The repository method: getSpendableBalance ("live_budget") or getBuildAdmissionBalance ("build_admission"). */
		purpose: BalancePurpose;
		/** Centi-credits of each `credit_ledger` row of the pool. */
		ledgerDeltas: number[];
		holds: HoldFixture[];
		spendable: number;
	}[])("$name", async ({ holds, ledgerDeltas, purpose, spendable }) => {
		for (const delta of ledgerDeltas) {
			await pg.query(
				"insert into credit_ledger (user_id, delta) values ($1, $2)",
				[PAYER_ID, delta],
			);
		}
		for (const hold of holds) {
			await pg.query(
				"insert into ai_usage_events (operation, status, user_id, reserved_credits, live_spend_credits) values ($1, 'reserved', $2, $3, $4)",
				[hold.operation, PAYER_ID, hold.reservedCredits, hold.liveSpendCredits],
			);
		}

		const query = renderBalanceQuery(purpose);
		const result = await pg.query<{ spendable: bigint | number | string }>(
			query.sql,
			query.params,
		);

		// Postgres answers a bigint sum. The repository reads it with Number() too.
		expect(Number(result.rows[0]?.spendable)).toBe(spendable);
	});
});
