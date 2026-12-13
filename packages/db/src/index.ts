// Database entrypoint for `@wandit/db`.
//
// Drizzle wraps a Postgres pool and gives typed query helpers. API and worker
// both use this package to talk to the same database.
import { env } from "@wandit/env/server";

// Re-export common Drizzle SQL helpers for repositories.
// DrizzleQueryError wraps every failed query. The AI error classifier spec builds a real one.
export {
	and,
	asc,
	DrizzleQueryError,
	desc,
	eq,
	gt,
	gte,
	ilike,
	inArray,
	isNull,
	lt,
	lte,
	ne,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
// PgDialect compiles bare SQL in repository specs. QueryBuilder builds a
// whole select without a database in repository specs. getTableConfig reads
// index metadata in schema specs. alias joins one table twice in one query.
// Consumers do not depend on drizzle-orm directly.
export {
	alias,
	getTableConfig,
	PgDialect,
	QueryBuilder,
} from "drizzle-orm/pg-core";

import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool, type PoolConfig } from "pg";

import * as schema from "./schema";

/** Pool options a caller can override on `createDb`. Defaults bound connect, idle, and query waits. */
export type DbPoolOptions = Pick<
	PoolConfig,
	"connectionTimeoutMillis" | "idleTimeoutMillis" | "max" | "statement_timeout"
>;

// 5 s connect wait so a saturated pool fails fast instead of hanging requests.
const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;
// 30 s idle close so unused sockets return to Postgres promptly.
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
// 15 s statement cap so a stalled query cannot pin a pool slot forever.
const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;

// For session-scoped locks that must not pin a pooled connection.
export function createDedicatedClient(): Client {
	return new Client({ connectionString: env.DATABASE_URL });
}

/**
 * Creates a typed Drizzle client around a node-postgres pool.
 * Uses fail-fast connect, idle, and statement timeouts unless overridden in `options`.
 */
export function createDb(options: DbPoolOptions = {}) {
	// Each call creates a new pool. Do not call this repeatedly in hot paths.
	const pool = new Pool({
		connectionString: env.DATABASE_URL,
		connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
		idleTimeoutMillis: DEFAULT_IDLE_TIMEOUT_MS,
		statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
		...options,
	});

	// Idle clients can fail asynchronously; logging the pool event prevents an
	// unhandled EventEmitter error from crashing API, worker, or task processes.
	pool.on("error", (error) => {
		console.error("PostgreSQL pool error", error);
	});

	// Drizzle uses the schema so queries know table/column names.
	return drizzle(pool, { schema });
}

// Convenience singleton for code that does not ask Nest to pass the DB in.
export const db = createDb();

/** U+0000. Postgres `text` and `jsonb` refuse this character in a string. */
const NUL = "\u0000";

/**
 * Copies a JSON value without U+0000 in its strings and keys. All other data stays the same.
 * Repositories call it before they write agent or tool output: a sandbox command can print NUL.
 * The copy is what a `jsonb` column stores: a JSON round trip, as in a normal write.
 */
export function stripNulCharacters<
	T extends Record<string, unknown> | readonly unknown[],
>(value: T): T {
	// SAFETY: the callers pass plain JSON data. The reviver keeps each key and value type and only removes U+0000.
	return JSON.parse(JSON.stringify(value), (_key, entry: unknown) => {
		if (typeof entry === "string") {
			return entry.replaceAll(NUL, "");
		}
		// JSON.parse revives the children first, so only the keys of this object still need the fix.
		if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
			return Object.fromEntries(
				Object.entries(entry).map(([key, child]) => [
					key.replaceAll(NUL, ""),
					child,
				]),
			);
		}
		return entry;
	}) as T;
}
