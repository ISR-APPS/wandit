/**
 * Backend pause sweep runtime (WANDIT-184, D3): ends stale and stuck restores
 * and creates, stops the project of a failed (`error`) or deleted backend,
 * bills the hosting, pauses idle backends and the backends of a payer with no
 * credits, and deletes the projects of deleted apps after the grace window.
 * `backend-pause-sweep.task.ts` calls `createBackendPauseSweepRuntime`; the spec calls
 * `runBackendPauseSweep` on fakes. It calls the `app_backends` and `project_secrets`
 * repositories, `SupabaseManagementClient`, `AuditEventsRepository`, `CreditsService`, the hosting meter,
 * and `instanceSizeFromEnv`.
 */
import type {
	SupabaseInstanceSize,
	SupabaseProjectStatus,
} from "@wandit/contracts";
import type { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import {
	BACKEND_DEFAULTS,
	type BackendLifecycleWindows,
	errorBackendAction,
	selectBackendsToDelete,
	selectBackendsToPause,
	selectOrphanedBackends,
	stuckCreatingCutoff,
	stuckRestoreCutoff,
} from "../modules/app-builder/domain/backend-lifecycle";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import {
	AppBackendsRepository,
	type BackendLifecycleRow,
	type BackendPauseReason,
} from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import { AuditEventsRepository } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { ProjectSecretsRepository } from "../modules/app-builder/infrastructure/persistence/project-secrets.repository";
import {
	projectStatusOrRemoved,
	type SupabaseManagementClient,
	supabaseWorkerClientFromEnv,
} from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import { CreditsService } from "../modules/credits/application/services/credits.service";
import {
	creditOwnerKey,
	subjectPayer,
} from "../modules/credits/domain/credit-owner";
import { CreditsRepository } from "../modules/credits/infrastructure/persistence/credits.repository";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import { runBackendHostingMeter } from "./backend-hosting-meter";
import { createTriggerMetering } from "./metering.runtime";
import { instanceSizeFromEnv } from "./provision-backend.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

// Only these Trigger environments own their database and run every step.
// DEVELOPMENT runs a part of the steps (see `runBackendPauseSweep`); PREVIEW runs none.
const SWEEP_ENVIRONMENTS = new Set(["PRODUCTION", "STAGING"]);

/** The slice of the sweep the spec fakes. */
export type BackendPauseSweepDeps = {
	/** Reads the candidates and writes every state change of the row. */
	backends: Pick<
		AppBackendsRepository,
		| "advanceHostingCursor"
		| "findByProjectId"
		| "listLifecycleCandidates"
		| "markCreatingTimedOut"
		| "markDeleted"
		| "markDeleting"
		| "markDeletingProjectStopped"
		| "markErrorProjectStopped"
		| "markPaused"
		| "markRestoreFailed"
		| "markRestoreTimedOut"
		| "markRestored"
	>;
	/** The worker Management API client; null when a Supabase platform env value is unset. */
	client: Pick<
		SupabaseManagementClient,
		| "deleteProject"
		| "getProject"
		| "listFunctions"
		| "pauseProject"
		| "queryLogs"
		| "restoreProject"
		| "runQuery"
	> | null;
	/** Writes the `backend_hosting` usage event and the debit of each billed window. */
	metering: Pick<MeteringService, "recordPostpaidUsage">;
	/** Settled balance of a payer, in centi-credits: in-flight holds are added back. */
	credits: Pick<CreditsService, "getSettledBalance">;
	/**
	 * True when `GENERATION_BILLING_MODE` is "off". Then the hosting meter, the
	 * no-credits pause, and the hosting close at a pause do not run.
	 */
	billingDisabled: boolean;
	/** From `instanceSizeFromEnv`: null for Nano, unset, or invalid. The meter bills every size at the Nano rate. */
	instanceSize: SupabaseInstanceSize | null;
	/** Deletes the secret values of a deleted project before its Supabase delete. */
	projectSecrets: Pick<ProjectSecretsRepository, "deleteAllForProject">;
	/** Writes the `backend.paused` and `backend.deleted` audit rows. */
	auditEvents: Pick<AuditEventsRepository, "insert">;
	/** `Sentry.logger` in production; every field value is a string. */
	logger: SandboxLogger;
	/** `ctx.environment.type` of the run: PRODUCTION, STAGING, PREVIEW, or DEVELOPMENT. */
	environmentType: string;
	/** The windows of this run: `BACKEND_DEFAULTS` with the env overrides. */
	windows: BackendLifecycleWindows;
	/** The clock of the run; production passes `() => new Date()`. */
	now: () => Date;
};

/** Outcome of one sweep run; flat counters for the completion log line. */
export type BackendPauseSweepResult = {
	/**
	 * Why the run did nothing: "environment" outside PRODUCTION, STAGING, and
	 * DEVELOPMENT, "unconfigured" without the Supabase platform env values. Null when it ran.
	 */
	skipped: "environment" | "unconfigured" | null;
	/** Rows the candidate query answered. */
	scanned: number;
	/** Backends of deleted projects that this run moved to `deleting`. */
	orphaned: number;
	/** Orphaned backends whose move or pause threw. */
	orphanFailed: number;
	/** `restoring` rows that Supabase reports healthy; the row is `active` again. */
	restored: number;
	/** `restoring` rows that Supabase reports `RESTORE_FAILED` or `REMOVED`; the row is `error`. */
	restoreFailed: number;
	/** `restoring` rows older than the restore timeout that Supabase never brought up; the row is `error`. */
	restoreTimedOut: number;
	/** `restoring` rows whose status read or row write threw. */
	restoreCheckFailed: number;
	/** `creating` rows with no write for 30 minutes; the row is `error`. */
	creatingTimedOut: number;
	/** `error` rows whose running Supabase project this run paused. */
	errorPaused: number;
	/** `error` rows whose project was already stopped or gone; the row got the mark. */
	errorMarked: number;
	/** `error` and `creating` rows whose read or write threw; the next run tries again. */
	errorCheckFailed: number;
	/** Hosting usage events the meter wrote with a debit. */
	hostingBilled: number;
	/** Rows whose hosting closed after a pause or a delete: the cursor moved to null. */
	hostingClosed: number;
	/** Rows whose hosting debit or cursor write threw; the next run bills the same windows. */
	hostingFailed: number;
	/** Rows the meter did not reach in its time budget; the next run bills them. */
	hostingLeft: number;
	/** Active rows whose payer has a settled balance of 0 or less. */
	outOfCredits: number;
	/** Payers whose balance read threw; their rows stay active until the next run. */
	balanceCheckFailed: number;
	/** Active rows past their idle window. */
	idle: number;
	/** Idle and out-of-credits rows that Supabase paused and the row moved to `paused`. */
	paused: number;
	/** Idle and out-of-credits rows whose pause or row write threw; the next run tries again. */
	pauseFailed: number;
	/** `deleting` rows inside the grace window whose running project this run paused. */
	deletingPaused: number;
	/** `deleting` rows whose project was already stopped or gone; the row got the mark. */
	deletingMarked: number;
	/** `deleting` rows whose status read, pause, or mark threw; the next run tries again. */
	deletingCheckFailed: number;
	/** `deleting` rows past the grace window. */
	expired: number;
	/** Expired rows whose Supabase delete answered; the ref is cleared unless the row moved. */
	deleted: number;
	/** Expired rows whose secrets delete, Supabase delete, or row write threw; the next run tries again. */
	deleteFailed: number;
};

/**
 * One sweep: reads the candidates once, then runs eight steps: orphaned
 * backends, stale restores, stuck creates, the projects of `error` rows, the
 * hosting meter, the pauses (no credits, then idle), the running projects of
 * `deleting` rows, and the grace deletes. Billing off skips the meter and
 * the no-credits pause. Each step except the meter is capped at
 * `BACKEND_DEFAULTS.sweepBatchCap` rows; the meter has a time budget. A
 * failed list read rejects the run; a failed row logs and the loop continues.
 */
export async function runBackendPauseSweep(
	deps: BackendPauseSweepDeps,
): Promise<BackendPauseSweepResult> {
	const result: BackendPauseSweepResult = {
		balanceCheckFailed: 0,
		deleteFailed: 0,
		deleted: 0,
		deletingCheckFailed: 0,
		deletingMarked: 0,
		deletingPaused: 0,
		creatingTimedOut: 0,
		errorCheckFailed: 0,
		errorMarked: 0,
		errorPaused: 0,
		expired: 0,
		hostingBilled: 0,
		hostingClosed: 0,
		hostingFailed: 0,
		hostingLeft: 0,
		idle: 0,
		orphanFailed: 0,
		orphaned: 0,
		outOfCredits: 0,
		pauseFailed: 0,
		paused: 0,
		restoreCheckFailed: 0,
		restoreFailed: 0,
		restoreTimedOut: 0,
		restored: 0,
		scanned: 0,
		skipped: null,
	};
	// A dev worker can read a database that holds refs of another environment.
	// It runs only steps that a restore can undo, and it never stops a published app.
	// LIMIT: DEVELOPMENT never deletes a Supabase project. An operator deletes old dev projects in the Supabase dashboard. Upgrade: a dev-only Supabase org.
	const isDevelopment = deps.environmentType === "DEVELOPMENT";
	// Every step that stops a project (orphan, error, idle, deleting) reads this filter.
	const canStopProject = (row: BackendLifecycleRow) =>
		!isDevelopment || !row.published;
	if (!isDevelopment && !SWEEP_ENVIRONMENTS.has(deps.environmentType)) {
		deps.logger.info("backend.pause-sweep.environment-skipped", {
			environmentType: deps.environmentType,
		});
		return { ...result, skipped: "environment" };
	}
	if (deps.client === null) {
		deps.logger.warn("backend.pause-sweep.unconfigured", {});
		return { ...result, skipped: "unconfigured" };
	}
	const client = deps.client;

	const now = deps.now();
	const rows = await deps.backends.listLifecycleCandidates();
	result.scanned = rows.length;

	// A deleted project whose delete step failed, or ran before WANDIT-184,
	// still holds its backend. It moves to `deleting` now, like the delete
	// step does, so the grace delete (and its secrets delete) runs later.
	for (const row of capped(
		selectOrphanedBackends(rows, now).filter(canStopProject),
		"orphan",
		deps.logger,
	)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		try {
			if (!(await deps.backends.markDeleting(row.projectId))) {
				continue;
			}
			// A running project costs money during the grace window.
			if (row.status === "active") {
				await client.pauseProject(fields);
			}
			result.orphaned += 1;
			deps.logger.info("backend.pause-sweep.orphan-deleting", fields);
		} catch (error) {
			result.orphanFailed += 1;
			deps.logger.warn("backend.pause-sweep.orphan-failed", {
				...fields,
				error: getErrorMessage(error),
			});
		}
	}

	// A restore that nobody finished (a wake timeout, a closed Cloud tab)
	// leaves `restoring` while Supabase runs the project. `markRestored`
	// starts the idle clock again, so a later run can pause it.
	const restoring = rows.filter(
		(row) => row.status === "restoring" && row.projectDeletedAt === null,
	);
	const restoringBefore = stuckRestoreCutoff(now);
	for (const row of capped(restoring, "restore", deps.logger)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		try {
			// A project that Supabase deleted answers 404: the same as `REMOVED`.
			const status = await projectStatusOrRemoved(client, fields);
			if (status === "ACTIVE_HEALTHY") {
				if (await deps.backends.markRestored(row.projectId)) {
					result.restored += 1;
					deps.logger.info("backend.pause-sweep.restored", fields);
				}
			} else if (status === "RESTORE_FAILED" || status === "REMOVED") {
				if (await deps.backends.markRestoreFailed(row.projectId, status)) {
					result.restoreFailed += 1;
					deps.logger.warn("backend.pause-sweep.restore-failed", {
						...fields,
						status,
					});
				}
			} else if (row.updatedAt < restoringBefore) {
				// A project stuck in `COMING_UP` never ends the wake by itself. The
				// `error` row shows "Try again", and a later run stops the project
				// if it comes up.
				if (
					await deps.backends.markRestoreTimedOut(
						row.projectId,
						restoringBefore,
						status,
					)
				) {
					result.restoreTimedOut += 1;
					deps.logger.warn("backend.pause-sweep.restore-timed-out", {
						...fields,
						status,
					});
				}
			}
		} catch (error) {
			result.restoreCheckFailed += 1;
			deps.logger.warn("backend.pause-sweep.restore-check-failed", {
				...fields,
				error: getErrorMessage(error),
			});
		}
	}

	// A provision run that died after its create call leaves a `creating`
	// row that holds a running project. The timeout moves it to `error`, so
	// the next run stops the project and the Cloud tab offers "Try again".
	const creating = rows.filter(
		(row) => row.status === "creating" && row.projectDeletedAt === null,
	);
	const createdBefore = stuckCreatingCutoff(now);
	for (const row of capped(creating, "creating", deps.logger)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		try {
			if (
				await deps.backends.markCreatingTimedOut(row.projectId, createdBefore)
			) {
				result.creatingTimedOut += 1;
				deps.logger.warn("backend.pause-sweep.creating-timed-out", fields);
			}
		} catch (error) {
			result.errorCheckFailed += 1;
			deps.logger.warn("backend.pause-sweep.creating-check-failed", {
				...fields,
				error: getErrorMessage(error),
			});
		}
	}

	// A failed provisioning or wake can leave a project that runs and costs
	// money while nothing serves it. The mark keeps a stopped project out of
	// the next runs, so the cap slots go to rows that still need a check.
	const failed = rows.filter(
		(row) =>
			row.status === "error" &&
			row.projectDeletedAt === null &&
			canStopProject(row),
	);
	for (const row of capped(failed, "error", deps.logger)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		try {
			// A ref that a retry deleted answers 404: the same as `REMOVED`.
			const status = await projectStatusOrRemoved(client, fields);
			const action = errorBackendAction(status);
			if (action === "wait") {
				deps.logger.info("backend.pause-sweep.error-waiting", {
					...fields,
					status,
				});
				continue;
			}
			if (action === "pause") {
				// The list read can be minutes old. A retry since then owns the
				// project, and a pause now would stop a backend that is active.
				const current = await deps.backends.findByProjectId(row.projectId);
				if (current?.status !== "error" || current.ref !== row.ref) {
					deps.logger.warn("backend.pause-sweep.row-moved", fields);
					continue;
				}
				await client.pauseProject(fields);
			}
			if (!(await deps.backends.markErrorProjectStopped(row.projectId))) {
				// A retry moved the row to `creating` during the pause call; its
				// run owns the project, so the pause is undone.
				if (action === "pause") {
					await client.restoreProject(fields);
				}
				deps.logger.warn("backend.pause-sweep.row-moved", fields);
				continue;
			}
			if (action === "mark") {
				result.errorMarked += 1;
				deps.logger.info("backend.pause-sweep.error-marked", {
					...fields,
					status,
				});
				continue;
			}
			result.errorPaused += 1;
			deps.logger.info("backend.pause-sweep.error-paused", fields);
		} catch (error) {
			result.errorCheckFailed += 1;
			deps.logger.warn("backend.pause-sweep.error-check-failed", {
				...fields,
				error: getErrorMessage(error),
			});
			continue;
		}
		await audit(deps, row, "backend.paused", null);
	}

	// DEVELOPMENT never debits: its database can hold the rows of another environment.
	const isBilling = !deps.billingDisabled && !isDevelopment;
	// The cursor of each row after the meter; the pause step closes the hosting from it.
	let meterCursors = new Map<string, Date | null>();
	// The meter runs before the pauses: the balance read then holds the debit
	// of the last day, and a pause closes the hosting from the new cursor.
	if (isBilling) {
		// This check reads only the env size of new projects. It does not see the size of a project made before go-live.
		if (deps.instanceSize !== null) {
			deps.logger.error("backend.hosting.instance-size-not-nano", {
				instanceSize: deps.instanceSize,
			});
		}
		const hosting = await runBackendHostingMeter(
			{
				backends: deps.backends,
				client,
				logger: deps.logger,
				metering: deps.metering,
				now: deps.now,
			},
			rows,
		);
		result.hostingBilled = hosting.billed;
		result.hostingClosed = hosting.closed;
		result.hostingFailed = hosting.failed;
		result.hostingLeft = hosting.left;
		meterCursors = hosting.cursors;
	}

	// Product rule: a payer with no credits keeps no running backend. The debit of the last day stays as a negative balance.
	// The `zero-credit-pause` task pauses these rows at the debit. This daily step covers a lost or failed run of it.
	const outOfCredits = isBilling
		? await selectOutOfCredits(deps, rows, result)
		: [];
	result.outOfCredits = outOfCredits.length;
	const outOfCreditIds = new Set(outOfCredits.map((row) => row.projectId));
	const idle = selectBackendsToPause(rows, now, deps.windows).filter(
		canStopProject,
	);
	result.idle = idle.length;
	// The out-of-credits rows go first: the cap leaves idle rows behind before the rows of a payer with no credits.
	const toPause = [
		...outOfCredits,
		...idle.filter((row) => !outOfCreditIds.has(row.projectId)),
	];
	// LIMIT: a turn that runs across 03:00 UTC after the idle window, or while
	// its payer has no credits, can lose its database mid-turn: `markPaused`
	// checks only the status. Upgrade: skip a project that holds the turn lock.
	for (const row of capped(toPause, "pause", deps.logger)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		const reason: BackendPauseReason = outOfCreditIds.has(row.projectId)
			? "no_credits"
			: "idle";
		try {
			if (!(await pauseActiveBackend(deps, client, row, reason))) {
				continue;
			}
			result.paused += 1;
		} catch (error) {
			result.pauseFailed += 1;
			deps.logger.warn("backend.pause-sweep.pause-failed", {
				...fields,
				error: getErrorMessage(error),
			});
			continue;
		}
		if (isBilling) {
			await closeHostingAtPause(deps, client, row, meterCursors, result);
		}
	}

	// DEVELOPMENT deletes nothing, so there an expired row gets the pause step below.
	const expired = isDevelopment
		? []
		: selectBackendsToDelete(rows, now, deps.windows);
	result.expired = expired.length;
	const expiredIds = new Set(expired.map((row) => row.projectId));
	// A deleted project can still run: a delete during creating, restoring, or
	// error, or a failed pause at delete time. No writer moves a deleting row
	// to another status, so the pause needs no row re-read.
	const deleting = rows.filter(
		(row) =>
			row.status === "deleting" &&
			row.pausedAt === null &&
			!expiredIds.has(row.projectId) &&
			canStopProject(row),
	);
	for (const row of capped(deleting, "deleting", deps.logger)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		let action: "pause" | "mark";
		try {
			// A project that Supabase deleted answers 404: the same as `REMOVED`.
			const status = await projectStatusOrRemoved(client, fields);
			const next = errorBackendAction(status);
			if (next === "wait") {
				deps.logger.info("backend.pause-sweep.deleting-waiting", {
					...fields,
					status,
				});
				continue;
			}
			action = next;
			if (action === "pause") {
				await client.pauseProject(fields);
			}
			if (!(await deps.backends.markDeletingProjectStopped(row.projectId))) {
				deps.logger.warn("backend.pause-sweep.row-moved", fields);
				continue;
			}
		} catch (error) {
			result.deletingCheckFailed += 1;
			deps.logger.warn("backend.pause-sweep.deleting-check-failed", {
				...fields,
				error: getErrorMessage(error),
			});
			continue;
		}
		if (action === "mark") {
			result.deletingMarked += 1;
			deps.logger.info("backend.pause-sweep.deleting-marked", fields);
			continue;
		}
		result.deletingPaused += 1;
		deps.logger.info("backend.pause-sweep.deleting-paused", fields);
		await audit(deps, row, "backend.paused", "deleted");
	}

	for (const row of capped(expired, "delete", deps.logger)) {
		const fields = { projectId: row.projectId, ref: row.ref };
		try {
			// A second try of the delete step's secrets delete. It runs first:
			// a throw keeps the ref, so the next run tries both again.
			await deps.projectSecrets.deleteAllForProject(row.projectId);
			await client.deleteProject(fields);
			if (!(await deps.backends.markDeleted(row.projectId, row.ref))) {
				// The Supabase project is gone either way; the audit row records it.
				deps.logger.warn("backend.pause-sweep.row-moved", fields);
			}
			result.deleted += 1;
			deps.logger.info("backend.pause-sweep.deleted", fields);
		} catch (error) {
			result.deleteFailed += 1;
			deps.logger.warn("backend.pause-sweep.delete-failed", {
				...fields,
				error: getErrorMessage(error),
			});
			continue;
		}
		await audit(deps, row, "backend.deleted", null);
	}
	return result;
}

/**
 * Pauses the Supabase project of one `active` row, moves the row to `paused`, and writes the audit row.
 * This sweep and `zero-credit-pause.runtime.ts` call it. False when the row left `active` first.
 * Rejects when Supabase refuses the pause or the row write fails; a second call is safe.
 */
export async function pauseActiveBackend(
	deps: Pick<BackendPauseSweepDeps, "auditEvents" | "logger"> & {
		/** Moves the row from `active` to `paused` with a compare-and-set. */
		backends: Pick<AppBackendsRepository, "markPaused">;
	},
	client: Pick<SupabaseManagementClient, "getProject" | "pauseProject">,
	row: BackendLifecycleRow,
	/** Why the pause stops the project. The row and the audit row store it. */
	reason: BackendPauseReason,
): Promise<boolean> {
	const fields = { projectId: row.projectId, ref: row.ref };
	try {
		await client.pauseProject(fields);
	} catch (error) {
		// Supabase can apply a pause and still fail the answer, and a row
		// write that failed last run leaves an `active` row on a paused
		// project. The status read keeps the row in step.
		let status: SupabaseProjectStatus | null = null;
		try {
			status = (await client.getProject(fields)).status;
		} catch (readError) {
			deps.logger.warn("backend.pause-sweep.pause-check-failed", {
				...fields,
				error: getErrorMessage(readError),
			});
		}
		if (status !== "INACTIVE" && status !== "PAUSING") {
			throw error;
		}
	}
	if (!(await deps.backends.markPaused(row.projectId, reason))) {
		// The row left `active` during the call, for example to `deleting`.
		deps.logger.warn("backend.pause-sweep.row-moved", fields);
		return false;
	}
	deps.logger.info("backend.pause-sweep.paused", { ...fields, reason });
	await audit(deps, row, "backend.paused", reason);
	return true;
}

// The active rows of live projects whose payer has a settled balance of 0 or
// less. One balance read per payer: a team can own many backends. A failed
// read logs and keeps the rows of that payer running until the next run.
async function selectOutOfCredits(
	deps: Pick<BackendPauseSweepDeps, "credits" | "logger">,
	rows: readonly BackendLifecycleRow[],
	result: BackendPauseSweepResult,
): Promise<BackendLifecycleRow[]> {
	// Settled balance by payer key; null when the read threw.
	const balances = new Map<string, number | null>();
	const selected: BackendLifecycleRow[] = [];
	for (const row of rows) {
		if (row.status !== "active" || row.projectDeletedAt !== null) {
			continue;
		}
		// The same payer as the hosting debit of the meter.
		const payer = subjectPayer({
			actorUserId: row.userId,
			organizationId: row.organizationId,
		});
		const payerKey = creditOwnerKey(payer);
		let settledBalance = balances.get(payerKey);
		if (settledBalance === undefined) {
			try {
				settledBalance = (await deps.credits.getSettledBalance(payer))
					.settledBalance;
			} catch (error) {
				settledBalance = null;
				result.balanceCheckFailed += 1;
				deps.logger.warn("backend.pause-sweep.balance-check-failed", {
					error: getErrorMessage(error),
					projectId: row.projectId,
					ref: row.ref,
				});
			}
			balances.set(payerKey, settledBalance);
		}
		if (settledBalance !== null && settledBalance <= 0) {
			selected.push(row);
		}
	}
	return selected;
}

// Bills the hosting of a row that this run paused, up to the pause, so the
// payer gets the last debit now. A failure logs in the meter; the next run
// closes the row from its `pausedAt`.
// LIMIT: when the close fails and the user restores before the next run, the minutes between the cursor and the pause are not billed (at most one day of one backend). Upgrade: store the pause time in its own column.
async function closeHostingAtPause(
	deps: BackendPauseSweepDeps,
	client: NonNullable<BackendPauseSweepDeps["client"]>,
	row: BackendLifecycleRow,
	/** The cursors after the meter step, by `projectId`; a row the meter did not finish is absent. */
	meterCursors: Map<string, Date | null>,
	result: BackendPauseSweepResult,
): Promise<void> {
	const meterCursor = meterCursors.get(row.projectId);
	const cursor =
		meterCursor === undefined ? row.computeBilledThrough : meterCursor;
	if (cursor === null) {
		return;
	}
	// The row as `markPaused` left it: the meter then closes the window at the pause.
	const closed = await runBackendHostingMeter(
		{
			backends: deps.backends,
			client,
			logger: deps.logger,
			metering: deps.metering,
			now: deps.now,
		},
		[
			{
				...row,
				computeBilledThrough: cursor,
				pausedAt: deps.now(),
				status: "paused",
			},
		],
	);
	result.hostingBilled += closed.billed;
	result.hostingClosed += closed.closed;
	result.hostingFailed += closed.failed;
}

// At most `sweepBatchCap` rows per step and run, so the capped steps end
// inside the `maxDuration` of the task: the next day continues. The warn
// names the rows left behind.
// LIMIT: the query has no order, so rows that fail every run can keep the
// cap slots of a step. Upgrade: order each step by its last attempt.
function capped(
	rows: BackendLifecycleRow[],
	action:
		| "orphan"
		| "restore"
		| "creating"
		| "error"
		| "pause"
		| "deleting"
		| "delete",
	logger: SandboxLogger,
): BackendLifecycleRow[] {
	const cap = BACKEND_DEFAULTS.sweepBatchCap;
	if (rows.length > cap) {
		logger.warn("backend.pause-sweep.capped", {
			action,
			left: String(rows.length - cap),
		});
	}
	return rows.slice(0, cap);
}

// The audit row keeps the ref after `markDeleted` clears it from the row.
// A failed insert only logs: the Supabase call already happened.
async function audit(
	deps: Pick<BackendPauseSweepDeps, "auditEvents" | "logger">,
	row: BackendLifecycleRow,
	action: "backend.paused" | "backend.deleted",
	/** Why the sweep paused the project; null for an `error` row and for a delete. */
	reason: BackendPauseReason | "deleted" | null,
): Promise<void> {
	try {
		await deps.auditEvents.insert({
			action,
			actorUserId: null,
			metadata: { reason, ref: row.ref },
			organizationId: row.organizationId,
			projectId: row.projectId,
			targetId: row.id,
			targetType: "app_backend",
		});
	} catch (error) {
		deps.logger.error("backend.pause-sweep.audit-failed", {
			action,
			error: getErrorMessage(error),
			projectId: row.projectId,
		});
	}
}

/**
 * Composes the repositories and the worker Management API client for the
 * Trigger worker. `close` quits the rate limiter's Redis client; the task
 * ends the `db` pool in its `finally`.
 */
export function createBackendPauseSweepRuntime(
	db: TriggerDatabase,
	/** `ctx.environment.type` of the run. */
	environmentType: string,
) {
	const backends = new AppBackendsRepository(db);
	const { client, close } = supabaseWorkerClientFromEnv(
		env,
		backends,
		Sentry.logger,
	);
	return {
		sweep: () =>
			runBackendPauseSweep({
				auditEvents: new AuditEventsRepository(db),
				backends,
				billingDisabled: env.GENERATION_BILLING_MODE === "off",
				client,
				credits: new CreditsService(new CreditsRepository(db)),
				environmentType,
				instanceSize: instanceSizeFromEnv(
					env.SUPABASE_PLATFORM_INSTANCE_SIZE,
					Sentry.logger,
				),
				logger: Sentry.logger,
				metering: createTriggerMetering(db),
				now: () => new Date(),
				projectSecrets: new ProjectSecretsRepository(db),
				windows: {
					deleteGraceDays: BACKEND_DEFAULTS.deleteGraceDays,
					idleDays: env.BACKEND_IDLE_DAYS ?? BACKEND_DEFAULTS.idleDays,
					publishedIdleDays:
						env.BACKEND_IDLE_DAYS_PUBLISHED ??
						BACKEND_DEFAULTS.publishedIdleDays,
				},
			}),
		close,
	};
}
