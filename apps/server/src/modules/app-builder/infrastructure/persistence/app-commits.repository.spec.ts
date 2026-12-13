import { PGlite } from "@electric-sql/pglite";
import { PgDialect } from "@wandit/db";
import { appBranches } from "@wandit/db/schema/app-versions";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Database } from "../../../../infrastructure/database/database.constants";
import { projectScopeFrom } from "../../../projects/domain/project-scope";
import { APP_THEME_FILE_PATH } from "../sandbox/app-theme-file";
import {
	AppCommitsRepository,
	type NewAppCommit,
} from "./app-commits.repository";

type SqlQuery = Parameters<PgDialect["sqlToQuery"]>[0];

function compile(query: unknown) {
	// SAFETY: sqlToQuery accepts the drizzle query objects a spec captures.
	const rendered = new PgDialect().sqlToQuery(query as SqlQuery);

	return {
		params: rendered.params,
		sql: rendered.sql.replaceAll(/\s+/g, " ").trim(),
	};
}

// The spec provides exactly the methods the repository under test calls.
function fakeDb(stubs: Partial<Database>): Database {
	// SAFETY: the spec supplies each called method with a vi.fn fake.
	return stubs as Database;
}

const COMMIT: NewAppCommit = {
	chatId: "chat-1",
	message: "Add the hero section",
	messageId: "msg-1",
	numstat: [{ deletions: 1, insertions: 4, path: "src/routes/index.tsx" }],
	organizationId: null,
	parentSha: null,
	patchKey: "git/p/patches/aaa.diff",
	projectId: "00000000-0000-0000-0000-0000000000aa",
	restoredFromSha: null,
	sha: "a".repeat(40),
	source: "agent",
	turnId: "turn-1",
	userId: "user-1",
};

// A `select().from().where().orderBy?().limit()` chain ending in `rows`.
function selectCapture(rows: unknown[]) {
	const limit = vi.fn().mockImplementation(async () => rows);
	const orderBy = vi.fn().mockImplementation(() => ({ limit }));
	const where = vi.fn().mockImplementation(() => ({ limit, orderBy }));
	const from = vi.fn().mockImplementation(() => ({ where }));
	const select = vi.fn().mockImplementation(() => ({ from }));

	return { from, limit, orderBy, select, where };
}

// An `insert().values().onConflictDoNothing().returning()` chain.
function insertCapture(inserted: unknown[]) {
	const returning = vi.fn().mockImplementation(async () => inserted);
	const onConflictDoNothing = vi.fn().mockImplementation(() => ({ returning }));
	const values = vi.fn().mockImplementation(() => ({ onConflictDoNothing }));
	const insert = vi.fn().mockImplementation(() => ({ values }));
	return { insert, onConflictDoNothing, returning, values };
}

// An `update().set().where().returning()` chain.
function updateCapture(updated: { id: string }[]) {
	const returning = vi.fn().mockImplementation(async () => updated);
	const where = vi.fn().mockImplementation(() => ({ returning }));
	const set = vi.fn().mockImplementation(() => ({ where }));
	const update = vi.fn().mockImplementation(() => ({ set }));
	return { returning, set, update, where };
}

describe("AppCommitsRepository.insert", () => {
	it("returns the existing row when the unique index wins", async () => {
		const insert = insertCapture([]);
		const existing = { id: "row-9", sha: COMMIT.sha };
		const select = selectCapture([existing]);
		const repository = new AppCommitsRepository(
			fakeDb({ insert: insert.insert, select: select.select }),
		);

		const row = await repository.insert(COMMIT);

		expect(row).toEqual(existing);
	});
});

describe("AppCommitsRepository.listByProject", () => {
	it("clamps the limit at 50 and answers the next cursor", async () => {
		const row = {
			createdAt: new Date("2026-09-14T10:00:00.000Z"),
			id: "row-1",
		};
		// 51 rows for limit 50: the extra row proves a next page exists.
		const rows = Array.from({ length: 51 }, () => ({ ...row }));
		const select = selectCapture(rows);
		const repository = new AppCommitsRepository(
			fakeDb({ select: select.select }),
		);

		const page = await repository.listByProject("p-1", { limit: 100 });

		expect(page.items).toHaveLength(50);
		expect(page.nextCursor).toBe("2026-09-14T10:00:00.000Z_row-1");
	});

	it("answers a null cursor on the last page", async () => {
		const select = selectCapture([{ createdAt: new Date(), id: "row-1" }]);
		const repository = new AppCommitsRepository(
			fakeDb({ select: select.select }),
		);

		const page = await repository.listByProject("p-1", { limit: 50 });

		expect(page.nextCursor).toBeNull();
	});
});

describe("AppCommitsRepository.findBySha", () => {
	it("scopes the lookup to project and sha", async () => {
		const select = selectCapture([]);
		const repository = new AppCommitsRepository(
			fakeDb({ select: select.select }),
		);

		await repository.findBySha("p-1", "abc");

		const predicate = compile(select.where.mock.calls[0]?.[0]);
		expect(predicate.params).toEqual(["p-1", "abc"]);
	});
});

describe("AppCommitsRepository.hasFileChanges", () => {
	// A real Postgres runs the captured predicate, because the jsonb rule is the logic under test.
	let db: PGlite;

	// The first start compiles the WASM file of PGlite. 60 s covers a busy CI machine.
	beforeAll(async () => {
		db = new PGlite();
		await db.exec("create table app_commits (project_id text, numstat jsonb)");
	}, 60_000);

	afterAll(async () => {
		await db.close();
	});

	const themeEntry = { deletions: 2, insertions: 2, path: APP_THEME_FILE_PATH };
	const appEntry = { deletions: 0, insertions: 9, path: "src/app.tsx" };

	// The host writes theme.json before each turn, so a text-only turn can commit only that file.
	it.each([
		{ label: "a null numstat", numstat: null, hasChanges: true },
		{ label: "an empty numstat", numstat: [], hasChanges: false },
		{ label: "only theme.json", numstat: [themeEntry], hasChanges: false },
		{
			label: "theme.json and app code",
			numstat: [themeEntry, appEntry],
			hasChanges: true,
		},
	])("matches $hasChanges for a commit with $label", async ({
		numstat,
		hasChanges,
	}) => {
		await db.exec("delete from app_commits");
		await db.query(
			"insert into app_commits (project_id, numstat) values ($1, $2)",
			["p-1", numstat === null ? null : JSON.stringify(numstat)],
		);
		const select = selectCapture([]);
		const repository = new AppCommitsRepository(
			fakeDb({ select: select.select }),
		);

		await repository.hasFileChanges("p-1");

		const predicate = compile(select.where.mock.calls[0]?.[0]);
		const result = await db.query(
			`select 1 from app_commits where ${predicate.sql}`,
			predicate.params,
		);
		expect(result.rows.length > 0).toBe(hasChanges);
	});
});

describe("AppCommitsRepository.upsertBranchHead", () => {
	it("answers false on a head mismatch with a non-null expected sha", async () => {
		const update = updateCapture([]);
		// The row with the other head wins the unique (projectId, name) index.
		const insert = insertCapture([]);
		const repository = new AppCommitsRepository(
			fakeDb({ insert: insert.insert, update: update.update }),
		);

		const ok = await repository.upsertBranchHead("p-1", "main", {
			expectedHeadSha: "a".repeat(40),
			headSha: "b".repeat(40),
			organizationId: null,
			userId: "user-1",
		});

		expect(ok).toBe(false);
		expect(insert.onConflictDoNothing).toHaveBeenCalledOnce();
	});

	it("inserts the main row when the expected head is non-null and no row exists", async () => {
		const update = updateCapture([]);
		const insert = insertCapture([{ id: "b-1" }]);
		const repository = new AppCommitsRepository(
			fakeDb({ insert: insert.insert, update: update.update }),
		);

		// The template init sha is the parent; no row exists for it.
		const ok = await repository.upsertBranchHead("p-1", "main", {
			expectedHeadSha: "a".repeat(40),
			headSha: "b".repeat(40),
			organizationId: null,
			userId: "user-1",
		});

		expect(ok).toBe(true);
		expect(insert.values).toHaveBeenCalledWith({
			headSha: "b".repeat(40),
			name: "main",
			organizationId: null,
			projectId: "p-1",
			userId: "user-1",
		});
	});

	it("inserts the main row when the expected head is null and no row exists", async () => {
		const update = updateCapture([]);
		const insert = insertCapture([{ id: "b-1" }]);
		const repository = new AppCommitsRepository(
			fakeDb({ insert: insert.insert, update: update.update }),
		);

		const ok = await repository.upsertBranchHead("p-1", "main", {
			expectedHeadSha: null,
			headSha: "a".repeat(40),
			organizationId: "org-1",
			userId: "user-1",
		});

		expect(ok).toBe(true);
		expect(insert.values).toHaveBeenCalledWith({
			headSha: "a".repeat(40),
			name: "main",
			organizationId: "org-1",
			projectId: "p-1",
			userId: "user-1",
		});
		// SAFETY: the repository passes { target } as the conflict config.
		const conflict = insert.onConflictDoNothing.mock.calls[0]?.[0] as {
			target: unknown[];
		};
		expect(conflict.target).toEqual([appBranches.projectId, appBranches.name]);
	});

	it("answers false when a concurrent insert wins the main row", async () => {
		const update = updateCapture([]);
		const insert = insertCapture([]);
		const repository = new AppCommitsRepository(
			fakeDb({ insert: insert.insert, update: update.update }),
		);

		const ok = await repository.upsertBranchHead("p-1", "main", {
			expectedHeadSha: null,
			headSha: "a".repeat(40),
			organizationId: null,
			userId: "user-1",
		});

		expect(ok).toBe(false);
	});
});

describe("AppCommitsRepository.findScopedProject", () => {
	it("scopes the project read to the caller and filters deleted rows", async () => {
		const select = selectCapture([]);
		const repository = new AppCommitsRepository(
			fakeDb({ select: select.select }),
		);

		await repository.findScopedProject(
			projectScopeFrom(undefined, "user-1"),
			"p-1",
		);

		const predicate = compile(select.where.mock.calls[0]?.[0]);
		expect(predicate.sql).toContain('"projects"."user_id" = $1');
		expect(predicate.sql).toContain('"projects"."organization_id" is null');
		expect(predicate.sql).toContain('"projects"."id" = $2');
		expect(predicate.sql).toContain('"projects"."deleted_at" is null');
	});

	it("scopes an org workspace to its organization id", async () => {
		const select = selectCapture([]);
		const repository = new AppCommitsRepository(
			fakeDb({ select: select.select }),
		);

		await repository.findScopedProject(
			{
				actorIsLimitExempt: false,
				actorRoles: ["member"],
				kind: "org",
				organizationId: "org-1",
				actorUserId: "user-1",
			},
			"p-1",
		);

		const predicate = compile(select.where.mock.calls[0]?.[0]);
		expect(predicate.params[0]).toBe("org-1");
	});
});
