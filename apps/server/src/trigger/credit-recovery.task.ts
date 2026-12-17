/**
 * `credit-recovery` Trigger.dev task: brings the published apps of one payer back online
 * after a top-up. `CreditRecoveryDispatcher` queues it after a credit add, and the
 * `zero-credit-pause` and hourly `app-hosting` tasks queue it too. The steps live in
 * `credit-recovery.runtime.ts`.
 */
import "./undici-timeouts";
import { logger, schemaTask } from "@trigger.dev/sdk";
import { createDb } from "@wandit/db";

import { CREDIT_RECOVERY_TASK_ID } from "../modules/credits/infrastructure/trigger/credit-recovery-dispatcher.service";
import {
	assertRecoveryComplete,
	createCreditRecoveryRuntime,
} from "./credit-recovery.runtime";
import {
	payerBillingQueue,
	payerTaskPayloadSchema,
} from "./zero-credit-pause.task";

/** One run per credit add of a funded payer. The run reads the live balance before any wake. */
export const creditRecoveryTask = schemaTask({
	id: CREDIT_RECOVERY_TASK_ID,
	// 1800 s: the wakes run side by side, and all waits end at one 10 min restore window.
	// A team holds at most 10 backends; each restore call can take 165 s in an outage.
	maxDuration: 1800,
	// The queue of `zero-credit-pause` too: a pause and a recovery of one payer never overlap.
	queue: payerBillingQueue,
	// 4 attempts wait 30, 60, and 120 s. A wake past the window gets a new window on the next attempt.
	retry: {
		factor: 2,
		maxAttempts: 4,
		maxTimeoutInMs: 120_000,
		minTimeoutInMs: 30_000,
		randomize: false,
	},
	schema: payerTaskPayloadSchema,
	run: async ({ payer }, { ctx }) => {
		// Fresh pool per run; ended in `finally` so a reused worker leaks no connection.
		const db = createDb({ idleTimeoutMillis: 10_000, max: 1 });
		const runtime = createCreditRecoveryRuntime(db, ctx.environment.type);
		try {
			const result = await runtime.run(payer);
			logger.info("Credit recovery completed", {
				...result,
				triggerRunId: ctx.run.id,
			});
			assertRecoveryComplete(result);
			return result;
		} finally {
			await runtime.close();
			await db.$client.end();
		}
	},
});
