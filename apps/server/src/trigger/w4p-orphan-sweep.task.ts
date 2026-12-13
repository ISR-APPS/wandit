/**
 * Scheduled task: once a day, delete the Workers for Platforms user Workers
 * whose project is gone or soft-deleted, then retry the code.storage
 * repository delete of recently soft-deleted V2 projects. The Trigger
 * scheduler calls it; the work lives in `w4p-orphan-sweep.runtime.ts` so a
 * spec can run it on fakes. It catches a Worker or a repository that
 * `delete-app-project` missed.
 */
import "./undici-timeouts";
import { logger, schedules } from "@trigger.dev/sdk";
import { createDb } from "@wandit/db";
import { getErrorMessage } from "@wandit/observability/error";

import {
	createW4pOrphanSweepRuntime,
	type DeletedRepositorySweepResult,
	type W4pOrphanSweepResult,
} from "./w4p-orphan-sweep.runtime";

/** Daily cron entry; `retry.maxAttempts: 1` — the next day retries anyway. */
export const w4pOrphanSweepTask = schedules.task({
	id: "w4p-orphan-sweep",
	// 04:00 UTC: a quiet hour, after the deletes of the day.
	cron: { pattern: "0 4 * * *", timezone: "UTC" },
	// 900 s: 50 Worker deletes and 50 repository deletes take about two
	// minutes at normal speed. In a Cloudflare outage one Worker delete can
	// take 165 s (5 timeouts of 30 s plus the backoff), or 390 s in a 429
	// storm (four Retry-After waits of 60 s). In a code.storage outage one
	// repository delete can take 127 s (4 timeouts of 30 s plus 7 s of
	// backoff), or 300 s with 429 waits. At 900 s Trigger stops the run, and
	// no catch or finally runs. Most often the cut stops the repository sweep,
	// because it runs second. The next day continues.
	maxDuration: 900,
	// Its own queue at 1: a slow run never takes a slot of the idle sweep
	// or of the project-delete queue, and two runs never overlap.
	queue: { concurrencyLimit: 1 },
	retry: { maxAttempts: 1 },
	// 1 hour: a run that cannot start in that time waits for the next day.
	ttl: "1h",
	run: async (_payload, { ctx }) => {
		// Fresh pool per run; ended in `finally` so the worker process can be
		// reused without leaking Postgres connections.
		const db = createDb({ idleTimeoutMillis: 10_000, max: 1 });
		try {
			const runtime = createW4pOrphanSweepRuntime(db, ctx.environment.type);
			// The Worker sweep runs first: it stops deleted apps from serving, so a
			// slow code.storage must not use its 900 s.
			let result: W4pOrphanSweepResult;
			let repositories: DeletedRepositorySweepResult | null = null;
			try {
				result = await runtime.sweep();
			} finally {
				// The two sweeps are independent. The `finally` runs the repository
				// sweep also when the Worker sweep throws, and the throw then fails the run.
				try {
					repositories = await runtime.sweepRepositories();
				} catch (error) {
					logger.error("Deleted repository sweep failed", {
						error: getErrorMessage(error),
						triggerRunId: ctx.run.id,
					});
				}
			}
			logger.info("W4P orphan sweep completed", {
				...result,
				repositories,
				triggerRunId: ctx.run.id,
			});
			return { ...result, repositories };
		} finally {
			await db.$client.end();
		}
	},
});
