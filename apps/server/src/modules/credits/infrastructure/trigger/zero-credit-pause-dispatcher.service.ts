/**
 * Starts the `zero-credit-pause` Trigger task when a payer has no credits left.
 * MeteringService calls it after each debit. The refund, top-up reversal, and
 * referral services call it after each revoke. It reads the balance through
 * CreditsService and never imports the task value, which would pull the worker code into Nest.
 * `startPayerTask` queues the run; `CreditRecoveryDispatcher` uses it too.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import { CreditsService } from "../../application/services/credits.service";
import { type CreditOwner, creditOwnerKey } from "../../domain/credit-owner";

/** The task slug that `zero-credit-pause.task.ts` registers. */
export const ZERO_CREDIT_PAUSE_TASK_ID = "zero-credit-pause";

/** Queues one pause run per ledger change that leaves a payer with a settled balance of 0 or less. */
@Injectable()
export class ZeroCreditPauseDispatcher {
	private readonly logger = new Logger(ZeroCreditPauseDispatcher.name);

	constructor(
		@Inject(CreditsService)
		private readonly credits: Pick<CreditsService, "getSettledBalance">,
	) {}

	/**
	 * Call it after the ledger transaction commits: before that, the balance read sees the old sum.
	 * It never throws, because the debit is already final. The daily and hourly sweeps cover a lost start.
	 */
	async dispatchIfOutOfCredits(
		payer: CreditOwner,
		/** Names the ledger change, for example `settle:<event id>`. A repeat of one cause starts no second run. */
		cause: string,
	): Promise<void> {
		// Billing off is the local test mode: no payer owes anything.
		if (env.GENERATION_BILLING_MODE === "off") {
			return;
		}
		const payerKey = creditOwnerKey(payer);
		try {
			const { settledBalance } = await this.credits.getSettledBalance(payer);
			if (settledBalance > 0) {
				return;
			}
			await startPayerTask(
				ZERO_CREDIT_PAUSE_TASK_ID,
				payer,
				cause,
				this.logger,
			);
		} catch (error) {
			this.logger.error(
				`Zero-credit pause dispatch failed for ${payerKey} (${cause}): ${getErrorMessage(error)}`,
			);
			Sentry.captureException(error, { tags: { cause, payer: payerKey } });
		}
	}
}

/**
 * Queues one run of a payer task: `zero-credit-pause` or `credit-recovery`.
 * Both dispatchers call it after their balance check. It rejects when
 * `TRIGGER_SECRET_KEY` is unset in production, or when the Trigger call fails.
 */
export async function startPayerTask(
	taskId: string,
	payer: CreditOwner,
	/** Names the ledger change, for example `topup:<session id>`. A repeat of one cause starts no second run. */
	cause: string,
	/** The Nest logger of the caller: it names the class in the warn line. */
	logger: Logger,
): Promise<void> {
	const payerKey = creditOwnerKey(payer);
	// The SDK reads the same variable. Trigger sets it in each worker, and the deploy sets it in the API.
	if (!env.TRIGGER_SECRET_KEY) {
		// Staging and production run with NODE_ENV=production. There, a missing key leaves
		// the hosting of each payer as it is, so the caller sends the error to Sentry.
		if (env.NODE_ENV === "production") {
			throw new Error("TRIGGER_SECRET_KEY is not set");
		}
		logger.warn(
			`${taskId} skipped for ${payerKey}: TRIGGER_SECRET_KEY is not set`,
		);
		return;
	}
	// The key holds the cause, not only the payer. A payer that tops up and
	// runs out again must get a new run.
	const idempotencyKey = await idempotencyKeys.create(
		`${taskId}:${payerKey}:${cause}`,
		{ scope: "global" },
	);
	await tasks.trigger(
		taskId,
		{ payer },
		{
			// Both payer tasks share one queue with a limit of 1 per key: one run per payer at a time.
			concurrencyKey: payerKey,
			idempotencyKey,
			tags: [`payer:${payerKey}`],
		},
	);
}
