/**
 * Scheduled task: every hour, bill each live V2 app one `app_hosting` debit
 * per UTC day, and start the grace period, suspend, or lift the app of a
 * payer (cloudflare D1, D6, D8). The Trigger scheduler calls it; the work
 * lives in `app-hosting.runtime.ts` so a spec can run it on fakes.
 */
import "./undici-timeouts";
import { logger, schedules } from "@trigger.dev/sdk";
import { createDb } from "@wandit/db";

import { createAppHostingRuntime } from "./app-hosting.runtime";

/** Hourly cron entry; `retry.maxAttempts: 1` — the next hour retries anyway. */
export const appHostingTask = schedules.task({
	id: "app-hosting",
	// Hourly at minute 17: a day becomes billable 3 hours after its end, and
	// a day whose usage read failed is read again the next hour. Minute 17
	// keeps the run away from the full-hour crons.
	cron: { pattern: "17 * * * *", timezone: "UTC" },
	// 600 s: up to 7 usage reads of 30 s each, plus one debit per project-day.
	// At 600 s Trigger stops the run; the next hour bills the days left.
	// LIMIT: the platform pays the Trigger machine time of this run, at most 600 s per hour (X15).
	// Upgrade: share it over the payers as a line of the app_hosting event.
	maxDuration: 600,
	// Its own queue at 1: two runs never bill at the same time. The unique
	// event key and the unique ledger key stop a second debit also without it.
	queue: { concurrencyLimit: 1 },
	retry: { maxAttempts: 1 },
	// 50 minutes: a run that cannot start in that time waits for the next hour.
	ttl: "50m",
	run: async (_payload, { ctx }) => {
		// Fresh pool per run; ended in `finally` so the worker process can be
		// reused without leaking Postgres connections.
		const db = createDb({ idleTimeoutMillis: 10_000, max: 1 });
		try {
			const result = await createAppHostingRuntime(
				db,
				ctx.environment.type,
			).run();
			// A failed day or project is not thrown: the next hour is the retry.
			// The runtime logs each failure to Sentry; this line marks the run in the Trigger dashboard.
			if (result.failed > 0 || result.daysFailed > 0) {
				logger.error("App hosting completed with failures", {
					...result,
					triggerRunId: ctx.run.id,
				});
			} else {
				logger.info("App hosting completed", {
					...result,
					triggerRunId: ctx.run.id,
				});
			}
			return result;
		} finally {
			await db.$client.end();
		}
	},
});
