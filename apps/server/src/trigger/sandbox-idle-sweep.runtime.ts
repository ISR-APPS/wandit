/**
 * Idle-sweep runtime: stops running sandboxes with no activity for
 * `SANDBOX_IDLE_STOP_MINUTES` and pauses unpublished Supabase backends idle for
 * `UNPUBLISHED_BACKEND_IDLE_PAUSE_MINUTES`. `sandbox-idle-sweep.task.ts` calls
 * it through `createSandboxIdleSweepRuntime`; the spec calls
 * `runSandboxIdleSweep` with fakes. No Nest here — Trigger workers compose
 * dependencies by hand.
 */
import type { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import type {
	SandboxLogger,
	SandboxProvider,
} from "../modules/app-builder/domain/ports/sandbox-provider";
import type { TurnLock } from "../modules/app-builder/domain/ports/turn-lock";
import { LoggingRepoRestorer } from "../modules/app-builder/infrastructure/git/logging-repo-restorer";
import { AppBackendsRepository } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import { AuditEventsRepository } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { SandboxSessionsRepository } from "../modules/app-builder/infrastructure/persistence/sandbox-sessions.repository";
import { RedisTurnLock } from "../modules/app-builder/infrastructure/redis/redis-turn-lock";
import { createSandboxProvider } from "../modules/app-builder/infrastructure/sandbox/sandbox-provider.factory";
import {
	ArchiveTemplateInit,
	TEMPLATE_ARCHIVE_DIR,
} from "../modules/app-builder/infrastructure/sandbox/template-init";
import {
	type SupabaseManagementClient,
	supabaseWorkerClientFromEnv,
} from "../modules/app-builder/infrastructure/supabase/supabase-management.client";

type TriggerDatabase = ReturnType<typeof createDb>;

/**
 * 15 minutes of silence marks a sandbox idle. `lastActiveAt` moves during a
 * turn and on each preview-token mint. An open preview mints every 14
 * minutes, so an old value means no turn and no open preview.
 */
export const SANDBOX_IDLE_STOP_MINUTES = 15;
const SANDBOX_IDLE_STOP_MS = SANDBOX_IDLE_STOP_MINUTES * 60_000;

/** Max concurrent `provider.stop` calls per sweep; bounds vendor API pressure under a spike. */
export const SANDBOX_IDLE_STOP_CONCURRENCY = 10;

/**
 * 60 minutes of silence pauses an unpublished Supabase backend. Keeps a
 * 2-hour prototype session near 0.09 USD instead of 1.50 USD, and works with
 * any sandbox provider because eligibility reads `sandbox_sessions` in Postgres.
 */
export const UNPUBLISHED_BACKEND_IDLE_PAUSE_MINUTES = 60;
const UNPUBLISHED_BACKEND_IDLE_PAUSE_MS =
	UNPUBLISHED_BACKEND_IDLE_PAUSE_MINUTES * 60_000;

/** Max concurrent Supabase `pauseProject` calls per 5-minute tick. */
export const UNPUBLISHED_BACKEND_PAUSE_CONCURRENCY = 5;

// LIMIT: pauses at most 50 unpublished idle backends per 5-minute tick. Upgrade: cursor paging if launch spikes exceed 600/hour.
/** Batch size for unpublished idle backends per sweep tick. */
export const UNPUBLISHED_BACKEND_PAUSE_BATCH = 50;

// Only environments that own their Supabase projects pause idle backends.
const BACKEND_PAUSE_ENVIRONMENTS = new Set(["PRODUCTION", "STAGING"]);

/** Dependencies for the optional 1-hour unpublished Supabase idle-pause step. */
export type UnpublishedBackendPauseDeps = {
	/** Writes `backend.paused` audit rows after a successful pause. */
	auditEvents: Pick<AuditEventsRepository, "insert">;
	/** Queries idle unpublished backends and marks them paused. */
	backends: Pick<
		AppBackendsRepository,
		"listUnpublishedIdleCandidates" | "markPaused"
	>;
	/** Supabase Management API client; null when platform tokens are unset. */
	client: Pick<SupabaseManagementClient, "pauseProject"> | null;
	/** `ctx.environment.type` of the Trigger run; only PRODUCTION and STAGING pause. */
	environmentType: string;
};

/** The slice of the sweep the spec fakes. */
export type SandboxIdleSweepDeps = {
	/** Provider stop; the real one also marks the row itself. */
	provider: Pick<SandboxProvider, "stop">;
	/** The `sandbox_sessions` queries the sweep runs. */
	sessions: Pick<
		SandboxSessionsRepository,
		"listIdleSince" | "markError" | "markStopped"
	>;
	/** The per-project turn lock; a held lock means a live turn. */
	turnLock: Pick<TurnLock, "holder">;
	logger: SandboxLogger;
	/** Clock injection for specs; production reads `new Date()`. */
	now?: () => Date;
	/** Optional 1-hour unpublished Supabase idle-pause step; omitted in sandbox-only specs. */
	unpublishedBackends?: UnpublishedBackendPauseDeps;
};

/**
 * Stops every idle running sandbox, then pauses unpublished Supabase backends
 * silent for 1 hour. A row whose project holds the turn lock is skipped. One
 * failure logs and the sweep continues — a single bad row must not keep the
 * others alive.
 */
export async function runSandboxIdleSweep(deps: SandboxIdleSweepDeps): Promise<{
	backendsFailed: number;
	backendsPaused: number;
	backendsSkipped: number;
	failed: number;
	skipped: number;
	stopped: number;
	total: number;
}> {
	const now = deps.now?.() ?? new Date();
	const cutoff = new Date(now.getTime() - SANDBOX_IDLE_STOP_MS);
	const idle = await deps.sessions.listIdleSince(cutoff);
	let stopped = 0;
	let failed = 0;
	let skipped = 0;
	let nextIndex = 0;
	// Bounded pool stops spikes fast without overloading the sandbox provider API.
	const workerCount = Math.min(SANDBOX_IDLE_STOP_CONCURRENCY, idle.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < idle.length) {
				const row = idle[nextIndex];
				nextIndex += 1;
				if (row === undefined) {
					return;
				}
				const fields = {
					projectId: row.projectId,
					sandboxId: row.providerSandboxId ?? "",
				};
				// A turn can run 60 minutes without touching `lastActiveAt`; the
				// lock says a turn is live. A failed lock read fails the run, not
				// the row — stopping blind could kill a live turn.
				if ((await deps.turnLock.holder(row.projectId)) !== null) {
					skipped += 1;
					deps.logger.info("sandbox.idle-sweep.skipped-live-turn", fields);
					continue;
				}
				try {
					await deps.provider.stop(row.projectId);
					// The real provider marks the row too; this write covers a
					// provider that does not persist and is a no-op on a row
					// already stopped.
					await deps.sessions.markStopped(row.id, now);
					deps.logger.info("sandbox.idle-sweep.stopped", fields);
					stopped += 1;
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					await deps.sessions.markError(row.id, message);
					deps.logger.warn("sandbox.idle-sweep.stop-failed", {
						...fields,
						error: message,
					});
					failed += 1;
				}
			}
		}),
	);

	const backendCounts = await pauseIdleUnpublishedBackends(deps, now);
	return {
		...backendCounts,
		failed,
		skipped,
		stopped,
		total: idle.length,
	};
}

// Pauses unpublished Supabase backends silent for 1 hour in PRODUCTION/STAGING.
async function pauseIdleUnpublishedBackends(
	deps: SandboxIdleSweepDeps,
	now: Date,
): Promise<{
	backendsFailed: number;
	backendsPaused: number;
	backendsSkipped: number;
}> {
	const config = deps.unpublishedBackends;
	if (
		config === undefined ||
		config.client === null ||
		!BACKEND_PAUSE_ENVIRONMENTS.has(config.environmentType)
	) {
		return { backendsFailed: 0, backendsPaused: 0, backendsSkipped: 0 };
	}
	const client = config.client;
	const cutoff = new Date(now.getTime() - UNPUBLISHED_BACKEND_IDLE_PAUSE_MS);
	const candidates = await config.backends.listUnpublishedIdleCandidates(
		cutoff,
		UNPUBLISHED_BACKEND_PAUSE_BATCH,
	);
	let backendsPaused = 0;
	let backendsSkipped = 0;
	let backendsFailed = 0;
	let nextIndex = 0;
	// Bounded concurrency avoids hitting Supabase Management API rate limits.
	const workerCount = Math.min(
		UNPUBLISHED_BACKEND_PAUSE_CONCURRENCY,
		candidates.length,
	);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < candidates.length) {
				const row = candidates[nextIndex];
				nextIndex += 1;
				if (row === undefined) {
					return;
				}
				const fields = { projectId: row.projectId, ref: row.ref };
				// Never pause a project while a turn or preview wake holds its lock.
				if ((await deps.turnLock.holder(row.projectId)) !== null) {
					backendsSkipped += 1;
					deps.logger.info(
						"sandbox.idle-sweep.backend-skipped-live-lock",
						fields,
					);
					continue;
				}
				try {
					await client.pauseProject({ projectId: row.projectId, ref: row.ref });
					const moved = await config.backends.markPaused(row.projectId);
					if (moved) {
						try {
							await config.auditEvents.insert({
								action: "backend.paused",
								actorUserId: null,
								metadata: { reason: "idle_unpublished", ref: row.ref },
								organizationId: row.organizationId,
								projectId: row.projectId,
								targetId: row.id,
								targetType: "app_backend",
							});
						} catch (auditError) {
							// The Supabase project is already paused; log audit failures without failing the row.
							deps.logger.warn("sandbox.idle-sweep.backend-audit-failed", {
								...fields,
								error: getErrorMessage(auditError),
							});
						}
					}
					deps.logger.info("sandbox.idle-sweep.backend-paused", fields);
					backendsPaused += 1;
				} catch (error) {
					deps.logger.warn("sandbox.idle-sweep.backend-pause-failed", {
						...fields,
						error: getErrorMessage(error),
					});
					backendsFailed += 1;
				}
			}
		}),
	);
	return { backendsFailed, backendsPaused, backendsSkipped };
}

/**
 * Composes the real repositories, sandbox provider, Supabase client, and turn
 * lock for the Trigger worker. Call `close()` in `finally` to release both
 * Redis clients.
 */
export function createSandboxIdleSweepRuntime(
	db: TriggerDatabase,
	/** `ctx.environment.type` of the run; defaults to DEVELOPMENT outside Trigger. */
	environmentType = "DEVELOPMENT",
) {
	const sessions = new SandboxSessionsRepository(db);
	const provider = createSandboxProvider({
		repoRestorer: new LoggingRepoRestorer(),
		sessions,
		templateInit: new ArchiveTemplateInit(TEMPLATE_ARCHIVE_DIR),
	});
	const turnLock = new RedisTurnLock();
	const backends = new AppBackendsRepository(db);
	const supabase = BACKEND_PAUSE_ENVIRONMENTS.has(environmentType)
		? supabaseWorkerClientFromEnv(env, backends, Sentry.logger)
		: { client: null, close: async () => undefined };
	return {
		close: async () => {
			await Promise.allSettled([turnLock.onModuleDestroy(), supabase.close()]);
		},
		sweep: () =>
			runSandboxIdleSweep({
				logger: Sentry.logger,
				provider,
				sessions,
				turnLock,
				unpublishedBackends: {
					auditEvents: new AuditEventsRepository(db),
					backends,
					client: supabase.client,
					environmentType,
				},
			}),
		turnLock,
	};
}
