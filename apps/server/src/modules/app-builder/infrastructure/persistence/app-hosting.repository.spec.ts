import { PgDialect, type SQL } from "@wandit/db";
import { describe, expect, it, vi } from "vitest";

import type { Database } from "../../../../infrastructure/database/database.constants";
import { AppHostingRepository } from "./app-hosting.repository";

describe("AppHostingRepository.listLiveApps", () => {
	// Without the filter, one empty pool suspends the live apps of every payer.
	it.each([
		{
			owned:
				'("projects"."user_id" = $2 and "projects"."organization_id" is null)',
			ownerId: "user-1",
			payer: { type: "user" as const, userId: "user-1" },
		},
		{
			owned: '"projects"."organization_id" = $2',
			ownerId: "org-1",
			payer: { organizationId: "org-1", type: "org" as const },
		},
	])("reads only the apps of the $payer.type payer", async ({
		owned,
		ownerId,
		payer,
	}) => {
		const where = vi.fn(async (_predicate: SQL) => []);
		const from = () => ({ innerJoin: () => ({ where }), where });
		// SAFETY: `Object.create` yields `any`; the stub exposes only the
		// select chain that `listLiveApps` calls.
		const db = Object.assign(Object.create(null), {
			select: () => ({ from }),
		}) as Database;

		await new AppHostingRepository(db).listLiveApps(payer);

		// The three fee subqueries call `where` first; the app query is the last call.
		const predicate = where.mock.calls.at(-1)?.[0];
		if (predicate === undefined) {
			throw new Error("the app query has no predicate");
		}
		const query = new PgDialect().sqlToQuery(predicate);
		expect(query.sql).toContain(owned);
		expect(query.params).toEqual(["v2_app", ownerId]);
	});
});
