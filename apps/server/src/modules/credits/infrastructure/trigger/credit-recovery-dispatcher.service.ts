/**
 * Starts the `credit-recovery` Trigger task when a payer has credits again.
 * The top-up, invoice, Slickpay, and admin grant services call it after their ledger
 * transaction commits. The `app-hosting` and `zero-credit-pause` tasks call it too.
 * It reads the balance through CreditsService and queues the run through `startPayerTask`.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import { CreditsService } from "../../application/services/credits.service";
import { type CreditOwner, creditOwnerKey } from "../../domain/credit-owner";
import { startPayerTask } from "./zero-credit-pause-dispatcher.service";

/** The task slug that `credit-recovery.task.ts` registers. */
export const CREDIT_RECOVERY_TASK_ID = "credit-recovery";

/**
 * Queues one recovery run per credit add that leaves a payer with a settled balance above 0.
 * LIMIT: a payer with nothing to recover still gets one short run per credit add. Upgrade: check for a billing stop first.
 */
@Injectable()
export class CreditRecoveryDispatcher {
	private readonly logger = new Logger(CreditRecoveryDispatcher.name);

	constructor(
		@Inject(CreditsService)
		private readonly credits: Pick<CreditsService, "getSettledBalance">,
	) {}

	/**
	 * Call it after the ledger transaction commits: before that, the balance read sees the old sum.
	 * It never throws, because the credits are already granted. The hourly `app-hosting` run queues it again for a lost start.
	 */
	async dispatchIfFunded(
		payer: CreditOwner,
		/** Names the credit add, for example `topup:<session id>`. A repeat of one cause starts no second run. */
		cause: string,
	): Promise<void> {
		// Billing off is the local test mode: no payer is ever stopped.
		if (env.GENERATION_BILLING_MODE === "off") {
			return;
		}
		try {
			// The same rule as the recovery run: a balance above 0 pays the next day.
			const { settledBalance } = await this.credits.getSettledBalance(payer);
			if (settledBalance <= 0) {
				return;
			}
			await startPayerTask(CREDIT_RECOVERY_TASK_ID, payer, cause, this.logger);
		} catch (error) {
			const payerKey = creditOwnerKey(payer);
			this.logger.error(
				`Credit recovery dispatch failed for ${payerKey} (${cause}): ${getErrorMessage(error)}`,
			);
			Sentry.captureException(error, { tags: { cause, payer: payerKey } });
		}
	}
}
