/**
 * Scheduled task: every 2 minutes, end the Trigger.dev builder turns whose
 * run died (crash, OOM, maxDuration, expired ttl), and promote stranded
 * `waiting` rows. The Trigger scheduler calls it; the work lives in
 * `reconcile-builder-turns.runtime.ts` so a spec can run it on fakes.
 */
import { logger, schedules } from "@trigger.dev/sdk";
import { createDb } from "@wandit/db";

import { reconcileBuilderTurnsQueue } from "./builder-task-queues";
import { createReconcileBuilderTurnsRuntime } from "./reconcile-builder-turns.runtime";

/**
 * Cron entry; `retry.maxAttempts: 1` because the next tick retries anyway.
 * Uses its own queue with concurrency 1, so two sweeps never overlap and other tasks never block it.
 */
export const reconcileBuilderTurnsTask = schedules.task({
	id: "reconcile-builder-turns",
	cron: { pattern: "*/2 * * * *", timezone: "UTC" },
	// 100 s: ends before the next 2-minute tick.
	maxDuration: 100,
	queue: reconcileBuilderTurnsQueue,
	retry: { maxAttempts: 1 },
	// 1 minute: a tick that waits behind a slow sweep expires so ticks never pile up.
	ttl: "1m",
	run: async (_payload, { ctx }) => {
		const db = createDb({ idleTimeoutMillis: 10_000, max: 1 });
		try {
			const runtime = createReconcileBuilderTurnsRuntime(db, logger);
			try {
				const result = await runtime.run();
				logger.info("Builder turn reconcile completed", {
					...result,
					triggerRunId: ctx.run.id,
				});
				return result;
			} finally {
				await runtime.close();
			}
		} finally {
			await db.$client.end();
		}
	},
});
