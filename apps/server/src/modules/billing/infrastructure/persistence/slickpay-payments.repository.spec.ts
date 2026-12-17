import { PgDialect } from "@wandit/db";
import { describe, expect, it } from "vitest";

import { expiredRecheckCondition } from "./slickpay-payments.repository";

const NOW = new Date("2026-10-06T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;

// No test database exists, so the case reads the rendered SQL of the rule.
function render(now: Date) {
	const condition = expiredRecheckCondition(now);
	if (!condition) {
		throw new Error("expiredRecheckCondition returned no SQL");
	}
	const query = new PgDialect().sqlToQuery(condition);
	return { params: query.params, sql: query.sql.replace(/\s+/gu, " ") };
}

describe("expiredRecheckCondition", () => {
	it("selects expired rows younger than 7 days whose last write is older than 1 h", () => {
		const { params, sql } = render(NOW);

		expect(sql).toContain('"slickpay_payments"."status" = $1');
		expect(sql).toContain('"slickpay_payments"."created_at" > $2');
		expect(sql).toContain('"slickpay_payments"."updated_at" < $3');
		expect(params).toEqual([
			"expired",
			new Date(NOW.getTime() - 7 * 24 * HOUR_MS).toISOString(),
			new Date(NOW.getTime() - HOUR_MS).toISOString(),
		]);
	});
});
