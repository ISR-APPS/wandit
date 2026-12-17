/**
 * Credit recovery runtime: brings the published V2 apps of one payer back online after a top-up.
 * It wakes each backend that a pause stopped for `no_credits`, waits for `ACTIVE_HEALTHY`, and only
 * then lifts the `billing` suspension of the meter. Staff reasons and idle pauses stay as they are.
 * `credit-recovery.task.ts` calls `createCreditRecoveryRuntime`; the spec calls `runCreditRecovery` with fakes.
 * It calls the hosting and backend repositories, `SupabaseManagementClient`, and `PublicationSuspensionService`.
 */
import { logger } from "@trigger.dev/sdk";
import type { SupabaseProjectStatus } from "@wandit/contracts";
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
import { stuckRestoreCutoff } from "../modules/app-builder/domain/backend-lifecycle";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import { AppBackendsRepository } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import {
	AppHostingRepository,
	type LiveAppRow,
} from "../modules/app-builder/infrastructure/persistence/app-hosting.repository";
import { AuditEventsRepository } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { DesktopBuildsRepository } from "../modules/app-builder/infrastructure/persistence/desktop-builds.repository";
import {
	type BackendRef,
	projectStatusOrRemoved,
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
import { NAMESPACE_OF_ENVIRONMENT } from "./w4p-orphan-sweep.runtime";
import { isFunded, restoreBackend } from "./zero-credit-pause.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

// 15 s between two status reads of a waking backend: far below the 120 calls per minute of one project.
const WAKE_POLL_MS = 15_000;

/** The slice of the run that the spec fakes. `createCreditRecoveryRuntime` wires the real ones. */
export type CreditRecoveryDeps = {
	/** Reads the settled balance of the payer, in centi-credits. */
	credits: Pick<CreditsService, "getSettledBalance">;
	/** The live apps of the payer, and the grace column that a lift clears. */
	hosting: Pick<AppHostingRepository, "listLiveApps" | "setUnpaidSince">;
	/** Serves an app again when its reason is still `billing`. A staff reason stays. */
	suspension: Pick<PublicationSuspensionService, "liftBillingSuspension">;
	/** The wake facts of a backend, and the writes of its restore. */
	backends: Pick<
		AppBackendsRepository,
		| "findByProjectId"
		| "findWakeState"
		| "markRestoreFailed"
		| "markRestored"
		| "markRestoring"
	>;
	/** The worker Management API client; null when a Supabase platform env value is unset. */
	client: Pick<
		SupabaseManagementClient,
		"getProject" | "restoreProject"
	> | null;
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
	/** Waits `ms` milliseconds between two restore calls or two status reads. */
	sleep: (ms: number) => Promise<void>;
	/** `Sentry.captureException` with tags. It reports a backend whose restore failed, so its app stays offline. */
	captureException: (
		error: unknown,
		tags: { payer: string; projectId: string },
	) => void;
};

/** Outcome of one run. `assertRecoveryComplete` fails the attempt when `failed` is above 0. */
export type CreditRecoveryResult = {
	/** Why the run did nothing: billing is off, the environment owns no live apps, or the payer has no credits. Null when it ran. */
	skipped: "billing_off" | "environment" | "unfunded" | null;
	/** Backends that this run brought back to `active`. */
	woken: number;
	/** Apps whose `billing` suspension this run lifted. */
	lifted: number;
	/** Apps whose credit-paused backend cannot wake: a failed or refused restore, an `error`, `creating`, or `deleting` row, or a row that another writer moved. The app stays as it is. */
	stuck: number;
	/** Apps whose wake, wait, or lift threw. The retry of the task tries them again. */
	failed: number;
};

// One app to bring back. The first pass starts every wake, the second pass waits and lifts.
type RecoveryPlan = {
	projectId: string;
	/** True when the meter suspended the app: reason `billing` and `hosting_unpaid_since` set. */
	isBillingStop: boolean;
	/** The backend that a credit pause stopped, now waking; null when the app needs no wake. */
	wake: BackendRef | null;
};

/**
 * Brings the published apps of one payer back online after a top-up. A backend that a
 * credit pause stopped wakes first, and its app stays suspended until the backend is healthy.
 * One failed project logs and the run continues. A second run skips what is already back.
 */
export async function runCreditRecovery(
	deps: CreditRecoveryDeps,
	payer: CreditOwner,
): Promise<CreditRecoveryResult> {
	const result: CreditRecoveryResult = {
		failed: 0,
		lifted: 0,
		skipped: null,
		stuck: 0,
		woken: 0,
	};
	if (deps.billingDisabled) {
		return { ...result, skipped: "billing_off" };
	}
	// Security check: a dev or preview run can read a database that names the live projects of another environment.
	const expectedNamespace = NAMESPACE_OF_ENVIRONMENT[deps.environmentType];
	if (expectedNamespace === undefined) {
		return { ...result, skipped: "environment" };
	}
	// Security check: the Cloudflare account is the same in both environments, so the
	// namespace name is the only wall between staging and production. It runs before any wake costs money.
	if (deps.namespace !== expectedNamespace) {
		throw new Error(
			`CLOUDFLARE_W4P_NAMESPACE is "${deps.namespace ?? ""}", but ${deps.environmentType} needs "${expectedNamespace}"`,
		);
	}
	// A stale dispatch, or a debit after the top-up, leaves the payer with nothing to pay a backend.
	if (!(await isFunded(deps, payer))) {
		return { ...result, skipped: "unfunded" };
	}

	// One restore window for the whole run: the waits run one after another, and the task has 30 min.
	const startedAt = deps.now();
	const plans: RecoveryPlan[] = [];
	// LIMIT: the restore calls run one after another, and Supabase can refuse each one for 5 min in an outage.
	// More than 5 refused backends pass the 30 min of the task. Upgrade: one shared deadline for the restore calls.
	for (const app of await deps.hosting.listLiveApps(payer)) {
		const plan = await startRecovery(deps, payer, app, result);
		if (plan !== null) {
			plans.push(plan);
		}
	}
	for (const plan of plans) {
		await finishRecovery(deps, payer, plan, startedAt, result);
	}
	return result;
}

/**
 * Throws when a project failed, so Trigger starts the next attempt. After the last
 * attempt, `tasks.onFailure` sends one Sentry event. A stuck project does not throw: a retry cannot fix it.
 */
export function assertRecoveryComplete(result: CreditRecoveryResult): void {
	if (result.failed > 0) {
		throw new Error(`Credit recovery left ${result.failed} failed projects`);
	}
}

// Decides what one app needs and starts the wake of its backend. Null when the app needs nothing.
async function startRecovery(
	deps: CreditRecoveryDeps,
	payer: CreditOwner,
	app: LiveAppRow,
	result: CreditRecoveryResult,
): Promise<RecoveryPlan | null> {
	// Staff can also set `billing`; only the meter sets `hosting_unpaid_since` with it.
	const isBillingStop =
		app.suspendedReasonCode === "billing" && app.hostingUnpaidSince !== null;
	// A staff take-down stays, and its backend stays asleep.
	if (app.suspendedReasonCode !== null && !isBillingStop) {
		return null;
	}
	const fields = { payer: creditOwnerKey(payer), projectId: app.projectId };
	try {
		const backend = await deps.backends.findWakeState(app.projectId);
		// A worker older than migration 0111 pauses with no reason. Under a billing stop such a pause
		// wakes too: a lift without the wake serves a site whose backend sleeps.
		const isCreditPause =
			backend?.pauseReason === "no_credits" ||
			(isBillingStop &&
				backend?.pauseReason === null &&
				(backend.status === "paused" || backend.status === "restoring"));
		// Product rule: only a credit pause wakes here. An idle backend stays asleep, as it was before the billing stop.
		if (
			backend === null ||
			backend.ref === null ||
			backend.status === "active" ||
			!isCreditPause
		) {
			return isBillingStop
				? { isBillingStop, projectId: app.projectId, wake: null }
				: null;
		}
		const wake = { projectId: app.projectId, ref: backend.ref };
		if (backend.status !== "paused" && backend.status !== "restoring") {
			// `error` after a failed restore, `creating` during a retry, or `deleting`. The app stays offline until the backend works.
			result.stuck += 1;
			deps.logger.warn("credit-recovery.backend-not-wakeable", {
				...fields,
				status: backend.status,
			});
			// A paid app that stays offline needs an operator. The hourly fallback repeats the event until it is fixed.
			if (isBillingStop) {
				deps.captureException(
					new Error(
						`The backend is ${backend.status} after a top-up, so the app stays offline`,
					),
					fields,
				);
			}
			return null;
		}
		if (deps.client === null) {
			throw new Error(
				"SUPABASE_PLATFORM_TOKEN or SUPABASE_PLATFORM_ORG_ID is not set",
			);
		}
		// A `restoring` row is a wake that already runs: the second pass only waits for it.
		if (backend.status === "paused") {
			let restored: boolean;
			try {
				restored = await restoreBackend(deps, deps.client, wake);
			} catch (error) {
				// Supabase refused every restore for 5 min, for example a project paused past its restore limit.
				// A retry of the task cannot fix it, so the run reports it once and frees the payer queue.
				// LIMIT: the hourly fallback tries such a backend again: 5 min and one Sentry event per hour. Upgrade: mark the row `error`.
				result.stuck += 1;
				deps.logger.warn("credit-recovery.restore-refused", {
					...fields,
					error: getErrorMessage(error),
				});
				deps.captureException(error, fields);
				return null;
			}
			if (!restored) {
				// Another writer moved the row during the call. The second pass reads where it went.
				deps.logger.warn("credit-recovery.row-moved", fields);
			}
		}
		deps.logger.info("credit-recovery.wake-started", fields);
		return { isBillingStop, projectId: app.projectId, wake };
	} catch (error) {
		result.failed += 1;
		deps.logger.error("credit-recovery.start-failed", {
			...fields,
			error: getErrorMessage(error),
		});
		return null;
	}
}

// Waits for the backend of one plan, then lifts the billing stop of its app.
async function finishRecovery(
	deps: CreditRecoveryDeps,
	payer: CreditOwner,
	plan: RecoveryPlan,
	/** The start of the run. The restore window counts from it. */
	startedAt: Date,
	result: CreditRecoveryResult,
): Promise<void> {
	const fields = { payer: creditOwnerKey(payer), projectId: plan.projectId };
	try {
		if (plan.wake !== null) {
			if (deps.client === null) {
				throw new Error(
					"SUPABASE_PLATFORM_TOKEN or SUPABASE_PLATFORM_ORG_ID is not set",
				);
			}
			const outcome = await waitUntilActive(
				deps,
				deps.client,
				plan.wake,
				startedAt,
			);
			if (outcome !== "active") {
				// The app stays suspended: a live site with a dead backend breaks sign-in and every data call.
				result.stuck += 1;
				deps.logger.warn("credit-recovery.backend-stuck", {
					...fields,
					outcome,
				});
				// A paid app that stays offline needs an operator. A `moved` live app has no stop to lift, so it sends nothing.
				if (outcome === "restore_failed" || plan.isBillingStop) {
					deps.captureException(
						new Error(
							`The backend wake ended as ${outcome} after a top-up, so the app stays offline`,
						),
						fields,
					);
				}
				return;
			}
			result.woken += 1;
			deps.logger.info("credit-recovery.backend-woken", fields);
		}
		if (!plan.isBillingStop) {
			return;
		}
		// False when staff changed the reason after the stop: their take-down stays.
		if (!(await deps.suspension.liftBillingSuspension(plan.projectId))) {
			return;
		}
		await deps.hosting.setUnpaidSince(plan.projectId, null);
		result.lifted += 1;
		deps.logger.info("credit-recovery.app-lifted", fields);
	} catch (error) {
		result.failed += 1;
		deps.logger.error("credit-recovery.finish-failed", {
			...fields,
			error: getErrorMessage(error),
		});
	}
}

/**
 * Reads the Supabase status until the project is healthy, then moves the row to `active`.
 * `restore_failed`: Supabase cannot bring the project back, and the row is `error`.
 * `moved`: another writer moved the row, for example a project delete. Rejects after the restore window.
 */
async function waitUntilActive(
	deps: CreditRecoveryDeps,
	client: NonNullable<CreditRecoveryDeps["client"]>,
	wake: BackendRef,
	/** The start of the run. The window ends 10 min after it, for every wake of the run. */
	startedAt: Date,
): Promise<"active" | "restore_failed" | "moved"> {
	// The loop ends on a healthy or failed project, or at the restore window of the daily sweep (10 min).
	while (true) {
		let status: SupabaseProjectStatus | null = null;
		try {
			// A project that Supabase deleted answers 404: the same as `REMOVED`.
			status = await projectStatusOrRemoved(client, wake);
		} catch (error) {
			// One failed read (a 429, a timeout) does not end the wait.
			deps.logger.warn("credit-recovery.poll-failed", {
				projectId: wake.projectId,
				error: getErrorMessage(error),
			});
		}
		if (status === "ACTIVE_HEALTHY") {
			// False when another writer ended the restore first, for example the Cloud tab. The re-read tells.
			await deps.backends.markRestored(wake.projectId);
			const row = await deps.backends.findWakeState(wake.projectId);
			return row?.status === "active" && row.ref === wake.ref
				? "active"
				: "moved";
		}
		if (status === "RESTORE_FAILED" || status === "REMOVED") {
			// Supabase does not bring this project back by itself; `error` ends the `restoring` state.
			await deps.backends.markRestoreFailed(wake.projectId, status);
			return "restore_failed";
		}
		if (stuckRestoreCutoff(deps.now()) >= startedAt) {
			throw new Error(
				`The backend is still ${status ?? "unread"} at the end of the restore window`,
			);
		}
		await deps.sleep(WAKE_POLL_MS);
	}
}

/**
 * Composes the repositories, the Supabase client, and the suspension service for
 * the Trigger worker. `close` quits the Redis client of the Supabase rate limiter;
 * the task ends the `db` pool in its `finally`.
 */
export function createCreditRecoveryRuntime(
	db: TriggerDatabase,
	/** `ctx.environment.type` of the run. */
	environmentType: string,
) {
	const backends = new AppBackendsRepository(db);
	// The process logger: the Trigger Sentry client drops `Sentry.logger` lines.
	const supabase = supabaseWorkerClientFromEnv(env, backends, logger);
	return {
		run: (payer: CreditOwner) =>
			runCreditRecovery(
				{
					backends,
					billingDisabled: env.GENERATION_BILLING_MODE === "off",
					captureException: (error, tags) => {
						Sentry.captureException(error, { tags });
					},
					client: supabase.client,
					credits: new CreditsService(new CreditsRepository(db)),
					environmentType,
					hosting: new AppHostingRepository(db),
					logger,
					namespace: env.CLOUDFLARE_W4P_NAMESPACE,
					now: () => new Date(),
					sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
					suspension: new PublicationSuspensionService(
						new AdminRepository(db),
						new DomainRoutingService(new DomainsRepository(db)),
						new AuditEventsService(new AuditEventsRepository(db), logger),
						r2DesktopReleaseObjects,
						new DesktopBuildsRepository(db),
					),
				},
				payer,
			),
		close: () => supabase.close(),
	};
}
