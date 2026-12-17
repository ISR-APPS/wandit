/**
 * `zero-credit-pause` Trigger.dev task: stops the published apps and the Supabase
 * backends of one payer whose credits ran out. `ZeroCreditPauseDispatcher` queues it
 * after a debit or a revoke. The steps live in `zero-credit-pause.runtime.ts`.
 * The hourly `app-hosting` run and the daily `backend-pause-sweep` cover a lost run.
 * When a top-up lands during the run, it queues the `credit-recovery` task for the payer.
 */
import "./undici-timeouts";
import { logger, queue, schemaTask } from "@trigger.dev/sdk";
import { createDb } from "@wandit/db";
import { z } from "zod";

import { CreditsService } from "../modules/credits/application/services/credits.service";
import { CreditsRepository } from "../modules/credits/infrastructure/persistence/credits.repository";
import { CreditRecoveryDispatcher } from "../modules/credits/infrastructure/trigger/credit-recovery-dispatcher.service";
import { ZERO_CREDIT_PAUSE_TASK_ID } from "../modules/credits/infrastructure/trigger/zero-credit-pause-dispatcher.service";
import {
	assertPauseComplete,
	createZeroCreditPauseRuntime,
} from "./zero-credit-pause.runtime";

/**
 * The queue of the two payer tasks, `zero-credit-pause` and `credit-recovery`. Both dispatchers
 * pass the payer as `concurrencyKey`, so a pause and a recovery of one payer never overlap.
 */
// The annotation names the type: the SDK does not export it, and the declaration emit needs a name.
export const payerBillingQueue: ReturnType<typeof queue> = queue({
	concurrencyLimit: 1,
	name: "payer-billing",
});

/**
 * The payload of both payer tasks. Queue-boundary parse: the payload crosses a
 * process boundary, so the run validates it instead of trusting the API-side type.
 */
export const payerTaskPayloadSchema = z.object({
	/** The credit pool of the run: a personal user or an organization. */
	payer: z.discriminatedUnion("type", [
		z.object({ type: z.literal("user"), userId: z.string().min(1) }),
		z.object({ type: z.literal("org"), organizationId: z.string().min(1) }),
	]),
});

/** One run per ledger change that empties a pool. The run reads the live balance before each stop. */
export const zeroCreditPauseTask = schemaTask({
	id: ZERO_CREDIT_PAUSE_TASK_ID,
	// 1800 s: a team holds at most 10 backends, and one Supabase call can take
	// 165 s in an outage (5 timeouts of 30 s plus the backoff).
	maxDuration: 1800,
	queue: payerBillingQueue,
	// 6 attempts wait 10, 20, 40, 80, and 160 s. The last debit of a turn queues this run
	// before the turn frees its lock, so the retries must outlive the end of the turn.
	retry: {
		factor: 2,
		maxAttempts: 6,
		maxTimeoutInMs: 160_000,
		minTimeoutInMs: 10_000,
		randomize: false,
	},
	schema: payerTaskPayloadSchema,
	run: async ({ payer }, { ctx }) => {
		// Fresh pool per run; ended in `finally` so a reused worker leaks no connection.
		const db = createDb({ idleTimeoutMillis: 10_000, max: 1 });
		const runtime = createZeroCreditPauseRuntime(db, ctx.environment.type);
		try {
			const result = await runtime.run(payer);
			logger.info("Zero-credit pause completed", {
				...result,
				triggerRunId: ctx.run.id,
			});
			// A top-up landed during the run. The recovery run waits on the shared queue until this run ends.
			if (result.funded) {
				await new CreditRecoveryDispatcher(
					new CreditsService(new CreditsRepository(db)),
				).dispatchIfFunded(payer, `zero-credit-pause:${ctx.run.id}`);
			}
			assertPauseComplete(result);
			return result;
		} finally {
			await runtime.close();
			await db.$client.end();
		}
	},
});
