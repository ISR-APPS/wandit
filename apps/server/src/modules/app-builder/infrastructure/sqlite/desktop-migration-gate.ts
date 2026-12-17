/**
 * This file runs the desktop migration gate (docs/v2/desktop-apps.md) in sql.js, SQLite in WebAssembly.
 * All sql.js execution runs inside an isolated `node:worker_threads` Worker so runaway SQL
 * never blocks the server event loop. A hard timeout terminates the worker and frees its heap.
 * Run 1 is the upgrade path on hostile test rows. Run 2 checks new replacements. Run 3 is a new install.
 * The host tool `add_local_migration` and the `desktop-build` task call `checkDesktopMigrations`.
 */
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

import {
	DESKTOP_MIGRATIONS_DIR,
	type DesktopGateFinding,
} from "@wandit/contracts";
// Side-effect import stays: the Trigger build installs an external package only when esbuild resolves its import.
import "sql.js";
import { z } from "zod";
import {
	classifyDesktopMigrationStatement,
	type DesktopMigrationFile,
	type DesktopSchema,
	desktopGateFinding,
	desktopMigrationFirstWord,
	findDesktopMigrationRefusal,
	findRemovedDesktopSchema,
	lowerCaseAscii,
	type PlannedDesktopMigration,
	planDesktopMigrations,
	type ReleasedDesktopMigration,
} from "../../domain/desktop-migrations";

// 10 s hard deadline for the three runs together. The main thread terminates the
// worker at this deadline so a runaway recursive CTE never freezes the event loop.
const DRY_RUN_DEADLINE_MS = 10_000;

// 64 MiB. The largest legal folder holds 4 MiB of SQL. A larger heap is a query that
// grows without end, and SQLite then stops it with "out of memory".
const DRY_RUN_HEAP_LIMIT_BYTES = 64 * 1024 * 1024;

// 8192 pages of 4096 bytes (the sql.js page size), so 32 MiB. The database file is JavaScript
// memory, outside the heap limit. The legal 4 MiB folders that we measured make files of 8 MiB or less.
const DRY_RUN_MAX_PAGE_COUNT = 8192;

const DRY_RUN_PRAGMAS = `PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA hard_heap_limit = ${DRY_RUN_HEAP_LIMIT_BYTES}; PRAGMA temp_store = MEMORY; PRAGMA max_page_count = ${DRY_RUN_MAX_PAGE_COUNT}; PRAGMA locking_mode = EXCLUSIVE;`;

// 8 rows. Each text column cycles through its own literals, so an enum CHECK without a
// default passes. More rows give more pairs of values.
const TEST_ROW_LITERAL_ROWS = 8;

// Frozen files ran in installed apps under older rules, so only their schema statements run.
const FROZEN_EXECUTED_WORDS = new Set(["create", "alter", "drop"]);

/** Thrown internally when the worker exceeds `deadlineMs` and is terminated. */
class DeadlineError extends Error {
	constructor() {
		super("Desktop migration dry run exceeded deadline");
	}
}

type WorkerRequestBody =
	| { op: "openDb"; pragmas: string }
	| { op: "closeDb"; dbId: number }
	| { op: "run"; dbId: number; sql: string }
	| {
			op: "runBatchIgnoreErrors";
			dbId: number;
			statements: string[];
	  }
	| {
			op: "selectRows";
			dbId: number;
			sql: string;
			params: string[];
	  }
	| { op: "beginMigration"; dbId: number; sql: string }
	| {
			op: "stepMigration";
			dbId: number;
			action: "run" | "check" | "skip";
	  }
	| { op: "endMigration"; dbId: number }
	| {
			op: "probeAddColumn";
			pragmas: string;
			createSql: string;
			insertSql: string;
			alterSql: string;
	  };

const workerResponseSchema = z.discriminatedUnion("ok", [
	z.object({
		checkReason: z.string().nullable().optional(),
		dbId: z.number().optional(),
		done: z.boolean().optional(),
		id: z.number(),
		ok: z.literal(true),
		probeError: z.string().nullable().optional(),
		rows: z.array(z.array(z.string())).optional(),
		sql: z.string().optional(),
	}),
	z.object({
		checkReason: z.string().nullable().optional(),
		error: z.string(),
		id: z.number(),
		ok: z.literal(false),
		stage: z.enum(["execute", "prepare"]).optional(),
	}),
]);

type WorkerResponse = z.infer<typeof workerResponseSchema>;

// Inline CommonJS script executed in `node:worker_threads` via `eval: true` so it
// works identically under TypeScript/Vitest and bundled `dist/` output with no path issues.
const SQL_JS_WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const initSqlJs = require(workerData.sqlJsPath);

const sqlJsPromise = initSqlJs();
const dbs = new Map();
const iterators = new Map();
let nextDbId = 1;
let queue = Promise.resolve();

function errorMessage(err) {
	return err instanceof Error ? err.message : String(err);
}

function firstCharacters(text, count) {
	return Array.from(text).slice(0, count).join("");
}

function showValue(value) {
	if (value === null) return "NULL";
	if (typeof value === "bigint") return String(value);
	if (typeof value === "number") return value + " (REAL)";
	if (typeof value === "string") return "'" + firstCharacters(value, 50) + "'";
	return "a BLOB";
}

function evaluateCheck(statement) {
	const columnCount = statement.getColumnNames().length;
	if (columnCount !== 1) return "answered " + columnCount + " columns, not 1";
	if (!statement.step()) return "answered no row";
	const row = statement.get(null, { useBigInt: true });
	const value = row[0] ?? null;
	if (statement.step()) return "answered more than one row";
	return value === 1n ? null : "answered " + showValue(value) + ", not the integer 1";
}

function closeIterator(dbId) {
	const state = iterators.get(dbId);
	if (!state) return;
	iterators.delete(dbId);
	try {
		if (typeof state.iterator.return === "function") {
			state.iterator.return();
		}
	} catch {
		// Iterator already closed or freed.
	}
}

async function handle(msg) {
	const sqlJs = await sqlJsPromise;
	switch (msg.op) {
		case "openDb": {
			const db = new sqlJs.Database();
			db.run(msg.pragmas);
			const dbId = nextDbId++;
			dbs.set(dbId, db);
			return { id: msg.id, ok: true, dbId };
		}
		case "closeDb": {
			closeIterator(msg.dbId);
			const db = dbs.get(msg.dbId);
			if (db) {
				dbs.delete(msg.dbId);
				db.close();
			}
			return { id: msg.id, ok: true };
		}
		case "run": {
			const db = dbs.get(msg.dbId);
			db.run(msg.sql);
			return { id: msg.id, ok: true };
		}
		case "runBatchIgnoreErrors": {
			const db = dbs.get(msg.dbId);
			for (const statement of msg.statements) {
				try {
					db.run(statement);
				} catch {
					// OR IGNORE does not skip a STRICT type error or generated column error.
				}
			}
			return { id: msg.id, ok: true };
		}
		case "selectRows": {
			const db = dbs.get(msg.dbId);
			const statement = db.prepare(msg.sql, msg.params);
			const rows = [];
			try {
				while (statement.step()) {
					rows.push(statement.get().map(String));
				}
			} finally {
				statement.free();
			}
			return { id: msg.id, ok: true, rows };
		}
		case "beginMigration": {
			closeIterator(msg.dbId);
			const db = dbs.get(msg.dbId);
			try {
				const iterator = db.iterateStatements(msg.sql);
				const first = iterator.next();
				if (first.done) {
					return { id: msg.id, ok: true, done: true };
				}
				iterators.set(msg.dbId, { iterator, current: first.value });
				return { id: msg.id, ok: true, done: false, sql: first.value.getSQL() };
			} catch (err) {
				return { id: msg.id, ok: false, stage: "prepare", error: errorMessage(err) };
			}
		}
		case "stepMigration": {
			const state = iterators.get(msg.dbId);
			let checkReason = null;
			try {
				if (msg.action === "run") {
					state.current.run();
				} else if (msg.action === "check") {
					checkReason = evaluateCheck(state.current);
				}
			} catch (err) {
				closeIterator(msg.dbId);
				return { id: msg.id, ok: false, stage: "execute", error: errorMessage(err) };
			}
			try {
				const next = state.iterator.next();
				if (next.done) {
					iterators.delete(msg.dbId);
					return { id: msg.id, ok: true, done: true, checkReason };
				}
				state.current = next.value;
				return { id: msg.id, ok: true, done: false, sql: next.value.getSQL(), checkReason };
			} catch (err) {
				iterators.delete(msg.dbId);
				return { id: msg.id, ok: false, stage: "prepare", error: errorMessage(err), checkReason };
			}
		}
		case "endMigration": {
			closeIterator(msg.dbId);
			return { id: msg.id, ok: true };
		}
		case "probeAddColumn": {
			const probe = new sqlJs.Database();
			try {
				probe.run(msg.pragmas);
				probe.run(msg.createSql);
				probe.run(msg.insertSql);
				probe.run(msg.alterSql);
				return { id: msg.id, ok: true, probeError: null };
			} catch (err) {
				return { id: msg.id, ok: true, probeError: errorMessage(err) };
			} finally {
				probe.close();
			}
		}
		default:
			return { id: msg.id, ok: false, error: "Unknown worker op: " + msg.op };
	}
}

parentPort.on("message", (msg) => {
	queue = queue.then(async () => {
		try {
			const res = await handle(msg);
			parentPort.postMessage(res);
		} catch (err) {
			parentPort.postMessage({ id: msg.id, ok: false, error: errorMessage(err) });
		}
	});
});
`;

function resolveSqlJsPath(): string {
	return createRequire(import.meta.url).resolve("sql.js");
}

/**
 * Manages one isolated `sql.js` Worker thread with a hard termination deadline.
 * Every dry-run database and statement executes inside the worker thread.
 */
class SqlJsWorkerClient {
	private readonly worker: Worker;
	private readonly pending = new Map<
		number,
		{
			resolve: (response: WorkerResponse) => void;
			reject: (error: Error) => void;
		}
	>();
	private readonly timer: ReturnType<typeof setTimeout>;
	private nextRequestId = 1;
	private closed = false;
	private timedOut = false;

	constructor(deadlineMs: number) {
		this.worker = new Worker(SQL_JS_WORKER_SOURCE, {
			eval: true,
			workerData: { sqlJsPath: resolveSqlJsPath() },
		});
		// Security check: hard-terminate the worker thread at the deadline so
		// pathological SQLite queries cannot block or leak memory in the server.
		this.timer = setTimeout(() => {
			this.timedOut = true;
			void this.worker.terminate();
			this.rejectAll(new DeadlineError());
		}, deadlineMs);
		this.worker.on("message", (raw: unknown) => {
			const parsed = workerResponseSchema.safeParse(raw);
			if (!parsed.success) {
				this.rejectAll(new Error("Invalid response from sql.js worker"));
				return;
			}
			const waiter = this.pending.get(parsed.data.id);
			if (waiter !== undefined) {
				this.pending.delete(parsed.data.id);
				waiter.resolve(parsed.data);
			}
		});
		this.worker.on("error", (error: Error) => {
			this.rejectAll(this.timedOut ? new DeadlineError() : error);
		});
		this.worker.on("exit", (code: number) => {
			if (!this.closed && !this.timedOut) {
				this.rejectAll(
					new Error(`sql.js worker exited unexpectedly with code ${code}`),
				);
			}
		});
	}

	private rejectAll(error: Error): void {
		for (const waiter of this.pending.values()) {
			waiter.reject(error);
		}
		this.pending.clear();
	}

	private send(request: WorkerRequestBody): Promise<WorkerResponse> {
		if (this.timedOut) {
			return Promise.reject(new DeadlineError());
		}
		if (this.closed) {
			return Promise.reject(new Error("sql.js worker is closed"));
		}
		const id = this.nextRequestId;
		this.nextRequestId += 1;
		return new Promise<WorkerResponse>((resolve, reject) => {
			this.pending.set(id, { reject, resolve });
			this.worker.postMessage({ ...request, id });
		});
	}

	async openDb(): Promise<number> {
		const res = await this.send({ op: "openDb", pragmas: DRY_RUN_PRAGMAS });
		if (!res.ok || res.dbId === undefined) {
			throw new Error(res.ok ? "Missing dbId" : res.error);
		}
		return res.dbId;
	}

	async closeDb(dbId: number): Promise<void> {
		if (this.closed || this.timedOut) {
			return;
		}
		const res = await this.send({ dbId, op: "closeDb" });
		if (!res.ok) {
			throw new Error(res.error);
		}
	}

	async run(dbId: number, sql: string): Promise<void> {
		const res = await this.send({ dbId, op: "run", sql });
		if (!res.ok) {
			throw new Error(res.error);
		}
	}

	async runBatchIgnoreErrors(
		dbId: number,
		statements: string[],
	): Promise<void> {
		if (statements.length === 0) {
			return;
		}
		const res = await this.send({
			dbId,
			op: "runBatchIgnoreErrors",
			statements,
		});
		if (!res.ok) {
			throw new Error(res.error);
		}
	}

	async selectRows(
		dbId: number,
		sql: string,
		params: string[] = [],
	): Promise<string[][]> {
		const res = await this.send({ dbId, op: "selectRows", params, sql });
		if (!res.ok || res.rows === undefined) {
			throw new Error(res.ok ? "Missing rows" : res.error);
		}
		return res.rows;
	}

	beginMigration(dbId: number, sql: string): Promise<WorkerResponse> {
		return this.send({ dbId, op: "beginMigration", sql });
	}

	stepMigration(
		dbId: number,
		action: "run" | "check" | "skip",
	): Promise<WorkerResponse> {
		return this.send({ action, dbId, op: "stepMigration" });
	}

	async endMigration(dbId: number): Promise<void> {
		if (this.closed || this.timedOut) {
			return;
		}
		await this.send({ dbId, op: "endMigration" }).catch(() => undefined);
	}

	async probeAddColumn(
		createSql: string,
		insertSql: string,
		alterSql: string,
	): Promise<string | null> {
		const res = await this.send({
			alterSql,
			createSql,
			insertSql,
			op: "probeAddColumn",
			pragmas: DRY_RUN_PRAGMAS,
		});
		if (!res.ok) {
			throw new Error(res.error);
		}
		return res.probeError ?? null;
	}

	async close(): Promise<void> {
		this.closed = true;
		clearTimeout(this.timer);
		await this.worker.terminate();
	}
}

/**
 * How `runMigration` treats one file (docs/v2/desktop-apps.md section 6):
 * - `frozen`: a file of an earlier build. Only CREATE, ALTER, and DROP run.
 * - `new`, `replacement`: the allow list, the test rows, and the checks apply.
 *   `releasedSchema`: for `new`, the schema after the frozen files. For `replacement`, the schema
 *   before the target. Only `new` probes ADD COLUMN.
 * - `fresh`: a new install. Every statement runs, and checks are evaluated.
 */
type RunMode =
	| { kind: "frozen" }
	| { kind: "new" | "replacement"; releasedSchema: DesktopSchema }
	| { kind: "fresh" };

/** One row of `sqlite_schema`. `sql` is null for the automatic index of a UNIQUE rule. */
type SchemaRow = {
	type: string;
	name: string;
	tableName: string;
	sql: string | null;
};

/** A new replacement file and the version of the frozen file that it replaces. */
type NewReplacement = {
	file: PlannedDesktopMigration;
	targetVersion: number;
};

/** The schema rows of an install right after the target ran, from run 1. */
type TargetSchema = {
	/** File name of the target, for example `0002_copy_emails.sql`. */
	fileName: string;
	rows: SchemaRow[];
};

/**
 * Checks the migration files of a desktop project against the registry of built files.
 * No findings means a build may ship them. Answers the findings of the first run that has some.
 * Runs that take more than `deadlineMs` answer one `migration_dry_run_failed` finding.
 * Throws only when sql.js does not load, or on a broken internal rule. The build task then
 * reports `gate_unavailable`, and the host tool answers `failed`.
 */
export async function checkDesktopMigrations(
	files: DesktopMigrationFile[],
	released: ReleasedDesktopMigration[],
	/** Deadline of the three runs. Only the spec passes a shorter one, so its case stays fast. */
	deadlineMs = DRY_RUN_DEADLINE_MS,
): Promise<DesktopGateFinding[]> {
	const plan = planDesktopMigrations(files, released);
	if (plan.findings.length > 0) {
		return plan.findings;
	}
	const worker = new SqlJsWorkerClient(deadlineMs);
	try {
		return await runDryRuns(worker, plan.migrations);
	} catch (error: unknown) {
		if (!(error instanceof DeadlineError)) {
			throw error;
		}
		// The finding shows the deadline in seconds, as the agent rules in templates/desktop-app/CLAUDE.md do.
		return [
			desktopGateFinding(
				"migration_dry_run_failed",
				DESKTOP_MIGRATIONS_DIR,
				`The dry run stopped after ${deadlineMs / 1000} s. A statement runs too long, for example a join of many tables with no join condition. Join each table on a key column.`,
			),
		];
	} finally {
		await worker.close();
	}
}

// Runs 1, 2, and 3 inside the isolated worker thread (see the file header).
async function runDryRuns(
	worker: SqlJsWorkerClient,
	migrations: PlannedDesktopMigration[],
): Promise<DesktopGateFinding[]> {
	const newReplacements: NewReplacement[] = migrations.flatMap((file) =>
		!file.isReleased && file.replaces !== null
			? [{ file, targetVersion: file.replaces }]
			: [],
	);
	const upgrade = await runUpgradePath(worker, migrations, newReplacements);
	if (upgrade.findings.length > 0) {
		return upgrade.findings;
	}
	for (const replacement of newReplacements) {
		const target = upgrade.targetSchemas.get(replacement.targetVersion);
		// The plan checks that each target is a frozen plain file, and run 1 saves each one.
		if (target === undefined) {
			throw new Error(
				`Run 1 did not save the schema of target ${replacement.targetVersion}.`,
			);
		}
		const findings = await runReplacementPath(
			worker,
			migrations,
			replacement,
			target,
		);
		if (findings.length > 0) {
			return findings;
		}
	}
	return runNewInstall(worker, migrations);
}

// Run 1: an install that ran every frozen plain file, with saved rows, gets the new plain files.
// It also saves the schema rows after each target of a new replacement, for run 2.
async function runUpgradePath(
	worker: SqlJsWorkerClient,
	migrations: PlannedDesktopMigration[],
	newReplacements: NewReplacement[],
): Promise<{
	findings: DesktopGateFinding[];
	/** By target version. */
	targetSchemas: Map<number, TargetSchema>;
}> {
	const targetSchemas = new Map<number, TargetSchema>();
	const targets = new Set(
		newReplacements.map((replacement) => replacement.targetVersion),
	);
	const dbId = await worker.openDb();
	try {
		for (const migration of migrations) {
			if (!migration.isReleased || migration.replaces !== null) {
				continue;
			}
			const findings = await runMigration(worker, dbId, migration, {
				kind: "frozen",
			});
			if (findings.length > 0) {
				return { findings, targetSchemas };
			}
			if (targets.has(migration.version)) {
				targetSchemas.set(migration.version, {
					fileName: migration.fileName,
					rows: await readSchemaRows(worker, dbId),
				});
			}
		}
		const built = await readSchema(worker, dbId);
		if (built.findings.length > 0) {
			return { findings: built.findings, targetSchemas };
		}
		await addTestRows(worker, dbId);
		// The first file with a finding stops the run: later files often
		// depend on the statements that it skipped.
		for (const migration of migrations) {
			if (migration.isReleased || migration.replaces !== null) {
				continue;
			}
			const findings = await runMigration(worker, dbId, migration, {
				kind: "new",
				releasedSchema: built.schema,
			});
			if (findings.length > 0) {
				return { findings, targetSchemas };
			}
		}
		const current = await readSchema(worker, dbId);
		return {
			findings: [
				...current.findings,
				...findRemovedDesktopSchema(built.schema, current.schema),
			],
			targetSchemas,
		};
	} finally {
		await worker.closeDb(dbId);
	}
}

// Run 2: an install that did not run the target gets the replacement at the place of the target.
// The replacement must leave the same schema rows as the target, so later files work on both installs.
// The frozen files above the target do not run: on the same schema, their DDL gives the same result.
async function runReplacementPath(
	worker: SqlJsWorkerClient,
	migrations: PlannedDesktopMigration[],
	replacement: NewReplacement,
	target: TargetSchema,
): Promise<DesktopGateFinding[]> {
	const dbId = await worker.openDb();
	try {
		for (const migration of migrations) {
			if (
				!migration.isReleased ||
				migration.replaces !== null ||
				migration.version >= replacement.targetVersion
			) {
				continue;
			}
			const findings = await runMigration(worker, dbId, migration, {
				kind: "frozen",
			});
			if (findings.length > 0) {
				return findings;
			}
		}
		const atTarget = await readSchema(worker, dbId);
		if (atTarget.findings.length > 0) {
			return atTarget.findings;
		}
		await addTestRows(worker, dbId);
		const findings = await runMigration(worker, dbId, replacement.file, {
			kind: "replacement",
			releasedSchema: atTarget.schema,
		});
		if (findings.length > 0) {
			return findings;
		}
		const difference = findSchemaDifference(
			target,
			await readSchemaRows(worker, dbId),
		);
		return difference === null
			? []
			: [
					desktopGateFinding(
						"migration_replaces_schema_differs",
						`${DESKTOP_MIGRATIONS_DIR}/${replacement.file.fileName}`,
						difference,
					),
				];
	} finally {
		await worker.closeDb(dbId);
	}
}

// Run 3: a new install with no rows. Each plain file runs as its newest alternative, as in the shell.
async function runNewInstall(
	worker: SqlJsWorkerClient,
	migrations: PlannedDesktopMigration[],
): Promise<DesktopGateFinding[]> {
	// Version order, so a later replacement of the same target overwrites an older one.
	const newestAlternative = new Map<number, PlannedDesktopMigration>();
	for (const migration of migrations) {
		if (migration.replaces !== null) {
			newestAlternative.set(migration.replaces, migration);
		}
	}
	const dbId = await worker.openDb();
	try {
		for (const migration of migrations) {
			if (migration.replaces !== null) {
				continue;
			}
			const findings = await runMigration(
				worker,
				dbId,
				newestAlternative.get(migration.version) ?? migration,
				{ kind: "fresh" },
			);
			if (findings.length > 0) {
				return findings;
			}
		}
		return [];
	} finally {
		await worker.closeDb(dbId);
	}
}

// Runs one file in `mode` (see RunMode). A statement error ends the file with a finding.
async function runMigration(
	worker: SqlJsWorkerClient,
	dbId: number,
	migration: PlannedDesktopMigration,
	mode: RunMode,
): Promise<DesktopGateFinding[]> {
	const path = `${DESKTOP_MIGRATIONS_DIR}/${migration.fileName}`;
	const findings: DesktopGateFinding[] = [];
	const prefix =
		mode.kind === "fresh"
			? "On a new install: "
			: mode.kind === "frozen"
				? ""
				: "On the test rows: ";
	// A fix always names the first file, never a replacement of it.
	const suffix =
		mode.kind === "fresh" && migration.isReleased
			? ` New installs fail on this file. Call add_local_migration with replaces: ${migration.replaces ?? migration.version}. Copy its CREATE, ALTER, and DROP statements and fix the rest.`
			: "";
	let statementCount = 0;
	// After a refusal, this database differs from a real install. A later result is then noise.
	let isStopped = false;
	try {
		let current = await worker.beginMigration(dbId, migration.sql);
		if (!current.ok) {
			findings.push(
				desktopGateFinding(
					"migration_dry_run_failed",
					path,
					`${prefix}Statement 1: ${current.error}${suffix}`,
				),
			);
			return findings;
		}
		while (current.ok && !current.done) {
			const number = statementCount + 1;
			const text = current.sql ?? "";
			let action: "run" | "check" | "skip" = "skip";
			let checkSuffix = "";
			if (mode.kind === "frozen") {
				if (FROZEN_EXECUTED_WORDS.has(desktopMigrationFirstWord(text))) {
					action = "run";
				}
			} else if (mode.kind === "fresh") {
				// The new rules do not apply to an older file, but its checks do: the shell runs them.
				if (desktopMigrationFirstWord(text) === "select") {
					action = "check";
					checkSuffix = suffix;
				} else {
					action = "run";
				}
			} else {
				const kind = classifyDesktopMigrationStatement(text);
				let refusal = findDesktopMigrationRefusal(kind, mode.releasedSchema);
				// A replacement copies the ADD COLUMN text of its target, which passed the probe in its own build.
				if (
					refusal === null &&
					!isStopped &&
					kind.kind === "add_column" &&
					mode.kind === "new" &&
					mode.releasedSchema.has(kind.table)
				) {
					refusal = await probeAddColumn(worker, dbId, kind.table, text);
				}
				if (refusal === null && !isStopped) {
					if (kind.kind === "check") {
						action = "check";
					} else if (kind.kind === "insert" || kind.kind === "update") {
						refusal = await findSubProgramRefusal(worker, dbId, text);
						if (refusal === null) {
							action = "run";
						}
					} else {
						action = "run";
					}
				}
				if (refusal !== null) {
					findings.push(
						desktopGateFinding(
							"migration_statement_refused",
							path,
							`Statement ${number}: ${refusal}`,
						),
					);
					isStopped = true;
				}
			}

			const next = await worker.stepMigration(dbId, action);
			if (next.checkReason !== undefined && next.checkReason !== null) {
				findings.push(
					checkFinding(
						path,
						prefix,
						number,
						next.checkReason,
						text,
						checkSuffix,
					),
				);
			}
			if (!next.ok) {
				if (next.stage === "prepare") {
					statementCount = number;
				}
				// After a refusal, a prepare error only shows a statement that did not run.
				if (!isStopped) {
					findings.push(
						desktopGateFinding(
							"migration_dry_run_failed",
							path,
							`${prefix}Statement ${statementCount + 1}: ${next.error}${suffix}`,
						),
					);
				}
				return findings;
			}
			statementCount = number;
			current = next;
		}
	} finally {
		await worker.endMigration(dbId);
	}
	if (statementCount === 0) {
		return [
			desktopGateFinding(
				"migration_empty",
				path,
				"The file holds no SQL statement.",
			),
		];
	}
	// "CREATE TABLE temp.x" passes the token rules. The temp schema shows it.
	const temporaryObjects = (
		await worker.selectRows(dbId, "SELECT name FROM temp.sqlite_schema")
	).flat();
	if (temporaryObjects.length > 0) {
		findings.push(
			desktopGateFinding(
				"migration_statement_refused",
				path,
				`The file creates the temporary object ${temporaryObjects.join(", ")}. It disappears when the app closes.`,
			),
		);
	}
	return findings;
}

// The Rust shell cuts the check text at 200 characters too (db.rs run_file).
function checkFinding(
	path: string,
	prefix: string,
	number: number,
	reason: string,
	text: string,
	suffix: string,
): DesktopGateFinding {
	return desktopGateFinding(
		"migration_check_failed",
		path,
		`${prefix}Statement ${number} is a check that ${reason}: ${firstCharacters(text.trim(), 200)}${suffix}`,
	);
}

// OR IGNORE does not stop a trigger. An AFTER UPDATE trigger of an earlier build can rewrite
// every saved row (R05c), and a trigger body runs under the outer OR IGNORE (R05a).
// SQLite compiles each trigger and each foreign key action that a write can fire into a sub-program
// (opcode Program). It compiles one also when a WHEN clause or empty test rows stop it in the dry run.
// So this rule does not depend on the test rows.
async function findSubProgramRefusal(
	worker: SqlJsWorkerClient,
	dbId: number,
	text: string,
): Promise<string | null> {
	const rows = await worker.selectRows(dbId, `EXPLAIN ${text}`);
	const firesSubProgram = rows.some(([, opcode]) => opcode === "Program");
	return firesSubProgram
		? "This statement can fire a trigger or a foreign key action (ON UPDATE CASCADE, SET NULL, SET DEFAULT, or RESTRICT). A migration must not change rows through them. Drop each trigger of this table before the statement, and create it again after it with the same text. Do not update a key column that such a REFERENCES clause names."
		: null;
}

// Saved rows take the DEFAULT of the new column, and SQLite checks some ADD COLUMN rules
// only on a table with rows. A one-row table with the same name and no old constraints
// shows the result of every install with rows. A CHECK or a generated value that reads
// another column fails here with "no such column".
async function probeAddColumn(
	worker: SqlJsWorkerClient,
	dbId: number,
	table: string,
	statementSql: string,
): Promise<string | null> {
	const strictRows = await worker.selectRows(
		dbId,
		"SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ? COLLATE NOCASE",
		[table],
	);
	const isStrict = strictRows[0]?.[0] === "1";
	// `table` keeps its non-ASCII letters (lowerCaseAscii). SQLite folds only ASCII, so the statement finds this table.
	const probeError = await worker.probeAddColumn(
		`CREATE TABLE ${quoteName(table)} (wandit_probe ANY)${isStrict ? " STRICT" : ""}`,
		`INSERT INTO ${quoteName(table)} DEFAULT VALUES`,
		statementSql,
	);
	return probeError === null
		? null
		: `On a table with saved rows, this ADD COLUMN fails: ${probeError}. Give a NOT NULL column a literal DEFAULT, and let its CHECK read only the new column.`;
}

// Reads the tables and views of the main schema. A view that names a
// missing table fails here: SQLite checks a view only when it reads it.
async function readSchema(
	worker: SqlJsWorkerClient,
	dbId: number,
): Promise<{
	schema: DesktopSchema;
	findings: DesktopGateFinding[];
}> {
	const schema: DesktopSchema = new Map();
	const findings: DesktopGateFinding[] = [];
	const names = (
		await worker.selectRows(
			dbId,
			"SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite!_%' ESCAPE '!'",
		)
	).flat();
	for (const name of names) {
		try {
			const columns = (
				await worker.selectRows(dbId, "SELECT name FROM pragma_table_info(?)", [
					name,
				])
			).flat();
			// SQLite folds only ASCII case. So "Étapes" and "étapes" are two tables and get two keys.
			schema.set(lowerCaseAscii(name), new Set(columns.map(lowerCaseAscii)));
		} catch (error: unknown) {
			if (error instanceof DeadlineError) {
				throw error;
			}
			findings.push(
				desktopGateFinding(
					"migration_dry_run_failed",
					DESKTOP_MIGRATIONS_DIR,
					`The view ${name} fails: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}
	return { findings, schema };
}

// The rows of `read_schema` in backup.rs of the Rust shell. check_import compares them exactly,
// so the gate compares them with no normalization too (probe P06).
async function readSchemaRows(
	worker: SqlJsWorkerClient,
	dbId: number,
): Promise<SchemaRow[]> {
	const rows = await worker.selectRows(
		dbId,
		"SELECT type, name, tbl_name, sql IS NULL, coalesce(sql, '') FROM sqlite_schema ORDER BY type, name",
	);
	return rows.map(
		([type = "", name = "", tableName = "", isNull = "", sql = ""]) => ({
			name,
			sql: isNull === "1" ? null : sql,
			tableName,
			type,
		}),
	);
}

// Answers the finding text for the first schema row that differs, or null when both lists are equal.
// Rows match on all four fields.
function findSchemaDifference(
	target: TargetSchema,
	replacementRows: SchemaRow[],
): string | null {
	const targetFileName = target.fileName;
	const keyOf = (row: SchemaRow) =>
		JSON.stringify([row.type, row.name, row.tableName, row.sql]);
	const replacementKeys = new Set(replacementRows.map(keyOf));
	const missing = target.rows.find((row) => !replacementKeys.has(keyOf(row)));
	if (missing !== undefined) {
		// The compare is exact, so the agent must see the text to copy (probe R03).
		const expected = missing.sql ?? "(an automatic index of a UNIQUE rule)";
		return `After this file, the ${missing.type} ${missing.name} is missing or differs. Copy each CREATE, ALTER, and DROP statement of ${targetFileName} byte for byte. It makes this text: ${expected}`;
	}
	const targetKeys = new Set(target.rows.map(keyOf));
	const extra = replacementRows.find((row) => !targetKeys.has(keyOf(row)));
	if (extra !== undefined) {
		return `This file makes the ${extra.type} ${extra.name}, and ${targetFileName} does not. Copy each CREATE, ALTER, and DROP statement of ${targetFileName} byte for byte.`;
	}
	return null;
}

/** What a test row stores in a column. A STRICT table uses its exact type, else the affinity. */
type ValueKind = "integer" | "real" | "text" | "blob";

/** One column of a table of an earlier build, as the test rows read it. */
type TestColumn = {
	/** The column name as SQLite stores it. */
	name: string;
	kind: ValueKind;
	/** False when the column is NOT NULL. */
	isNullable: boolean;
	/** True for a PRIMARY KEY column. */
	isKey: boolean;
	/** True when the column has a DEFAULT. The presence rows leave it out. */
	hasDefault: boolean;
	/** Single-quoted SQL literals of the column definition, else of the table constraints. */
	candidates: string[];
};

const NORMAL_VALUES: Record<ValueKind, string> = {
	blob: "x'61'",
	integer: "1",
	real: "1.5",
	text: "'a'",
};

const NEGATIVE_VALUES: Record<ValueKind, string> = {
	blob: "x'2d31'",
	integer: "-1",
	real: "-1.5",
	text: "'-1'",
};

// Puts up to 15 hostile rows in each table of an earlier build, because installed apps
// have rows there. Every insert is OR IGNORE, so a table rule never stops the dry run.
// Rows 1 to 6 fill every column. Row 1 holds normal values. Row 2 is a copy of row 1, except the keys.
// Row 3 holds NULL in the nullable columns. Row 4 holds empty values. Row 5 holds negative values.
// Row 6 holds the malformed JSON '{' in the text columns.
// Rows 7 to 15 fill only the columns without a default. So a CHECK on a defaulted column sees a value that the app saves.
// Rows 8 to 15 cycle through the literals of each text column. So an enum CHECK without a default passes.
// The function drops the triggers before the inserts and creates them again after the inserts.
// Foreign keys are off, because imported files can hold rows with a missing parent.
// LIMIT: a table stays empty when its CHECK needs a value that no literal gives. Examples: CHECK (length(code) = 3), a CHECK that ties two columns, a table CHECK that refuses NULL. The rows hold one malformed JSON text, not every value that breaks an index expression (abs() of the smallest integer). Upgrade: solve each CHECK for a value.
async function addTestRows(
	worker: SqlJsWorkerClient,
	dbId: number,
): Promise<void> {
	// SQLite fires the triggers of one event in an order that follows their creation order.
	// The same order keeps the behavior of a real install.
	const triggers = await worker.selectRows(
		dbId,
		"SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY rowid",
	);
	for (const [name = ""] of triggers) {
		await worker.run(dbId, `DROP TRIGGER ${quoteName(name)}`);
	}
	await worker.run(dbId, "PRAGMA foreign_keys = OFF");
	const tables = (
		await worker.selectRows(
			dbId,
			"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'",
		)
	).flat();
	for (const table of tables) {
		await insertTestRows(worker, dbId, table);
	}
	await worker.run(dbId, "PRAGMA foreign_keys = ON");
	for (const [, statement = ""] of triggers) {
		await worker.run(dbId, statement);
	}
}

async function insertTestRows(
	worker: SqlJsWorkerClient,
	dbId: number,
	table: string,
): Promise<void> {
	const strictRows = await worker.selectRows(
		dbId,
		"SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?",
		[table],
	);
	const isStrict = strictRows[0]?.[0] === "1";
	const tableSqlRows = await worker.selectRows(
		dbId,
		"SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
		[table],
	);
	const tableSql = tableSqlRows[0]?.[0] ?? "";
	const literals = literalsByColumn(tableSql);
	// `hidden = 0` leaves out generated columns. `dflt_value IS NULL` keeps a NULL default apart from no default.
	const columnRows = await worker.selectRows(
		dbId,
		'SELECT name, type, "notnull", pk, dflt_value IS NULL FROM pragma_table_xinfo(?) WHERE hidden = 0',
		[table],
	);
	const columns: TestColumn[] = columnRows.map(
		([name = "", type = "", notNull = "", pk = "", hasNoDefault = ""]) => {
			const kind = valueKindOf(type, isStrict);
			const own = literals.byColumn.get(name.toLowerCase()) ?? [];
			return {
				candidates: own.length > 0 ? own : literals.tableLiterals,
				hasDefault: hasNoDefault !== "1",
				isKey: pk !== "0",
				isNullable: notNull === "0",
				kind,
				name,
			};
		},
	);
	const statements: string[] = [];
	// Rows 1 to 6 (see addTestRows).
	for (let row = 1; row <= 6; row += 1) {
		statements.push(
			buildTestRowInsert(
				table,
				columns.map((column) => [
					column.name,
					keyedRowValue(row, column, isStrict),
				]),
			),
		);
	}
	const withoutDefault = columns.filter((column) => !column.hasDefault);
	// Row 7: the row 1 values in the columns without a default.
	statements.push(
		buildTestRowInsert(
			table,
			withoutDefault.map((column) => [
				column.name,
				column.isKey ? keyValue(column.kind, 7) : NORMAL_VALUES[column.kind],
			]),
		),
	);
	const hasLiteralColumn = withoutDefault.some(
		(column) =>
			column.kind === "text" && !column.isKey && column.candidates.length > 0,
	);
	if (hasLiteralColumn) {
		for (let cycle = 1; cycle <= TEST_ROW_LITERAL_ROWS; cycle += 1) {
			// Rows 8 to 15 follow row 7.
			const row = 7 + cycle;
			statements.push(
				buildTestRowInsert(
					table,
					withoutDefault.map((column) => [
						column.name,
						literalRowValue(row, cycle, column),
					]),
				),
			);
		}
	}
	await worker.runBatchIgnoreErrors(dbId, statements);
}

// One INSERT OR IGNORE of [column name, SQL literal] pairs. No pair gives DEFAULT VALUES.
function buildTestRowInsert(table: string, values: [string, string][]): string {
	return values.length === 0
		? `INSERT OR IGNORE INTO ${quoteName(table)} DEFAULT VALUES`
		: `INSERT OR IGNORE INTO ${quoteName(table)} (${values.map(([name]) => quoteName(name)).join(", ")}) VALUES (${values.map(([, value]) => value).join(", ")})`;
}

// The value of rows 1 to 6. The first rule that fits wins.
function keyedRowValue(
	row: number,
	column: TestColumn,
	isStrict: boolean,
): string {
	// An INTEGER PRIMARY KEY then gets a new rowid.
	if (row === 3 && column.isNullable) {
		return "NULL";
	}
	if (column.isKey) {
		return keyValue(column.kind, row);
	}
	if (row === 4) {
		if (column.kind === "text") {
			return "''";
		}
		if (column.kind === "blob") {
			return "x''";
		}
		// An empty form field saves '' also in a number column, but a STRICT table refuses it.
		if (!isStrict) {
			return "''";
		}
		return column.kind === "integer" ? "0" : "0.0";
	}
	if (row === 5) {
		return NEGATIVE_VALUES[column.kind];
	}
	if (row === 6 && column.kind === "text") {
		return "'{'";
	}
	return NORMAL_VALUES[column.kind];
}

// The value of rows 8 to 15. `cycle` is 1 to 8 and picks the literal of a text column.
function literalRowValue(
	row: number,
	cycle: number,
	column: TestColumn,
): string {
	if (column.isKey) {
		return keyValue(column.kind, row);
	}
	if (column.kind !== "text" || column.candidates.length === 0) {
		return NORMAL_VALUES[column.kind];
	}
	return column.candidates[(cycle - 1) % column.candidates.length] ?? "'a'";
}

// Apps often key rows with crypto.randomUUID() and CHECK (length(id) = 36). A short key such
// as 'k1' breaks that CHECK, and the table stays empty. The last group of a UUID has 12 digits.
function keyValue(kind: ValueKind, row: number): string {
	const uuid = `'00000000-0000-4000-8000-${String(row).padStart(12, "0")}'`;
	if (kind === "integer" || kind === "real") {
		return String(row);
	}
	return kind === "blob" ? `CAST(${uuid} AS BLOB)` : uuid;
}

// A STRICT table stores its exact type. Other tables follow the SQLite affinity rules, in order
// (sqlite.org/datatype3.html, 3.1). A BLOB or empty type stores text that the app saves as text.
function valueKindOf(declaredType: string, isStrict: boolean): ValueKind {
	const type = declaredType.toUpperCase();
	if (isStrict) {
		if (type === "INT" || type === "INTEGER") {
			return "integer";
		}
		if (type === "REAL") {
			return "real";
		}
		return type === "BLOB" ? "blob" : "text";
	}
	if (type.includes("INT")) {
		return "integer";
	}
	if (
		type.includes("CHAR") ||
		type.includes("CLOB") ||
		type.includes("TEXT") ||
		type === "" ||
		type.includes("BLOB")
	) {
		return "text";
	}
	if (type.includes("REAL") || type.includes("FLOA") || type.includes("DOUB")) {
		return "real";
	}
	return "integer";
}

// Quoted texts, comments, and the three symbols that split a column list. Quotes and comments
// never split a part (prototype probes-review/r08-column-literals.cjs).
const TABLE_TEXT_TOKEN_PATTERN =
	/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[(),]/g;

// The first token of a part: a quoted or bare column name, or a table constraint word.
const PART_NAME_PATTERN =
	/^(?:"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([A-Za-z_\u0080-￿][\w$\u0080-￿]*))/;

// Spaces and comments before the first token of a part.
const LEADING_SPACE_AND_COMMENTS = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/;

const TABLE_CONSTRAINT_WORDS = new Set([
	"constraint",
	"check",
	"primary",
	"unique",
	"foreign",
]);

// Reads the single-quoted literals of each column definition, by lowercase column name, and
// the literals of the table constraints. A column without its own literal uses the second list.
function literalsByColumn(tableSql: string): {
	byColumn: Map<string, string[]>;
	tableLiterals: string[];
} {
	const byColumn = new Map<string, string[]>();
	const tableLiterals: string[] = [];
	for (const part of splitColumnList(tableSql)) {
		const body = part.text.replace(LEADING_SPACE_AND_COMMENTS, "");
		const first = PART_NAME_PATTERN.exec(body);
		const bareWord = first?.[4]?.toLowerCase();
		if (bareWord !== undefined && TABLE_CONSTRAINT_WORDS.has(bareWord)) {
			tableLiterals.push(...part.literals);
			continue;
		}
		const quoted =
			first?.[1]?.replaceAll('""', '"') ??
			first?.[2]?.replaceAll("``", "`") ??
			first?.[3];
		byColumn.set((quoted ?? bareWord ?? "").toLowerCase(), part.literals);
	}
	return { byColumn, tableLiterals };
}

// Splits the column list of a CREATE TABLE text at the commas of parenthesis depth 1.
// Answers each part with the single-quoted literals inside it, also at a deeper depth.
function splitColumnList(
	tableSql: string,
): { text: string; literals: string[] }[] {
	const parts: { text: string; literals: string[] }[] = [];
	let depth = 0;
	let start = -1;
	let literals: string[] = [];
	for (const match of tableSql.matchAll(TABLE_TEXT_TOKEN_PATTERN)) {
		const token = match[0];
		if (token === "(") {
			depth += 1;
			if (depth === 1) {
				start = match.index + 1;
			}
		} else if (token === ")") {
			if (depth === 1) {
				parts.push({ literals, text: tableSql.slice(start, match.index) });
				literals = [];
			}
			depth -= 1;
		} else if (token === "," && depth === 1) {
			parts.push({ literals, text: tableSql.slice(start, match.index) });
			literals = [];
			start = match.index + 1;
		} else if (token.startsWith("'") && depth >= 1) {
			literals.push(token);
		}
	}
	return parts;
}

// Cuts on code points, so a cut never leaves half of a surrogate pair in a finding.
function firstCharacters(text: string, count: number): string {
	return Array.from(text).slice(0, count).join("");
}

function quoteName(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}
