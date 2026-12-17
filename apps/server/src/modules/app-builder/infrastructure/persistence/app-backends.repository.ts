/**
 * Read and write of the `app_backends` row of one project (D18).
 * `BackendsService` writes the `creating` row under the backend limit: a new
 * row, or a retry of an `error` row. The `provision-backend` runtime marks
 * it created, active, or error, only while the row holds its request key.
 * The lifecycle (WANDIT-184) stamps activity, pauses, restores, and deletes
 * through compare-and-set writes. The hosting meter moves the hosting
 * cursor with a compare-and-set write too. The unique index
 * `app_backends_projectId_uq` keeps one row per project.
 */
import { Inject, Injectable } from "@nestjs/common";
import type { SupabaseProjectStatus } from "@wandit/contracts";
import { and, eq, inArray, isNull, lt, ne, or, sql } from "@wandit/db";
import {
	type appBackendPauseReason,
	type appBackendStatus,
	appBackends,
} from "@wandit/db/schema/app-backends";
import { builderTurns } from "@wandit/db/schema/builder-turns";
import { deployments } from "@wandit/db/schema/deployments";
import { projects } from "@wandit/db/schema/projects";
import { sandboxSessions } from "@wandit/db/schema/sandbox-sessions";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import {
	type CreditOwner,
	creditOwnerLockValue,
} from "../../../credits/domain/credit-owner";
import type {
	BackendEntitlement,
	BackendLifecycleFacts,
	BackendRefusal,
} from "../../domain/backend-lifecycle";

/** The `app_backend_status` enum values the schema declares. */
export type AppBackendStatus = (typeof appBackendStatus.enumValues)[number];

/** Why a pause stopped the project: `idle` or `no_credits`. The `app_backend_pause_reason` enum. */
export type BackendPauseReason =
	(typeof appBackendPauseReason.enumValues)[number];

/** The facts of one row that the `credit-recovery` task reads before it wakes a backend. */
export type BackendWakeState = {
	status: AppBackendStatus;
	/** The Supabase project ref; null while provisioning runs. */
	ref: string | null;
	/** Why the last pause stopped the project; null when no pause did, or before migration 0111. */
	pauseReason: BackendPauseReason | null;
};

/** The `app_backends` columns the provisioning flow reads and writes. */
export type AppBackendRow = {
	id: string;
	projectId: string;
	userId: string;
	organizationId: string | null;
	/** The 20-letter Supabase project ref; null until the create call answers. */
	ref: string | null;
	/** Supabase region of the project, for example "eu-west-3". D8 picks it from the user IP. */
	region: string;
	/** Id of the wandit organization on the Supabase platform account; null until create answers. */
	orgId: string | null;
	status: AppBackendStatus;
	/** Public anon key the app uses in the browser. Not a secret; null until active. */
	anonKey: string | null;
	/** Postgres host of the Supabase project; null until the project reports one. */
	dbHost: string | null;
	/** Dedupe key of the provision request; the task idempotency key derives from it. */
	requestKey: string;
	/** Trigger.dev run id of the provision task. */
	triggerRunId: string | null;
	/** Machine failure code of the last failed run; null while healthy. */
	failureCode: string | null;
};

/** Failure details `markError` stores on the row. */
export type AppBackendFailure = {
	/** Human-readable reason, from `getErrorMessage`. */
	error: string;
	/** Machine code, for example `backend_provision_timeout`. */
	failureCode: string;
	/** Coarse failure family for admin filtering. */
	failureKind: "timeout" | "provider" | "internal" | "config";
	/** Which layer failed: the Supabase API, the network, or the task. */
	failureSource: "supabase_api" | "network" | "task";
	/** External provider that reported the failure; null for task-side errors. */
	failureProvider: "supabase" | null;
	/** Raw message the provider returned; null without one. */
	failureProviderMessage: string | null;
	/** Provider-side request id for support lookups; null without one. */
	failureRequestId: string | null;
	/** Sentry event id of the captured failure; null when capture failed. */
	sentryEventId: string | null;
};

/**
 * One row the backend lifecycle sweep reads: the facts of the pure rules,
 * the hosting cursor, and the ids the sweep writes with. Its own
 * projection, so the other readers keep `APP_BACKEND_COLUMNS`.
 */
export type BackendLifecycleRow = BackendLifecycleFacts & {
	id: string;
	projectId: string;
	/** The project owner; the hosting meter debits this user when the row has no org. */
	userId: string;
	organizationId: string | null;
	/** The Supabase project ref; the query reads only rows that have one. */
	ref: string;
	/**
	 * Last write of the row. On a `restoring` row it is the restore start:
	 * every other write to a `restoring` row also moves it out of `restoring`.
	 */
	updatedAt: Date;
	/** When the sweep paused the project; on an `error` or `deleting` row, when it paused or found the project stopped. */
	pausedAt: Date | null;
	/** Hosting is billed up to this time; null when the row has no time left to bill. */
	computeBilledThrough: Date | null;
	/** The UTC month `yyyy-mm` of `mauBilled`; null before the first auth user bill. */
	mauMonth: string | null;
	/** Auth users of `mauMonth` that hosting events already billed. */
	mauBilled: number;
};

/**
 * One active unpublished backend that has stayed silent past the short idle
 * cutoff. `sandbox-idle-sweep` reads it every 5 minutes to pause idle draft
 * databases without depending on a specific sandbox provider.
 */
export type UnpublishedIdleBackendRow = {
	id: string;
	projectId: string;
	/** The Supabase project ref; the query reads only rows that have one. */
	ref: string;
	organizationId: string | null;
	userId: string;
};

/** Answer of `writeCreatingWithinLimit`. */
export type WriteCreatingOutcome =
	| {
			/**
			 * `inserted`: this call wrote a new row. `retried`: this call moved
			 * an `error` row back to `creating`. `exists`: the row is in another
			 * status, and this call changed nothing.
			 */
			kind: "inserted" | "retried" | "exists";
			row: AppBackendRow;
	  }
	| { kind: "refused"; refusal: BackendRefusal };

// A read or a write that runs on the pool or inside one transaction.
type AppBackendsClient =
	| Database
	| Parameters<Parameters<Database["transaction"]>[0]>[0];

// The statuses that still hold a Supabase project for the owner. The
// schema comment of `app_backend_status` names the same four.
const OWNED_STATUSES: AppBackendStatus[] = [
	"creating",
	"active",
	"paused",
	"restoring",
];

// The columns every reader selects and the insert returns. A narrower
// projection than `$inferSelect`: the secret-row ids, the timestamps,
// provider, error, and the failure detail columns stay unread.
const APP_BACKEND_COLUMNS = {
	id: appBackends.id,
	projectId: appBackends.projectId,
	userId: appBackends.userId,
	organizationId: appBackends.organizationId,
	ref: appBackends.ref,
	region: appBackends.region,
	orgId: appBackends.orgId,
	status: appBackends.status,
	anonKey: appBackends.anonKey,
	dbHost: appBackends.dbHost,
	requestKey: appBackends.requestKey,
	triggerRunId: appBackends.triggerRunId,
	failureCode: appBackends.failureCode,
};

@Injectable()
export class AppBackendsRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/** The backend row of one project, or null when none was written. */
	async findByProjectId(projectId: string): Promise<AppBackendRow | null> {
		const [row] = await this.db
			.select(APP_BACKEND_COLUMNS)
			.from(appBackends)
			.where(eq(appBackends.projectId, projectId))
			.limit(1);

		return row ?? null;
	}

	/** The wake facts of the backend of one project, or null when it has no row. */
	async findWakeState(projectId: string): Promise<BackendWakeState | null> {
		const [row] = await this.db
			.select({
				pauseReason: appBackends.pauseReason,
				ref: appBackends.ref,
				status: appBackends.status,
			})
			.from(appBackends)
			.where(eq(appBackends.projectId, projectId))
			.limit(1);

		return row ?? null;
	}

	/**
	 * Writes the `creating` row of a project when `check` accepts the payer's
	 * count of owned backends: a new row, or a retry of an `error` row with
	 * the new request key. One transaction under a per-payer advisory lock:
	 * the project row check, the count, and the write.
	 */
	async writeCreatingWithinLimit(
		input: {
			projectId: string;
			userId: string;
			organizationId: string | null;
			region: string;
			/** New dedupe key; a retry replaces the old key, so a run of the old key exits. */
			requestKey: string;
		},
		/** The payer whose backends count against the limit: the org, else the user. */
		owner: CreditOwner,
		/** The limit rule: `assertBackendEntitlement` bound to the payer's `backendLimitFor`. */
		check: (ownedBackends: number) => BackendEntitlement,
	): Promise<WriteCreatingOutcome> {
		return this.db.transaction(async (tx) => {
			// Two parallel creates or retries of one payer must not both pass
			// the backend limit, and two retry clicks must not both start a run.
			// The prefix keeps this lock apart from the credit lock.
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`app-backends:${creditOwnerLockValue(owner)}`}))`,
			);
			// A second call for the same project answers its row, not a refusal.
			const [existing] = await tx
				.select(APP_BACKEND_COLUMNS)
				.from(appBackends)
				.where(eq(appBackends.projectId, input.projectId))
				.limit(1);
			if (existing !== undefined && existing.status !== "error") {
				return { kind: "exists", row: existing };
			}
			// An `error` row is not in the count, and the retry adds it again,
			// so a retry passes the same limit check as a new row.
			const entitlement = check(await this.countActiveForOwner(owner, tx));
			if (!entitlement.allowed) {
				return { kind: "refused", refusal: entitlement };
			}
			if (existing !== undefined) {
				return this.retryErrorRow(tx, existing, input);
			}
			const [row] = await tx
				.insert(appBackends)
				.values({
					projectId: input.projectId,
					userId: input.userId,
					organizationId: input.organizationId,
					region: input.region,
					requestKey: input.requestKey,
					status: "creating",
				})
				.returning(APP_BACKEND_COLUMNS);
			if (row === undefined) {
				throw new Error(
					`app_backends insert returned no row for project ${input.projectId}`,
				);
			}
			return { kind: "inserted", row };
		});
	}

	// Moves an `error` row back to `creating` with a compare-and-set on the
	// status. The ref stays: the next run reuses or cleans that Supabase
	// project, so a retry never leaves a second paid project. A row without a
	// ref takes the new region, so a region override reaches the next create.
	private async retryErrorRow(
		tx: AppBackendsClient,
		existing: AppBackendRow,
		input: { region: string; requestKey: string },
	): Promise<WriteCreatingOutcome> {
		const [row] = await tx
			.update(appBackends)
			.set({
				error: null,
				failureCode: null,
				failureKind: null,
				failureProvider: null,
				failureProviderMessage: null,
				failureRequestId: null,
				failureSource: null,
				// The sweep marks a stopped project of an `error` row here; the
				// new run owns the project again.
				pausedAt: null,
				region: existing.ref === null ? input.region : existing.region,
				requestKey: input.requestKey,
				sentryEventId: null,
				status: "creating",
				triggerRunId: null,
			})
			.where(
				and(
					eq(appBackends.projectId, existing.projectId),
					eq(appBackends.status, "error"),
				),
			)
			.returning(APP_BACKEND_COLUMNS);
		// A writer outside the payer lock (the project delete) moved the row
		// first, so this call starts nothing.
		return row === undefined
			? { kind: "exists", row: existing }
			: { kind: "retried", row };
	}

	/**
	 * Stores the run id the trigger call returned. No CAS: the API writes
	 * this once, right after `tasks.trigger` answers.
	 */
	async setTriggerRunId(
		projectId: string,
		triggerRunId: string,
	): Promise<void> {
		await this.db
			.update(appBackends)
			.set({ triggerRunId })
			.where(eq(appBackends.projectId, projectId));
	}

	/**
	 * Stores the ref and the platform org id after a successful create call.
	 * The status stays `creating` until the project reports healthy. A
	 * `deleting` row also gets the ref, so the sweep deletes the project.
	 * Answers false when a retry gave the row another request key first.
	 */
	async markCreated(
		projectId: string,
		/** Request key of the run; a run of an old key writes nothing. */
		requestKey: string,
		/** `orgId` is null for a project the run adopted: the list answer has no org id. */
		input: { ref: string; orgId: string | null },
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({ ref: input.ref, orgId: input.orgId })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.requestKey, requestKey),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Stores the id of a `system` row of `project_secrets` that holds a
	 * Supabase key. Callers: the provision runtime and the Cloud storage
	 * routes. The id of a (project, name) row never changes, so a repeat
	 * write is a no-op.
	 */
	async setSecretId(
		projectId: string,
		column: "serviceRoleSecretId" | "dbPasswordSecretId",
		/** `project_secrets.id` of the system row. */
		secretId: string,
	): Promise<void> {
		await this.db
			.update(appBackends)
			.set(
				column === "serviceRoleSecretId"
					? { serviceRoleSecretId: secretId }
					: { dbPasswordSecretId: secretId },
			)
			.where(eq(appBackends.projectId, projectId));
	}

	/**
	 * Marks the backend ready: stores the anon key, the host, and the
	 * activity stamp, starts the hosting cursor, and clears the failure
	 * columns of an earlier failed run. A `deleting` row stays `deleting`,
	 * and the answer is false. A run whose request key a retry replaced also
	 * gets false.
	 */
	async markActive(
		projectId: string,
		/** Request key of the run; a run of an old key writes nothing. */
		requestKey: string,
		input: { anonKey: string; dbHost: string; lastActiveAt: Date },
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({
				anonKey: input.anonKey,
				dbHost: input.dbHost,
				// Hosting billing starts when the backend can serve.
				computeBilledThrough: input.lastActiveAt,
				error: null,
				failureCode: null,
				failureKind: null,
				failureProvider: null,
				failureProviderMessage: null,
				failureRequestId: null,
				failureSource: null,
				lastActiveAt: input.lastActiveAt,
				// A new project serves: no pause stopped it.
				pauseReason: null,
				sentryEventId: null,
				status: "active",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.requestKey, requestKey),
					// A project delete during provisioning wins: the sweep must still
					// delete the Supabase project after the grace window.
					ne(appBackends.status, "deleting"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves a `paused` row to `restoring` with a compare-and-set, and clears
	 * `pausedAt` and the hosting cursor: the restore call went out. A failed
	 * wake then ends as an `error` row without the mark, so the sweep checks
	 * its project. Answers false when the row is not `paused`, so a second
	 * restore click starts nothing. Callers: `CloudService.restoreBackend`
	 * and the turn wake.
	 */
	async markRestoring(projectId: string): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({
				// With `pausedAt` cleared, the old cursor lets a delete during the
				// restore bill the paused hours. `markRestored` starts a new cursor.
				// The sweep bills the window at the pause, so only a failed close loses time (see `closeHostingAtPause`).
				computeBilledThrough: null,
				pausedAt: null,
				status: "restoring",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "paused"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Marks the backend failed and stores the eight failure columns. A
	 * `deleting` row stays `deleting`, so the sweep still deletes it. A row
	 * that a retry gave another request key stays as it is.
	 */
	async markError(
		projectId: string,
		/** Request key of the failed run or start; an old key writes nothing. */
		requestKey: string,
		failure: AppBackendFailure,
	): Promise<void> {
		await this.db
			.update(appBackends)
			.set({
				error: failure.error,
				failureCode: failure.failureCode,
				failureKind: failure.failureKind,
				failureProvider: failure.failureProvider,
				failureProviderMessage: failure.failureProviderMessage,
				failureRequestId: failure.failureRequestId,
				failureSource: failure.failureSource,
				sentryEventId: failure.sentryEventId,
				status: "error",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.requestKey, requestKey),
					ne(appBackends.status, "deleting"),
				),
			);
	}

	/**
	 * Stamps `lastActiveAt` on an `active` row; another status stays as it
	 * is. The pause sweep reads the stamp. Callers: the turn end, the
	 * publish, the Cloud tab reads, and the agent backend tools.
	 */
	async touchActive(projectId: string): Promise<void> {
		await this.db
			.update(appBackends)
			.set({ lastActiveAt: new Date() })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "active"),
				),
			);
	}

	/**
	 * Moves an `active` row to `paused` and sets `pausedAt` and the reason, with a
	 * compare-and-set. Answers false when the row left `active` first. The
	 * pause sweeps and the zero-credit pause call it after the Supabase pause call.
	 */
	async markPaused(
		projectId: string,
		/** `no_credits` lets the `credit-recovery` task wake the backend after a top-up. */
		reason: BackendPauseReason,
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({ pausedAt: new Date(), pauseReason: reason, status: "paused" })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "active"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves a `restoring` row back to `active` after Supabase reports
	 * `ACTIVE_HEALTHY`. Clears `pausedAt` and the pause reason, and stamps activity:
	 * a wake is a user coming back. Starts the hosting cursor again. Answers false
	 * when the row left `restoring` first.
	 */
	async markRestored(projectId: string): Promise<boolean> {
		const now = new Date();
		const rows = await this.db
			.update(appBackends)
			.set({
				// A new active interval starts; `markRestoring` cleared the old cursor.
				computeBilledThrough: now,
				lastActiveAt: now,
				pausedAt: null,
				pauseReason: null,
				status: "active",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "restoring"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves a `restoring` row to `error` with the code
	 * `backend_restore_failed`, when Supabase reports `RESTORE_FAILED` or
	 * `REMOVED`. Without it the row stays `restoring` for ever.
	 */
	async markRestoreFailed(
		projectId: string,
		/** The Supabase project status that ended the restore. */
		providerStatus: "RESTORE_FAILED" | "REMOVED",
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({
				error: `Supabase reported ${providerStatus} during the restore`,
				failureCode: "backend_restore_failed",
				failureKind: "provider",
				failureProvider: "supabase",
				failureProviderMessage: providerStatus,
				failureRequestId: null,
				failureSource: "supabase_api",
				// A restore call went out, so the idle-pause mark is stale; the
				// sweep must check this project.
				pausedAt: null,
				sentryEventId: null,
				status: "error",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "restoring"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves a `restoring` row that entered `restoring` before
	 * `restoringBefore` to `error` with `backend_restore_failed`. Callers:
	 * the pause sweep and the Cloud tab read, for a project that Supabase
	 * never brings up. Answers false for a younger restore or a moved row.
	 */
	async markRestoreTimedOut(
		projectId: string,
		/** From `stuckRestoreCutoff`; a restore that started later stays. */
		restoringBefore: Date,
		/** The Supabase project status at the timeout, for support. */
		providerStatus: SupabaseProjectStatus,
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({
				error: `The restore did not finish; Supabase still reported ${providerStatus}`,
				failureCode: "backend_restore_failed",
				failureKind: "timeout",
				failureProvider: "supabase",
				failureProviderMessage: providerStatus,
				failureRequestId: null,
				failureSource: "supabase_api",
				// A restore call went out, so the idle-pause mark is stale; the
				// sweep must check this project.
				pausedAt: null,
				sentryEventId: null,
				status: "error",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "restoring"),
					// `updatedAt` of a `restoring` row is the restore start. The
					// check also stops a write on a new restore of the same row.
					lt(appBackends.updatedAt, restoringBefore),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves a `creating` row whose last write is older than `createdBefore`
	 * to `error` with `backend_provision_timeout`: its run never started, or
	 * stopped before a status write. The Cloud tab read calls it, so the
	 * user gets "Try again". Answers false for a younger row or a moved row.
	 */
	async markCreatingTimedOut(
		projectId: string,
		/** From `stuckCreatingCutoff`; a row written later stays `creating`. */
		createdBefore: Date,
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({
				error: "The provisioning run did not finish",
				failureCode: "backend_provision_timeout",
				failureKind: "timeout",
				failureProvider: null,
				failureProviderMessage: null,
				failureRequestId: null,
				failureSource: "task",
				sentryEventId: null,
				status: "error",
			})
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "creating"),
					// Every write of a run (the ref, the secret ids) moves `updatedAt`,
					// so only a row with no write for the whole window matches.
					lt(appBackends.updatedAt, createdBefore),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Records on an `error` row that its Supabase project does not run: the
	 * sweep paused it, or found it stopped or gone. The sweep then skips the
	 * row, and a retry clears the mark. Answers false when the row moved.
	 */
	async markErrorProjectStopped(projectId: string): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({ pausedAt: new Date() })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "error"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Records on a `deleting` row that its Supabase project does not run: the
	 * sweep paused it or found it stopped. The sweep then skips the row until
	 * the grace delete. Answers false when the row already has the mark.
	 */
	async markDeletingProjectStopped(projectId: string): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({ pausedAt: new Date() })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "deleting"),
					isNull(appBackends.pausedAt),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves the row of a deleted project to `deleting` and sets
	 * `deletingAt`; the grace window counts from it. Answers false when the
	 * row was already `deleting`, so a second delete keeps the first stamp.
	 */
	async markDeleting(projectId: string): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({ deletingAt: new Date(), status: "deleting" })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					ne(appBackends.status, "deleting"),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Records the Supabase delete: the row stays `deleting` and loses its
	 * ref. A `deleting` row without a ref is the terminal state. Answers
	 * false when the row no longer holds `ref`.
	 */
	async markDeleted(projectId: string, ref: string): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set({ ref: null })
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.status, "deleting"),
					eq(appBackends.ref, ref),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * Moves the hosting cursor from `from` to `to` after the hosting meter
	 * debits one window, and stores the billed auth users when `mau` is set.
	 * A compare-and-set: false means another writer moved the cursor first,
	 * for example a restore.
	 */
	async advanceHostingCursor(
		projectId: string,
		/** The cursor the meter read; the start of the billed window. */
		from: Date,
		/** The end of the billed window; null when the window closes the hosting. */
		to: Date | null,
		/** The UTC month `yyyy-mm` and its billed auth users; null keeps both columns. */
		mau: { month: string; billed: number } | null,
	): Promise<boolean> {
		const rows = await this.db
			.update(appBackends)
			.set(
				mau === null
					? { computeBilledThrough: to }
					: {
							computeBilledThrough: to,
							mauBilled: mau.billed,
							mauMonth: mau.month,
						},
			)
			.where(
				and(
					eq(appBackends.projectId, projectId),
					eq(appBackends.computeBilledThrough, from),
				),
			)
			.returning({ id: appBackends.id });

		return rows.length > 0;
	}

	/**
	 * The rows the daily sweep acts on, all with a ref: every `active` row
	 * (the hosting meter bills it, the idle rule picks the idle ones), every
	 * `creating`, `restoring`, and `deleting` row, the `error` rows the sweep
	 * has not marked stopped, every row with unbilled hosting time, and every
	 * row of a soft-deleted project. Without a ref no Supabase project exists.
	 * The zero-credit pause passes one payer and gets only the rows of that payer.
	 */
	async listLifecycleCandidates(
		/** The pool whose backends to read; the daily sweep omits it and reads every pool. */
		payer?: CreditOwner,
	): Promise<BackendLifecycleRow[]> {
		// LIMIT: one query reads every running backend and every candidate row.
		// Upgrade: page by id when the backends reach tens of thousands.
		const rows = await this.db
			.select({
				computeBilledThrough: appBackends.computeBilledThrough,
				createdAt: appBackends.createdAt,
				deletingAt: appBackends.deletingAt,
				id: appBackends.id,
				lastActiveAt: appBackends.lastActiveAt,
				mauBilled: appBackends.mauBilled,
				mauMonth: appBackends.mauMonth,
				organizationId: appBackends.organizationId,
				pausedAt: appBackends.pausedAt,
				projectDeletedAt: projects.deletedAt,
				projectId: appBackends.projectId,
				updatedAt: appBackends.updatedAt,
				userId: appBackends.userId,
				// `deployments` holds the live publish of V1 pages and, from
				// WANDIT-178, of V2 apps: at most one `active` row per project.
				// The predicate is one nested chunk: a bare column in a `sql`
				// template can lose its table name, and then matches any row.
				published: sql<boolean>`exists (select 1 from ${deployments} where ${and(
					eq(deployments.projectId, appBackends.projectId),
					eq(deployments.status, "active"),
				)})`,
				ref: appBackends.ref,
				status: appBackends.status,
			})
			.from(appBackends)
			// The FK cascades from `projects`, so the join drops no row.
			.innerJoin(projects, eq(projects.id, appBackends.projectId))
			.where(
				and(
					payer === undefined ? undefined : this.ownerPredicate(payer),
					sql`${appBackends.ref} IS NOT NULL`,
					or(
						eq(appBackends.status, "active"),
						inArray(appBackends.status, ["creating", "restoring", "deleting"]),
						and(eq(appBackends.status, "error"), isNull(appBackends.pausedAt)),
						sql`${projects.deletedAt} IS NOT NULL`,
						// A paused row still owes the hosting time up to its pause.
						sql`${appBackends.computeBilledThrough} IS NOT NULL`,
					),
				),
			);

		// The where clause drops null refs; the loop narrows the type for the caller.
		return rows.flatMap((row) =>
			row.ref === null ? [] : [{ ...row, ref: row.ref }],
		);
	}

	/**
	 * Active backends of unpublished projects with no backend, turn, or sandbox
	 * activity since `idleBefore`. Uses only provider-agnostic DB tables so
	 * switching sandbox providers never changes the pause rule.
	 */
	async listUnpublishedIdleCandidates(
		/** Pause only backends whose last activity and sandbox activity precede this cutoff. */
		idleBefore: Date,
		/** Maximum rows to pause in one 5-minute sweep tick. */
		limit: number,
	): Promise<UnpublishedIdleBackendRow[]> {
		const rows = await this.db
			.select({
				id: appBackends.id,
				organizationId: appBackends.organizationId,
				projectId: appBackends.projectId,
				ref: appBackends.ref,
				userId: appBackends.userId,
			})
			.from(appBackends)
			.innerJoin(
				projects,
				and(eq(projects.id, appBackends.projectId), isNull(projects.deletedAt)),
			)
			.where(
				and(
					eq(appBackends.status, "active"),
					sql`${appBackends.ref} IS NOT NULL`,
					// Published apps stay awake on the normal hosting lifecycle, never the 1-hour draft rule.
					sql`not exists (select 1 from ${deployments} where ${and(
						eq(deployments.projectId, appBackends.projectId),
						eq(deployments.status, "active"),
					)})`,
					// Never pause while a turn is queued, waiting, running, or cancelling.
					sql`not exists (select 1 from ${builderTurns} where ${and(
						eq(builderTurns.projectId, appBackends.projectId),
						inArray(builderTurns.status, [
							"queued",
							"running",
							"waiting",
							"cancelling",
						]),
					)})`,
					// Provider-agnostic check: keep the DB awake while any live sandbox saw activity within the window.
					sql`not exists (select 1 from ${sandboxSessions} where ${and(
						eq(sandboxSessions.projectId, appBackends.projectId),
						inArray(sandboxSessions.status, ["creating", "running"]),
						sql`coalesce(${sandboxSessions.lastActiveAt}, ${sandboxSessions.updatedAt}) >= ${idleBefore}`,
					)})`,
					// Wait at least the idle window after creation, last restore, or last backend touch.
					sql`coalesce(${appBackends.lastActiveAt}, ${appBackends.createdAt}) < ${idleBefore}`,
				),
			)
			.limit(limit);

		// The where clause drops null refs; the loop narrows the type for the caller.
		return rows.flatMap((row) =>
			row.ref === null ? [] : [{ ...row, ref: row.ref }],
		);
	}

	/**
	 * Counts the backends one owner holds: `creating`, `active`, `paused`,
	 * or `restoring`, on a project that is not soft-deleted. The backend
	 * limit check reads it. An org owner counts the org rows only.
	 */
	async countActiveForOwner(
		owner: CreditOwner,
		/** The pool, or the transaction of `writeCreatingWithinLimit`. */
		client: AppBackendsClient = this.db,
	): Promise<number> {
		const [row] = await client
			.select({ total: sql<number>`count(*)::int` })
			.from(appBackends)
			// A backend of a deleted project never blocks a new one, also when its
			// row predates the `deleting` step.
			.innerJoin(
				projects,
				and(eq(projects.id, appBackends.projectId), isNull(projects.deletedAt)),
			)
			.where(
				and(
					this.ownerPredicate(owner),
					inArray(appBackends.status, OWNED_STATUSES),
				),
			);

		return row?.total ?? 0;
	}

	// Same owner split as `SubscriptionsRepository.findActiveByOwner`: a
	// personal read must not see the rows of an org the user created.
	private ownerPredicate(owner: CreditOwner) {
		return owner.type === "user"
			? and(
					eq(appBackends.userId, owner.userId),
					isNull(appBackends.organizationId),
				)
			: eq(appBackends.organizationId, owner.organizationId);
	}
}
