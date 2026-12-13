/**
 * Sweep runtime: ends Trigger.dev and host-runner builder turns whose run
 * died, then promotes the `waiting` rows of projects with no active row.
 * `reconcile-builder-turns.task.ts` calls it every 2 minutes; the spec calls
 * `runReconcileBuilderTurns` with fakes. `endLostTurn` does the cleanup.
 */
import { runs } from "@trigger.dev/sdk";
import type { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import Redis from "ioredis";

import { createRedisConnectionOptions } from "../infrastructure/redis/redis-connection";
import { TurnPromoter } from "../modules/app-builder/application/services/turn-promotion";
import type { TurnStreamEventInput } from "../modules/app-builder/domain/ports/turn-events";
import type { TurnLock } from "../modules/app-builder/domain/ports/turn-lock";
import { hostRunIdOf } from "../modules/app-builder/domain/turn-queue";
import { createTurnTaskStarter } from "../modules/app-builder/infrastructure/host/routing-turn-task-starter";
import {
	type ActiveTurnCursor,
	type BuilderTurnRow,
	BuilderTurnsRepository,
	RECONCILE_ACTIVE_PAGE_SIZE,
} from "../modules/app-builder/infrastructure/persistence/builder-turns.repository";
import { LlmProxyRequestsRepository } from "../modules/app-builder/infrastructure/persistence/llm-proxy-requests.repository";
import { LlmSpendCounters } from "../modules/app-builder/infrastructure/redis/llm-spend-counters";
import {
	RedisTurnEventWriter,
	turnEventsKey,
} from "../modules/app-builder/infrastructure/redis/redis-turn-events";
import { RedisTurnLock } from "../modules/app-builder/infrastructure/redis/redis-turn-lock";
import { TriggerTurnTaskStarter } from "../modules/app-builder/infrastructure/trigger/trigger-turn-task-starter";
import { ChatsRepository } from "../modules/generation/infrastructure/persistence/chats.repository";

import type { BuilderTurnLogger } from "./builder-turn.runtime";
import { endLostTurn, type LostTurnDeps, type TurnLoss } from "./end-lost-turn";
import { createTriggerMetering } from "./metering.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

/**
 * 3 min: a newer row can still get its run id, or its run can still claim it.
 * A run that became final more recently can still run its own cleanup.
 */
export const SWEEP_MIN_AGE_MS = 3 * 60_000;

/**
 * 26 min: one minute past the 25 min `ttl` of `builder-turn`, and shorter
 * than the 30 min lock TTL. A run queued longer has no lock left to use.
 */
export const QUEUE_WAIT_MAX_MS = 26 * 60_000;

/** Max pages per runner kind in one sweep (50 x 100 = 5,000 rows). */
export const RECONCILE_MAX_PAGES = 50;

const RUN_LOST_ERROR =
	"The build stopped unexpectedly. Send your message again.";
const QUEUE_BUSY_ERROR = "The build queue is busy. Send your message again.";
const HOST_LOST_ERROR = "The build server restarted. Send your message again.";
// 5 s bound so a slow Redis socket fails fast instead of stalling the sweep.
const REDIS_COMMAND_TIMEOUT_MS = 5_000;

/** Redis key written by `harness-host/main.ts` while a host instance runs a turn. */
function hostRunMarkKey(turnId: string): string {
	return `builder:turn:${turnId}:host-run`;
}

/** The fields of a Trigger.dev run (`runs.retrieve`) that the sweep reads. */
export type TriggerRunState = Pick<
	Awaited<ReturnType<typeof runs.retrieve>>,
	"createdAt" | "finishedAt" | "isCompleted" | "isQueued" | "status"
>;

/** What the sweep reads and writes; the spec passes fakes. */
export type ReconcileBuilderTurnsDeps = Omit<
	LostTurnDeps,
	"appendEvents" | "lock" | "promoteNext" | "turns"
> & {
	turns: Pick<
		BuilderTurnsRepository,
		"findProjectsWithStrandedWaiting" | "findTriggerOwnedActive" | "transition"
	> &
		Partial<
			Pick<BuilderTurnsRepository, "findHostOwnedActive" | "recordUsage">
		>;
	/** The project lock. `holder` tells a handoff in progress from a lost row. */
	lock: Pick<TurnLock, "holder" | "release">;
	/** `runs.retrieve` of the Trigger SDK. A throw skips the row for this tick. */
	retrieveRun: (runId: string) => Promise<TriggerRunState>;
	/**
	 * True while a harness-host instance holds a live Redis run mark for `turnId`.
	 * Optional so specs that only test Trigger turns stay minimal.
	 */
	isRunningOnAnyHost?: (turnId: string) => Promise<boolean>;
	/** Appends error/done events to a dead host turn's Redis Stream, or null. */
	appendHostEvents?:
		| ((turnId: string, events: TurnStreamEventInput[]) => Promise<void>)
		| null;
	/** `TurnPromoter.promoteNext`. A stranded project has no ended turn. */
	promoteNext: (projectId: string, endedTurnId?: string) => Promise<void>;
	now: () => Date;
};

/** Counts of one sweep, for the task log. */
export type ReconcileBuilderTurnsResult = {
	/** Rows that `endLostTurn` moved to `failed` or `canceled`. */
	ended: number;
	/** Rows with a live run, or rows another writer ended first. */
	skipped: number;
	/** Rows whose run read or cleanup threw; the next tick reads them again. */
	failed: number;
	/** Projects with a stranded `waiting` row that the sweep asked to promote. */
	strandedProjects: number;
};

/**
 * Ends each Trigger-owned active turn whose run is final, or whose run waits
 * in the queue past `QUEUE_WAIT_MAX_MS`, plus each dead host-owned active turn
 * whose Redis `host-run` mark expired. Then promotes stranded queues.
 * The CAS in `endLostTurn` makes a second sweep, or a racing run end, a no-op.
 */
export async function runReconcileBuilderTurns(
	deps: ReconcileBuilderTurnsDeps,
): Promise<ReconcileBuilderTurnsResult> {
	const now = deps.now();
	const olderThan = new Date(now.getTime() - SWEEP_MIN_AGE_MS);
	const result: ReconcileBuilderTurnsResult = {
		ended: 0,
		failed: 0,
		skipped: 0,
		strandedProjects: 0,
	};
	let triggerCursor: ActiveTurnCursor | undefined;
	// LIMIT: 50 pages (5,000 rows) per sweep. Upgrade: shard sweeps or run more often.
	for (let page = 0; page < RECONCILE_MAX_PAGES; page += 1) {
		const rows = await deps.turns.findTriggerOwnedActive(
			olderThan,
			triggerCursor,
		);
		for (const row of rows) {
			try {
				const loss = await lossOf(deps, row, now);
				const ended =
					loss !== null &&
					(await endLostTurn({ ...deps, appendEvents: null }, row, loss));
				if (ended) {
					result.ended += 1;
				} else {
					result.skipped += 1;
				}
			} catch (error) {
				// An unknown run state never ends a row; the next tick reads it again.
				deps.logger.warn("reconcile.builder-turn.failed", {
					message: error instanceof Error ? error.message : String(error),
					turnId: row.id,
				});
				result.failed += 1;
			}
		}
		if (rows.length < RECONCILE_ACTIVE_PAGE_SIZE) {
			break;
		}
		const last = rows.at(-1);
		if (last === undefined) {
			break;
		}
		triggerCursor = { createdAt: last.createdAt, id: last.id };
	}
	if (
		deps.turns.findHostOwnedActive !== undefined &&
		deps.isRunningOnAnyHost !== undefined
	) {
		let hostCursor: ActiveTurnCursor | undefined;
		// LIMIT: 50 pages (5,000 rows) per sweep. Upgrade: shard sweeps or run more often.
		for (let page = 0; page < RECONCILE_MAX_PAGES; page += 1) {
			const rows = await deps.turns.findHostOwnedActive(olderThan, hostCursor);
			for (const row of rows) {
				try {
					// A live host instance refreshes `builder:turn:<id>:host-run`; an expired mark means it died.
					if (await deps.isRunningOnAnyHost(row.id)) {
						result.skipped += 1;
						continue;
					}
					const ended = await endLostTurn(
						{ ...deps, appendEvents: deps.appendHostEvents ?? null },
						row,
						{
							code: "host_lost",
							message: HOST_LOST_ERROR,
							runId: hostRunIdOf(row.id),
						},
					);
					if (ended) {
						result.ended += 1;
					} else {
						result.skipped += 1;
					}
				} catch (error) {
					// A failed Redis check or cleanup never stops the remaining rows.
					deps.logger.warn("reconcile.builder-turn.host-failed", {
						message: error instanceof Error ? error.message : String(error),
						turnId: row.id,
					});
					result.failed += 1;
				}
			}
			if (rows.length < RECONCILE_ACTIVE_PAGE_SIZE) {
				break;
			}
			const last = rows.at(-1);
			if (last === undefined) {
				break;
			}
			hostCursor = { createdAt: last.createdAt, id: last.id };
		}
	}
	for (const projectId of await deps.turns.findProjectsWithStrandedWaiting(
		olderThan,
	)) {
		try {
			await deps.promoteNext(projectId);
			result.strandedProjects += 1;
		} catch (error) {
			// One project must not stop the others; the next tick tries again.
			deps.logger.warn("reconcile.builder-turn.promote-failed", {
				message: error instanceof Error ? error.message : String(error),
				projectId,
			});
			result.failed += 1;
		}
	}
	return result;
}

/** Why the row is lost, or null while a run or a handoff can still own it. */
async function lossOf(
	deps: ReconcileBuilderTurnsDeps,
	row: BuilderTurnRow,
	now: Date,
): Promise<TurnLoss | null> {
	const runId = row.triggerRunId;
	if (runId === null) {
		// The API and the promoter hold the lock under the row id while they
		// queue the run. A row without its lock has no live handoff.
		// The promoter flips the row before it takes the lock. A sweep in that
		// gap of a few ms ends the row, and the lock TTL frees the project.
		if ((await deps.lock.holder(row.projectId)) === row.id) {
			return null;
		}
		return { code: "run_lost", message: RUN_LOST_ERROR, runId: null };
	}
	const run = await deps.retrieveRun(runId);
	// A canceled run is final at once, but its `onCancel` hook still settles
	// the hold and completes the row for up to 15 s. The sweep waits longer.
	if (
		run.isCompleted &&
		run.finishedAt !== undefined &&
		now.getTime() - run.finishedAt.getTime() < SWEEP_MIN_AGE_MS
	) {
		return null;
	}
	if (run.isCompleted) {
		// The 25 min `ttl` of `builder-turn` expired the run before a worker took it.
		return run.status === "EXPIRED"
			? { code: "queue_busy", message: QUEUE_BUSY_ERROR, runId }
			: { code: "run_lost", message: RUN_LOST_ERROR, runId };
	}
	// A run queued before the `ttl` existed can wait past the lock TTL. Its
	// later claim fails on the row CAS, so it does no work.
	if (
		row.status === "queued" &&
		run.isQueued &&
		now.getTime() - run.createdAt.getTime() >= QUEUE_WAIT_MAX_MS
	) {
		return { code: "queue_busy", message: QUEUE_BUSY_ERROR, runId };
	}
	return null;
}

/**
 * Composes the real repositories, the Redis lock and counters, metering, and
 * the promoter for the Trigger worker. `close` ends the Redis clients; the
 * task ends the pool.
 */
export function createReconcileBuilderTurnsRuntime(
	db: TriggerDatabase,
	logger: BuilderTurnLogger,
) {
	const lock = new RedisTurnLock();
	const counters = new LlmSpendCounters();
	const turns = new BuilderTurnsRepository(db);
	const chats = new ChatsRepository(db);
	const proxyRows = new LlmProxyRequestsRepository(db);
	const redis = new Redis(
		createRedisConnectionOptions(env.REDIS_URL, {
			commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
			maxRetriesPerRequest: 1,
		}),
	);
	redis.on("error", (error: unknown) => {
		// Prevent an unhandled Redis socket error from crashing the worker process.
		logger.warn("reconcile.builder-turn.redis-error", {
			message: error instanceof Error ? error.message : String(error),
		});
	});
	const promoter = new TurnPromoter(
		turns,
		lock,
		createTurnTaskStarter(new TriggerTurnTaskStarter(), turns, logger),
	);
	return {
		close: async () => {
			await counters.onModuleDestroy();
			await lock.onModuleDestroy();
			await redis.quit().catch((error: unknown) => {
				logger.warn("reconcile.builder-turn.redis-close-failed", {
					message: error instanceof Error ? error.message : String(error),
				});
			});
		},
		run: () =>
			runReconcileBuilderTurns({
				appendHostEvents: async (turnId, events) => {
					const writer = new RedisTurnEventWriter(
						redis,
						Date.now,
						await redis.xlen(turnEventsKey(turnId)),
					);
					for (const event of events) {
						await writer.write(turnId, event);
					}
					await writer.close();
				},
				counters,
				insertAssistantMessage: (input) =>
					chats.insertTurnAssistantMessage(input),
				isRunningOnAnyHost: async (turnId) =>
					(await redis.exists(hostRunMarkKey(turnId))) === 1,
				lock,
				logger,
				metering: createTriggerMetering(db),
				now: () => new Date(),
				promoteNext: async (projectId, endedTurnId) => {
					// The promoted row is the promoter's own bookkeeping.
					await promoter.promoteNext(projectId, endedTurnId);
				},
				proxyRows,
				retrieveRun: (runId) => runs.retrieve(runId),
				turns,
			}),
	};
}
