/**
 * Zero-credit pause runtime: suspends the published V2 apps of one payer with no
 * credits, then pauses its Supabase backends. Both keep their data for a later restore.
 * When a top-up lands during a stop, it undoes that stop. The `credit-recovery` task
 * reuses `restoreBackend` and `isFunded`.
 * `zero-credit-pause.task.ts` calls `createZeroCreditPauseRuntime`; the spec calls
 * `runZeroCreditPause` with fakes. It calls `PublicationSuspensionService`, the hosting and
 * backend repositories, `SupabaseManagementClient`, the turn lock, and the hosting meter.
 */
import { logger } from "@trigger.dev/sdk";
import type { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import {
	PublicationSuspensionService,
	r2DesktopReleaseObjects,
} from "../modules/admin/application/services/publication-suspension.service";
import { AdminRepository } from "../modules/admin/infrastructure/persistence/admin.repository";
import { AuditEventsService } from "../modules/app-builder/application/services/audit-events.service";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import type { TurnLock } from "../modules/app-builder/domain/ports/turn-lock";
import {
	AppBackendsRepository,
	type BackendLifecycleRow,
} from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import { AppHostingRepository } from "../modules/app-builder/infrastructure/persistence/app-hosting.repository";
import { AuditEventsRepository } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { DesktopBuildsRepository } from "../modules/app-builder/infrastructure/persistence/desktop-builds.repository";
import { RedisTurnLock } from "../modules/app-builder/infrastructure/redis/redis-turn-lock";
import {
	type BackendRef,
	type SupabaseManagementClient,
	supabaseWorkerClientFromEnv,
} from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import { CreditsService } from "../modules/credits/application/services/credits.service";
import {
	type CreditOwner,
	creditOwnerKey,
} from "../modules/credits/domain/credit-owner";
import { CreditsRepository } from "../modules/credits/infrastructure/persistence/credits.repository";
import { DomainRoutingService } from "../modules/domains/infrastructure/cloudflare/domain-routing.service";
import { DomainsRepository } from "../modules/domains/infrastructure/persistence/domains.repository";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import { runBackendHostingMeter } from "./backend-hosting-meter";
import { pauseActiveBackend } from "./backend-pause-sweep.runtime";
import { createTriggerMetering } from "./metering.runtime";
import { NAMESPACE_OF_ENVIRONMENT } from "./w4p-orphan-sweep.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

// UNVERIFIED how long Supabase takes to end a pause. 5 min is the total wait of one undo.
const RESTORE_WINDOW_MS = 5 * 60_000;
// 15 s between two restore calls: far below the 120 calls per minute of one project.
const RESTORE_RETRY_MS = 15_000;

/** The slice of the run that the spec fakes. `createZeroCreditPauseRuntime` wires the real ones. */
export type ZeroCreditPauseDeps = {
	/** Reads the settled balance of the payer, in centi-credits. */
	credits: Pick<CreditsService, "getSettledBalance">;
	/** The live apps of the payer, and the column that lets the `credit-recovery` task lift a suspension. */
	hosting: Pick<AppHostingRepository, "listLiveApps" | "setUnpaidSince">;
	/** Stops an app with reason `billing`, and serves it again when a top-up lands during the stop. */
	suspension: Pick<
		PublicationSuspensionService,
		"liftBillingSuspension" | "suspendForBilling"
	>;
	/** The backends of the payer, their pause and restore marks, and their hosting cursor. */
	backends: Pick<
		AppBackendsRepository,
		| "advanceHostingCursor"
		| "findByProjectId"
		| "listLifecycleCandidates"
		| "markPaused"
		| "markRestoring"
	>;
	/** The worker Management API client; null when a Supabase platform env value is unset. */
	client: Pick<
		SupabaseManagementClient,
		| "getProject"
		| "listFunctions"
		| "pauseProject"
		| "queryLogs"
		| "restoreProject"
		| "runQuery"
	> | null;
	/** The per-project turn lock; a held lock means a live turn. */
	turnLock: Pick<TurnLock, "holder">;
	/** Writes the last hosting debit of a paused backend. */
	metering: Pick<MeteringService, "recordPostpaidUsage">;
	/** Writes the `backend.paused` audit rows. */
	auditEvents: Pick<AuditEventsRepository, "insert">;
	/** The Trigger `logger` in production; every field value is a string. */
	logger: SandboxLogger;
	/** True when `GENERATION_BILLING_MODE` is "off". Then the run does nothing. */
	billingDisabled: boolean;
	/** `ctx.environment.type` of the run: PRODUCTION, STAGING, PREVIEW, or DEVELOPMENT. */
	environmentType: string;
	/** `CLOUDFLARE_W4P_NAMESPACE` of the run; undefined when unset. */
	namespace: string | undefined;
	/** The clock of the run; production passes `() => new Date()`. */
	now: () => Date;
	/** Waits `ms` milliseconds between two restore calls. */
	sleep: (ms: number) => Promise<void>;
	/** `Sentry.captureException` with tags. It reports a backend that stays paused for a payer with credits. */
	captureException: (
		error: unknown,
		tags: { payer: string; projectId: string; ref: string },
	) => void;
};

/** Outcome of one run. `assertPauseComplete` fails the attempt when `failed` or `busy` is above 0. */
export type ZeroCreditPauseResult = {
	/** Why the run did nothing: billing is off, or the environment owns no live apps. Null when it ran. */
	skipped: "billing_off" | "environment" | null;
	/** True when the payer had credits again at a check. The run then left every later project as it was. */
	funded: boolean;
	/** Apps that this run suspended with reason `billing` and left suspended. */
	suspended: number;
	/** Backends that this run paused and left paused. */
	paused: number;
	/** Stops that this run took back, because a top-up landed during the stop. */
	undone: number;
	/** Backends of a project with a live turn. The run left them active. */
	busy: number;
	/** Apps and backends whose stop, check, or undo failed. A missing Cloudflare or Supabase env value counts here too. */
	failed: number;
};

/**
 * Stops everything that costs hosting money for one payer. It reads the balance
 * before and after each stop, so a top-up ends the run and undoes the stop in progress.
 * One failed project logs and the run continues. A second run skips the stopped projects.
 */
export async function runZeroCreditPause(
	deps: ZeroCreditPauseDeps,
	payer: CreditOwner,
): Promise<ZeroCreditPauseResult> {
	const result: ZeroCreditPauseResult = {
		busy: 0,
		failed: 0,
		funded: false,
		paused: 0,
		skipped: null,
		suspended: 0,
		undone: 0,
	};
	if (deps.billingDisabled) {
		return { ...result, skipped: "billing_off" };
	}
	// Security check: a dev or preview run can read a database that names the live projects of another environment.
	const expectedNamespace = NAMESPACE_OF_ENVIRONMENT[deps.environmentType];
	if (expectedNamespace === undefined) {
		return { ...result, skipped: "environment" };
	}

	// The apps stop first. Visitors then see the suspended page, not the errors of a paused database.
	await suspendApps(deps, expectedNamespace, payer, result);
	if (!result.funded) {
		await pauseBackends(deps, payer, result);
	}
	return result;
}

/**
 * Throws when the run left a project running. The task calls it, so Trigger starts the
 * next attempt. After the last attempt, `tasks.onFailure` sends one Sentry event.
 */
export function assertPauseComplete(result: ZeroCreditPauseResult): void {
	if (result.failed > 0 || result.busy > 0) {
		throw new Error(
			`Zero-credit pause left ${result.failed} failed and ${result.busy} busy projects`,
		);
	}
}

// Suspends each live app of the payer that has no reason yet. A staff reason stays.
async function suspendApps(
	deps: ZeroCreditPauseDeps,
	/** The W4P namespace that the environment of the run owns. */
	expectedNamespace: string,
	payer: CreditOwner,
	result: ZeroCreditPauseResult,
): Promise<void> {
	for (const app of await deps.hosting.listLiveApps(payer)) {
		if (app.suspendedReasonCode !== null) {
			continue;
		}
		const fields = {
			payer: creditOwnerKey(payer),
			projectId: app.projectId,
		};
		try {
			if (await isFunded(deps, payer)) {
				result.funded = true;
				return;
			}
			// Security check: the Cloudflare account is the same in both environments, so the
			// namespace name is the only wall between staging and production.
			if (deps.namespace !== expectedNamespace) {
				throw new Error(
					`CLOUDFLARE_W4P_NAMESPACE is "${deps.namespace ?? ""}", but ${deps.environmentType} needs "${expectedNamespace}"`,
				);
			}
			const now = deps.now();
			// The `credit-recovery` task lifts only rows with the column set, so it is set before the stop.
			if (app.hostingUnpaidSince === null) {
				await deps.hosting.setUnpaidSince(app.projectId, now);
			}
			if (
				!(await deps.suspension.suspendForBilling(
					app.projectId,
					`auto: credits ran out, stopped at ${now.toISOString()}`,
				))
			) {
				continue;
			}
			deps.logger.info("zero-credit-pause.app-suspended", fields);
			// A top-up can land during the stop. A paying customer must not wait for the recovery run.
			if (!(await isFunded(deps, payer))) {
				result.suspended += 1;
				continue;
			}
			result.funded = true;
			// False when staff changed the reason after the stop: their take-down stays.
			if (await deps.suspension.liftBillingSuspension(app.projectId)) {
				result.undone += 1;
				deps.logger.info("zero-credit-pause.app-undone", fields);
			}
			await deps.hosting.setUnpaidSince(app.projectId, null);
			return;
		} catch (error) {
			result.failed += 1;
			deps.logger.error("zero-credit-pause.app-failed", {
				...fields,
				error: getErrorMessage(error),
			});
			// The undo failed. The column is still set, so the `credit-recovery` run that the task queues lifts the app.
			if (result.funded) {
				return;
			}
		}
	}
}

// Pauses each active backend of the payer. A backend that is already paused or changing stays as it is.
// A top-up after the check that follows a pause starts the `credit-recovery` task, which wakes the backend.
async function pauseBackends(
	deps: ZeroCreditPauseDeps,
	payer: CreditOwner,
	result: ZeroCreditPauseResult,
): Promise<void> {
	for (const row of await deps.backends.listLifecycleCandidates(payer)) {
		// The daily sweep owns the other states and the backends of deleted projects.
		if (row.status !== "active" || row.projectDeletedAt !== null) {
			continue;
		}
		const fields = {
			payer: creditOwnerKey(payer),
			projectId: row.projectId,
			ref: row.ref,
		};
		try {
			// A live turn uses the database. The turn ends soon on the same empty
			// balance, so the task retry pauses the backend after it.
			if ((await deps.turnLock.holder(row.projectId)) !== null) {
				result.busy += 1;
				deps.logger.info("zero-credit-pause.backend-busy", fields);
				continue;
			}
			if (await isFunded(deps, payer)) {
				result.funded = true;
				return;
			}
			if (deps.client === null) {
				throw new Error(
					"SUPABASE_PLATFORM_TOKEN or SUPABASE_PLATFORM_ORG_ID is not set",
				);
			}
			await pauseBackend(deps, deps.client, payer, row, result);
		} catch (error) {
			result.failed += 1;
			deps.logger.error("zero-credit-pause.backend-failed", {
				...fields,
				error: getErrorMessage(error),
			});
		}
		if (result.funded) {
			return;
		}
	}
}

// Pauses one backend, bills its hosting up to the pause, and undoes the pause when a top-up landed meanwhile.
async function pauseBackend(
	deps: ZeroCreditPauseDeps,
	client: NonNullable<ZeroCreditPauseDeps["client"]>,
	payer: CreditOwner,
	row: BackendLifecycleRow,
	result: ZeroCreditPauseResult,
): Promise<void> {
	try {
		if (!(await pauseActiveBackend(deps, client, row, "no_credits"))) {
			return;
		}
	} catch (error) {
		// Supabase can stop the project and the row write can still fail. After a top-up
		// the retry stops nothing, so only this run can start the project again.
		await undoPauseIfFunded(deps, client, payer, row, result);
		throw error;
	}
	// The row as `markPaused` left it: the meter bills up to the pause and closes the cursor.
	// A failed close logs in the meter, and the daily sweep closes it from `pausedAt`.
	// The close comes before the undo, because `markRestoring` clears the cursor.
	await runBackendHostingMeter({ ...deps, client }, [
		{ ...row, pausedAt: deps.now(), status: "paused" },
	]);
	if (!(await undoPauseIfFunded(deps, client, payer, row, result))) {
		result.paused += 1;
	}
}

// Starts the backend again when the payer topped up during the pause. True when it starts again.
// It never throws. The retry cannot know which backend this run paused, so a failure goes to Sentry now.
async function undoPauseIfFunded(
	deps: ZeroCreditPauseDeps,
	client: NonNullable<ZeroCreditPauseDeps["client"]>,
	payer: CreditOwner,
	row: BackendLifecycleRow,
	result: ZeroCreditPauseResult,
): Promise<boolean> {
	const fields = {
		payer: creditOwnerKey(payer),
		projectId: row.projectId,
		ref: row.ref,
	};
	try {
		if (!(await isFunded(deps, payer))) {
			return false;
		}
		result.funded = true;
		if (!(await restoreBackend(deps, client, row))) {
			deps.logger.warn("zero-credit-pause.row-moved", fields);
			return false;
		}
		result.undone += 1;
		deps.logger.info("zero-credit-pause.backend-undone", fields);
		return true;
	} catch (error) {
		result.failed += 1;
		deps.logger.error("zero-credit-pause.backend-undo-failed", {
			...fields,
			error: getErrorMessage(error),
		});
		deps.captureException(error, fields);
		return false;
	}
}

/**
 * Sends the restore call until Supabase takes it, then moves the row to `restoring`.
 * The `credit-recovery` task, the Cloud tab, the next turn, or the daily sweep then moves it to `active`.
 * False when another writer moved the row first, for example a project delete. Rejects after 5 min of refusals.
 */
export async function restoreBackend(
	deps: Pick<ZeroCreditPauseDeps, "now" | "sleep"> & {
		/** Re-reads the row before each call, and moves it to `restoring` at the end. */
		backends: Pick<AppBackendsRepository, "findByProjectId" | "markRestoring">;
	},
	client: Pick<SupabaseManagementClient, "getProject" | "restoreProject">,
	row: BackendRef,
): Promise<boolean> {
	const scope = { projectId: row.projectId, ref: row.ref };
	const deadline = deps.now().getTime() + RESTORE_WINDOW_MS;
	// The loop ends when Supabase brings the project up, when the row moves, or at the deadline.
	while (true) {
		const current = await deps.backends.findByProjectId(row.projectId);
		// `active` is the row of a pause whose `markPaused` write failed.
		if (
			current?.ref !== row.ref ||
			(current.status !== "paused" && current.status !== "active")
		) {
			return false;
		}
		try {
			await client.restoreProject(scope);
			break;
		} catch (error) {
			// Supabase can apply a restore and still fail the answer. A failed status read gives null and tries again.
			const status = await client.getProject(scope).then(
				(project) => project.status,
				() => null,
			);
			if (status === "COMING_UP" || status === "RESTORING") {
				break;
			}
			if (deps.now().getTime() >= deadline) {
				// Right after a pause call, ACTIVE_HEALTHY can be the old status. At the deadline it is the real one.
				if (status === "ACTIVE_HEALTHY") {
					break;
				}
				throw error;
			}
			// Supabase can refuse a restore while the pause still runs.
			await deps.sleep(RESTORE_RETRY_MS);
		}
	}
	// False is fine: the row is `active`, or the owner clicked restore in the Cloud tab.
	await deps.backends.markRestoring(row.projectId);
	return true;
}

/** True when the payer can pay again: a settled balance above 0. The `credit-recovery` task reads the same rule. */
export async function isFunded(
	deps: Pick<ZeroCreditPauseDeps, "credits">,
	payer: CreditOwner,
): Promise<boolean> {
	const { settledBalance } = await deps.credits.getSettledBalance(payer);
	return settledBalance > 0;
}

/**
 * The metering of the last hosting debit at a pause. This run already stops the payer,
 * so the debit must not queue one more run of the same task.
 */
export function createPauseMetering(db: TriggerDatabase): MeteringService {
	return createTriggerMetering(db, {
		dispatchIfOutOfCredits: async () => undefined,
	});
}

/**
 * Composes the repositories, the Supabase client, and the suspension service for
 * the Trigger worker. `close` quits the two Redis clients; the task ends the `db`
 * pool in its `finally`.
 */
export function createZeroCreditPauseRuntime(
	db: TriggerDatabase,
	/** `ctx.environment.type` of the run. */
	environmentType: string,
) {
	const backends = new AppBackendsRepository(db);
	const auditEvents = new AuditEventsRepository(db);
	const turnLock = new RedisTurnLock();
	// The process logger: the Trigger Sentry client drops `Sentry.logger` lines.
	const supabase = supabaseWorkerClientFromEnv(env, backends, logger);
	return {
		run: (payer: CreditOwner) =>
			runZeroCreditPause(
				{
					auditEvents,
					backends,
					captureException: (error, tags) => {
						Sentry.captureException(error, { tags });
					},
					billingDisabled: env.GENERATION_BILLING_MODE === "off",
					client: supabase.client,
					credits: new CreditsService(new CreditsRepository(db)),
					environmentType,
					hosting: new AppHostingRepository(db),
					logger,
					metering: createPauseMetering(db),
					namespace: env.CLOUDFLARE_W4P_NAMESPACE,
					now: () => new Date(),
					sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
					suspension: new PublicationSuspensionService(
						new AdminRepository(db),
						new DomainRoutingService(new DomainsRepository(db)),
						new AuditEventsService(auditEvents, logger),
						r2DesktopReleaseObjects,
						new DesktopBuildsRepository(db),
					),
					turnLock,
				},
				payer,
			),
		close: async () => {
			await Promise.allSettled([supabase.close(), turnLock.onModuleDestroy()]);
		},
	};
}
