/**
 * Bills the hosting of V2 Supabase backends per UTC day (founder rule F2):
 * compute minutes of the row clock, storage, Edge Function calls, and new
 * auth users, in one idempotent `backend_hosting` event per window.
 * `backend-pause-sweep.runtime.ts` calls it. It calls `SupabaseManagementClient`,
 * `MeteringService.recordPostpaidUsage`, and `AppBackendsRepository.advanceHostingCursor`.
 */
import {
	backendUsageRowSchema,
	cloudCountRowSchema,
	VENDOR_MARKUP_PERCENT,
	vendorCostToCentiCredits,
} from "@wandit/contracts";
import { getErrorMessage } from "@wandit/observability/error";

import {
	BACKEND_COMPUTE_USD_MICROS_PER_MINUTE,
	type BackendHostingUsage,
	type BackendHostingWindow,
	backendHostingKey,
	HOSTING_WINDOWS_PER_RUN,
	hostingCloseTime,
	hostingCostUsdMicros,
	newAuthUsers,
	nextHostingWindow,
} from "../modules/app-builder/domain/backend-hosting";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import type {
	AppBackendsRepository,
	BackendLifecycleRow,
} from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import {
	type BackendRef,
	isSupabaseProjectInactive,
	type SupabaseManagementClient,
} from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import type { MeteringService } from "../modules/metering/application/services/metering.service";

// Accepted platform costs and precision ceilings of the meter (supabase D3, D7).
// LIMIT: egress and log volume have no data source in the Management API; the platform pays them. Upgrade: a per-project usage export from Supabase.
// LIMIT: time in creating, restoring, error, and after a project delete is not billed; the platform pays at most one day per event. Upgrade: an hourly sweep.
// LIMIT: a project move bills the new payer for the open day. Upgrade: close the window in the move transaction.
// LIMIT: one rate (Nano). The meter does not read the project size, so a Micro or larger project bills at the Nano rate.
// A project made before go-live is Micro (the old default). A deploy step changes each one to Nano. Upgrade: a rate per contracted size.

/**
 * 30 min. The sweep task stops at `maxDuration` 3600 s, and the idle pause and
 * grace delete steps after the meter need the rest. A late bill costs
 * nothing, because the cursor keeps the time. A late pause costs money.
 */
const METER_BUDGET_MS = 30 * 60_000;

// Storage bytes and the auth users of the current UTC month, in one
// read-only statement. Each value is cast to float8, so it stays a JSON number.
// LIMIT: auth users come from last_sign_in_at and live sessions; a session deleted after a refresh is not counted. Upgrade: usage export.
// UNVERIFIED: `auth.sessions.refreshed_at` is a column of the GoTrue schema
// of every Supabase project.
const USAGE_SQL = `select
  (pg_database_size(current_database())
    + coalesce((select sum((metadata->>'size')::bigint) from storage.objects), 0))::float8 as storage_bytes,
  (select count(*) from (
    select id from auth.users where last_sign_in_at >= date_trunc('month', now(), 'UTC')
    union
    select user_id from auth.sessions where coalesce(refreshed_at, created_at) >= date_trunc('month', now(), 'UTC')
  ) active)::float8 as active_users`;

// The Edge Function calls inside the window that `queryLogs` sets.
const FUNCTION_CALLS_SQL =
	"select count() as count from logs where source = 'function_edge_logs'";

/** The slice of the sweep deps the meter uses; the spec fakes it. */
export type BackendHostingMeterDeps = {
	/** Moves the hosting cursor after each debit. */
	backends: Pick<AppBackendsRepository, "advanceHostingCursor">;
	/** The worker Management API client: status and usage reads of a running backend. */
	client: Pick<
		SupabaseManagementClient,
		"getProject" | "listFunctions" | "queryLogs" | "runQuery"
	>;
	/** Writes the usage event and the debit of each window. */
	metering: Pick<MeteringService, "recordPostpaidUsage">;
	/** `Sentry.logger` in production; every field value is a string. */
	logger: SandboxLogger;
	/** The clock of the run; production passes `() => new Date()`. */
	now: () => Date;
};

/** Outcome of one meter step; the sweep copies the counters into its result. */
export type BackendHostingMeterResult = {
	/** Usage events this step wrote with a debit; a replayed key does not count. */
	billed: number;
	/** Rows whose hosting closed: the cursor moved to null. */
	closed: number;
	/** Rows whose debit or cursor write threw; the next run bills the same windows. */
	failed: number;
	/** Rows the step did not reach in its time budget; the next run bills them. */
	left: number;
	/** The cursor after the step, by `projectId`, of each row the step finished. */
	cursors: Map<string, Date | null>;
};

// A row with a cursor; only such a row has time to bill.
type MeteredRow = BackendLifecycleRow & { computeBilledThrough: Date };

// The answer of the usage SQL, rounded to whole numbers.
type DatabaseUsage = { storageBytes: number; activeUsers: number };

// The usage reads of one call that every window of the call shares.
type CallUsage = {
	/** Storage bytes and month-to-date auth users; null when the SQL read was skipped or failed. */
	database: DatabaseUsage | null;
	/** True when the project has an Edge Function; null when skipped or failed. */
	hasFunctions: boolean | null;
	/** True when the live Supabase project is paused, inactive, or scaled to zero. */
	inactive: boolean;
};

// No reads for a closing window.
// LIMIT: a closing window (pause, delete) bills compute only. Upgrade: read the usage before the pause.
const COMPUTE_ONLY: BackendHostingUsage = {
	functionCalls: null,
	newAuthUsers: null,
	storageBytes: null,
};

/**
 * Bills every row that has a cursor, oldest cursor first, until the time
 * budget ends. A row that throws logs and keeps its cursor, and the loop
 * continues with the next row.
 */
export async function runBackendHostingMeter(
	deps: BackendHostingMeterDeps,
	rows: readonly BackendLifecycleRow[],
): Promise<BackendHostingMeterResult> {
	const result: BackendHostingMeterResult = {
		billed: 0,
		closed: 0,
		cursors: new Map(),
		failed: 0,
		left: 0,
	};
	const metered = rows
		.flatMap((row): MeteredRow[] =>
			row.computeBilledThrough === null
				? []
				: [{ ...row, computeBilledThrough: row.computeBilledThrough }],
		)
		.sort(
			(first, second) =>
				first.computeBilledThrough.getTime() -
				second.computeBilledThrough.getTime(),
		);
	const startMs = deps.now().getTime();
	// LIMIT: one run reads the usage of each active backend in sequence, about 500 backends in the budget. Upgrade: one child task per backend.
	// LIMIT: the budget starts at the meter, and the loop checks it only between rows. Slow earlier steps or one slow row can reach maxDuration. Upgrade: one child task per backend.
	for (const [index, row] of metered.entries()) {
		if (deps.now().getTime() - startMs > METER_BUDGET_MS) {
			result.left = metered.length - index;
			deps.logger.warn("backend.hosting.budget-reached", {
				left: String(result.left),
			});
			break;
		}
		try {
			const outcome = await billBackendHosting(
				deps,
				row,
				hostingCloseTime(row),
			);
			result.billed += outcome.events;
			if (outcome.cursor === null) {
				result.closed += 1;
			}
			result.cursors.set(row.projectId, outcome.cursor);
		} catch (error) {
			result.failed += 1;
			deps.logger.error("backend.hosting.debit-failed", {
				error: getErrorMessage(error),
				projectId: row.projectId,
				ref: row.ref,
			});
		}
	}
	return result;
}

// Bills at most HOSTING_WINDOWS_PER_RUN windows of one row. Each window is one
// debit and one cursor move, so a throw keeps every window before it.
async function billBackendHosting(
	deps: BackendHostingMeterDeps,
	row: MeteredRow,
	/** From `hostingCloseTime`; null while the backend runs. */
	closeTime: Date | null,
): Promise<{ cursor: Date | null; events: number }> {
	const scope: BackendRef = { projectId: row.projectId, ref: row.ref };
	// The SQL counts the users of the current UTC month, so the month value is the month of the run.
	// LIMIT: users first active after the last run of a month are not billed. Upgrade: usage export.
	const month = deps.now().toISOString().slice(0, 7);
	let mau = { mauBilled: row.mauBilled, mauMonth: row.mauMonth };
	let cursor: Date | null = row.computeBilledThrough;
	let events = 0;
	let callUsage: CallUsage | null = null;
	for (
		let count = 0;
		count < HOSTING_WINDOWS_PER_RUN && cursor !== null;
		count += 1
	) {
		const window = nextHostingWindow(cursor, closeTime, deps.now());
		if (window === null) {
			break;
		}
		let usage = COMPUTE_ONLY;
		let mauAfter: { month: string; billed: number } | null = null;
		let billableMinutes = window.minutes;
		if (closeTime === null) {
			callUsage ??= await readCallUsage(deps, scope);
			if (callUsage.inactive) {
				// Scale-to-zero protection: never bill compute for an inactive or paused project.
				billableMinutes = 0;
			} else {
				const users = callUsage.database?.activeUsers ?? null;
				usage = {
					functionCalls: await countFunctionCalls(
						deps,
						scope,
						window,
						callUsage.hasFunctions,
					),
					newAuthUsers: users === null ? null : newAuthUsers(mau, month, users),
					storageBytes: callUsage.database?.storageBytes ?? null,
				};
				// The billed count never goes down: a lower read bills 0 new users.
				// With no billed month, the read is the baseline (see `newAuthUsers`).
				mauAfter =
					users === null
						? null
						: {
								billed: Math.max(
									users,
									mau.mauMonth === month ? mau.mauBilled : 0,
								),
								month,
							};
			}
		}
		const cost = hostingCostUsdMicros(billableMinutes, usage);
		const credits = vendorCostToCentiCredits(cost.totalUsdMicros);
		// `recordPostpaidUsage` refuses 0 credits. An empty window or an inactive
		// scaled-to-zero period costs 0 and only advances the cursor.
		if (credits > 0) {
			const windowStart = window.start.toISOString();
			const { replayed } = await deps.metering.recordPostpaidUsage(
				"backend_hosting",
				{ actorUserId: row.userId, organizationId: row.organizationId },
				{
					attemptRef: row.ref,
					credits,
					evidence: {
						chargedUsdMicros: cost.totalUsdMicros,
						costSource: "wandit_backend_clock",
						costStatus: "contract_rate",
						customerBillable: true,
						idempotencyKey: `supabase:${row.ref}:${windowStart}`,
						providerRequestId: row.ref,
						rateUsdMicrosPerUnit: BACKEND_COMPUTE_USD_MICROS_PER_MINUTE,
						transport: "supabase",
						unitKind: "backend_minute",
						units: billableMinutes,
					},
					idempotencyKey: backendHostingKey(row.ref, window.start),
					model: "nano",
					projectId: row.projectId,
					snapshot: {
						authUsdMicros: cost.authUsdMicros,
						computeUsdMicros: cost.computeUsdMicros,
						costUsdMicros: cost.totalUsdMicros,
						functionCalls: usage.functionCalls,
						functionsUsdMicros: cost.functionsUsdMicros,
						markupPercent: VENDOR_MARKUP_PERCENT,
						minutes: billableMinutes,
						newAuthUsers: usage.newAuthUsers,
						operation: "backend_hosting",
						storageBytes: usage.storageBytes,
						storageUsdMicros: cost.storageUsdMicros,
						windowEnd: window.end.toISOString(),
						windowStart,
					},
					vendorRefs: { supabaseProjectRef: row.ref },
				},
			);
			if (!replayed) {
				events += 1;
			}
		}
		const to = window.closes ? null : window.end;
		if (
			!(await deps.backends.advanceHostingCursor(
				row.projectId,
				window.start,
				to,
				mauAfter,
			))
		) {
			// A restore or a second writer moved the cursor; the next run reads it again.
			deps.logger.warn("backend.hosting.row-moved", {
				projectId: row.projectId,
				ref: row.ref,
			});
			break;
		}
		cursor = to;
		if (mauAfter !== null) {
			mau = { mauBilled: mauAfter.billed, mauMonth: mauAfter.month };
		}
	}
	return { cursor, events };
}

// Checks live project status before reading usage so USAGE_SQL never wakes a scaled-to-zero project.
async function readCallUsage(
	deps: BackendHostingMeterDeps,
	scope: BackendRef,
): Promise<CallUsage> {
	const status = await readOrNull(deps, scope, "status", async () => {
		const project = await deps.client.getProject(scope);
		return project.status;
	});
	// If status is unreadable, skip USAGE_SQL so metering never wakes a paused project.
	if (status === null) {
		return { database: null, hasFunctions: null, inactive: false };
	}
	if (isSupabaseProjectInactive(status)) {
		deps.logger.info("backend.hosting.project-inactive", {
			projectId: scope.projectId,
			ref: scope.ref,
			status,
		});
		return { database: null, hasFunctions: null, inactive: true };
	}
	const database = await readOrNull(deps, scope, "database", async () => {
		const [usageRow] = await deps.client.runQuery(scope, {
			readOnly: true,
			rowSchema: backendUsageRowSchema,
			sql: USAGE_SQL,
		});
		if (usageRow === undefined) {
			throw new Error("The usage query answered no row");
		}
		// float8 values; the cost math takes whole numbers.
		return {
			activeUsers: Math.round(usageRow.active_users),
			storageBytes: Math.round(usageRow.storage_bytes),
		};
	});
	const hasFunctions = await readOrNull(
		deps,
		scope,
		"functions",
		async () => (await deps.client.listFunctions(scope)).length > 0,
	);
	return { database, hasFunctions, inactive: false };
}

// The Edge Function calls of one window. A project with no function skips
// the logs call, because each logs count costs the platform money.
// LIMIT: each logs count is billed to the platform at 0.005 USD per GB scanned. Upgrade: usage export.
async function countFunctionCalls(
	deps: BackendHostingMeterDeps,
	scope: BackendRef,
	window: BackendHostingWindow,
	/** From `readCallUsage`; null when the function list read failed. */
	hasFunctions: boolean | null,
): Promise<number | null> {
	if (hasFunctions !== true) {
		return hasFunctions === false ? 0 : null;
	}
	return readOrNull(deps, scope, "logs", async () => {
		const [counted] = await deps.client.queryLogs(scope, {
			endIso: window.end.toISOString(),
			rowSchema: cloudCountRowSchema,
			sql: FUNCTION_CALLS_SQL,
			startIso: window.start.toISOString(),
		});
		return Math.round(counted?.count ?? 0);
	});
}

// A failed usage read logs and gives null, so the window still bills compute.
// LIMIT: a failed usage read bills compute only; the function calls of that window are never billed. Upgrade: a usage cursor per backend.
async function readOrNull<
	TValue extends DatabaseUsage | number | boolean | string,
>(
	deps: BackendHostingMeterDeps,
	scope: BackendRef,
	/** Which read failed, for the warn line. */
	usage: "database" | "functions" | "logs" | "status",
	read: () => Promise<TValue>,
): Promise<TValue | null> {
	try {
		return await read();
	} catch (error) {
		deps.logger.warn("backend.hosting.usage-read-failed", {
			error: getErrorMessage(error),
			projectId: scope.projectId,
			ref: scope.ref,
			usage,
		});
		return null;
	}
}
