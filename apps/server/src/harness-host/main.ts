/**
 * Entry of the harness host process (Phase 2, design A0). It runs the builder
 * turns the API routes here and keeps their Claude Code sessions attached
 * between turns. Start it with `pnpm -F server dev:host`. It calls
 * `runBuilderTurn` with the task deps, a Redis Stream writer, and one harness.
 */
import "../trigger/undici-timeouts";

import { setTimeout as delay } from "node:timers/promises";
import { env } from "@wandit/env/server";
import Redis from "ioredis";

import { createRedisConnectionOptions } from "../infrastructure/redis/redis-connection";
import { ClaudeCodeHarness } from "../modules/app-builder/application/harness/claude-code.harness";
import type { TurnStreamEventInput } from "../modules/app-builder/domain/ports/turn-events";
import { hostRunIdOf } from "../modules/app-builder/domain/turn-queue";
import {
	RedisTurnEventWriter,
	turnEventsKey,
} from "../modules/app-builder/infrastructure/redis/redis-turn-events";
import { createBuilderTurnDeps } from "../trigger/builder-turn.deps";
import {
	builderTurnCancelFinalizer,
	runBuilderTurn,
} from "../trigger/builder-turn.runtime";
import { createHarnessHostServer, HostTurnRunner } from "./harness-host.server";
import { recoverHostTurns } from "./recover-host-turns";

// 30 s between recovery sweeps. A dead turn blocks its project for about
// 2 min at most: its run mark expires, then one sweep ends it.
const RECOVERY_INTERVAL_MS = 30_000;
// The runner refreshes the run mark of a live turn every 30 s. The mark
// lives 90 s, so two failed refreshes do not expose a live turn.
const RUN_MARK_REFRESH_MS = 30_000;
const RUN_MARK_TTL_MS = 90_000;
// 1 s between checks of the live turns while a stopping host drains.
const DRAIN_POLL_MS = 1_000;
// Railway sends SIGKILL at drainMs. The margin lets the log and the close run first.
const DRAIN_MARGIN_MS = 5_000;
// 5 s before the drain deadline to abort remaining turns and let cleanup settle.
const SHUTDOWN_ABORT_SETTLE_MS = 5_000;
// 60 s between idle checks of the kept sessions; the idle window is 20 min.
const IDLE_CHECK_INTERVAL_MS = 60_000;
// Same grace as the task's onCancel: a run stuck in an await the abort
// cannot reach gets the cancel finalizer after it.
const CANCEL_RUN_SETTLE_GRACE_MS = 15_000;
// Postgres connections for all host turns; each turn holds one for short reads.
const POOL_SIZE = 10;
// 5 s command cap and 3 retries keep Redis hiccups from hanging sweeps or shutdown.
const REDIS_COMMAND_TIMEOUT_MS = 5_000;
const REDIS_MAX_RETRIES_PER_REQUEST = 3;

const logger = console;

const port = env.HARNESS_HOST_PORT;
const secret = env.HARNESS_HOST_SECRET;
if (port === undefined || secret === undefined) {
	throw new Error(
		"The harness host needs HARNESS_HOST_PORT and HARNESS_HOST_SECRET",
	);
}
// The keep-alive mode exists only for Claude Code (D17).
if (env.V2_HARNESS !== "claude-code") {
	throw new Error(`The harness host does not run V2_HARNESS=${env.V2_HARNESS}`);
}

const harness = new ClaudeCodeHarness({ keepAlive: true });
const resources = await createBuilderTurnDeps(logger, {
	harness,
	poolSize: POOL_SIZE,
});
const redis = new Redis(
	createRedisConnectionOptions(env.REDIS_URL, {
		commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
		maxRetriesPerRequest: REDIS_MAX_RETRIES_PER_REQUEST,
	}),
);
redis.on("error", (error: unknown) => {
	// Log transient Redis socket errors instead of letting an unhandled error event crash the host.
	logger.error("harness-host.redis-error", error);
});

/**
 * Redis key that exists while a host instance runs the turn. The recovery
 * of every instance reads it, so a new deploy skips the turns of the old one.
 */
function runMarkKey(turnId: string): string {
	return `builder:turn:${turnId}:host-run`;
}

const runner = new HostTurnRunner(async (input, signal) => {
	const runId = hostRunIdOf(input.turnId);
	let ended = false;
	signal.addEventListener(
		"abort",
		() => {
			setTimeout(() => {
				const finalize = builderTurnCancelFinalizer(runId);
				if (ended || finalize === undefined) {
					return;
				}
				finalize().catch((error: unknown) => {
					logger.error("harness-host.cancel-finalize-failed", runId, error);
				});
			}, CANCEL_RUN_SETTLE_GRACE_MS).unref();
		},
		{ once: true },
	);
	const writer = new RedisTurnEventWriter(redis);
	// The run does not delete its mark at the end: a duplicate start on
	// another instance must not remove the mark of the run that owns the row.
	let marking = false;
	const markRun = async () => {
		if (marking) {
			return;
		}
		marking = true;
		try {
			await redis.set(runMarkKey(input.turnId), runId, "PX", RUN_MARK_TTL_MS);
		} catch (error) {
			// The next refresh tries again; the mark outlives two failures.
			logger.warn("harness-host.run-mark-failed", input.turnId, error);
		} finally {
			marking = false;
		}
	};
	// The mark exists before the run claims the row, so no sweep sees the
	// claimed row without it.
	await markRun();
	const markTimer = setInterval(() => void markRun(), RUN_MARK_REFRESH_MS);
	try {
		await runBuilderTurn(
			{ ...resources.deps, writer },
			{ ...input, runId, runner: "host" },
			signal,
		);
	} finally {
		ended = true;
		clearInterval(markTimer);
		await writer.close();
	}
}, logger);

const recoveryDeps = {
	appendEvents: async (turnId: string, events: TurnStreamEventInput[]) => {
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
	counters: resources.deps.counters,
	isRunningOnAnyHost: async (turnId: string) =>
		(await redis.exists(runMarkKey(turnId))) === 1,
	insertAssistantMessage: resources.deps.insertAssistantMessage,
	lock: resources.deps.lock,
	logger,
	metering: resources.deps.metering,
	promoteNext: resources.deps.promoteNext,
	proxyRows: resources.deps.proxyRows,
	turns: resources.turns,
};
let queuedSeen: ReadonlySet<string> = new Set();
let sweeping = false;
const sweep = async () => {
	if (sweeping) {
		return;
	}
	sweeping = true;
	try {
		queuedSeen = await recoverHostTurns(
			recoveryDeps,
			runner.liveTurnIds(),
			queuedSeen,
		);
	} catch (error) {
		// The next sweep tries again; a dead turn waits one more interval.
		logger.error("harness-host.recovery-failed", error);
	} finally {
		sweeping = false;
	}
};
let droppingIdle = false;
const dropIdle = async () => {
	if (droppingIdle) {
		return;
	}
	droppingIdle = true;
	try {
		await harness.dropIdleKept();
	} catch (error) {
		// A failed idle close never crashes the host; the next tick retries.
		logger.warn("harness-host.idle-drop-failed", error);
	} finally {
		droppingIdle = false;
	}
};
await sweep();
const recoveryTimer = setInterval(() => void sweep(), RECOVERY_INTERVAL_MS);
const idleTimer = setInterval(() => void dropIdle(), IDLE_CHECK_INTERVAL_MS);

// Flips to true immediately on SIGTERM/SIGINT so /health returns 503.
let isDraining = false;
const server = createHarnessHostServer(secret, runner, logger, {
	isDraining: () => isDraining,
});
server.listen(port, () => {
	logger.info(`harness-host listening on ${port}`);
});

// Seconds to ms. Railway sends SIGKILL this long after SIGTERM. Unset (local
// dev): no drain, the host exits at once.
const drainMs = (env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS ?? 0) * 1000;

/**
 * Stops the host on SIGTERM or SIGINT. It marks draining immediately, lets
 * live turns finish while time remains, aborts any remaining turns and clears
 * their Redis run marks before the deadline, then closes resources and exits.
 */
const shutdown = async () => {
	clearInterval(recoveryTimer);
	clearInterval(idleTimer);
	// The API sends the next turns to the new instance or to Trigger.dev.
	server.close();
	// The deadline starts before the close, so the close time counts inside the drain window.
	const deadline = Date.now() + Math.max(0, drainMs - DRAIN_MARGIN_MS);
	const abortAt = Math.max(Date.now(), deadline - SHUTDOWN_ABORT_SETTLE_MS);
	// The new instance attaches to the same bridges. A kept socket here would
	// take their event stream back on its reconnect.
	await harness.closeKeptSessions();
	logger.info("harness-host.draining", {
		drainMs,
		liveTurns: runner.liveTurnIds().size,
	});
	while (runner.liveTurnIds().size > 0 && Date.now() < abortAt) {
		await delay(DRAIN_POLL_MS);
	}
	// Abort turns that did not finish in time and clear their run marks so
	// another instance can recover any unfinalized row without waiting for TTL.
	const remainingIds = [...runner.liveTurnIds()];
	if (remainingIds.length > 0) {
		runner.cancelAll();
		while (runner.liveTurnIds().size > 0 && Date.now() < deadline) {
			await delay(DRAIN_POLL_MS);
		}
		await Promise.allSettled(
			remainingIds.map((turnId) =>
				redis.del(runMarkKey(turnId)).catch((error: unknown) => {
					logger.warn("harness-host.run-mark-clear-failed", turnId, error);
				}),
			),
		);
	}
	logger.info("harness-host.drained", {
		liveTurnIds: [...runner.liveTurnIds()],
	});
	await resources.close().catch((error: unknown) => {
		// The process exits next anyway; the log keeps the reason.
		logger.error("harness-host.close-failed", error);
	});
	await redis.quit().catch((error: unknown) => {
		logger.error("harness-host.redis-quit-failed", error);
		redis.disconnect();
	});
	process.exit(0);
};
// `process.on`, not `once`: a second SIGTERM (for example from a pnpm parent)
// must not kill a draining host. The flag starts the drain one time only.
const onStopSignal = () => {
	if (isDraining) {
		return;
	}
	isDraining = true;
	void shutdown();
};
process.on("SIGINT", onStopSignal);
process.on("SIGTERM", onStopSignal);
