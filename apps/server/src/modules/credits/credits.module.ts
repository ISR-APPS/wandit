/**
 * Nest module of the credit ledger: balances, grants, debits, and the zero-credit pause and credit recovery starts.
 * The metering, billing, user referral, and app builder modules import it.
 */
import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { CreditsService } from "./application/services/credits.service";
import { CreditsRepository } from "./infrastructure/persistence/credits.repository";
import { CreditRecoveryDispatcher } from "./infrastructure/trigger/credit-recovery-dispatcher.service";
import { ZeroCreditPauseDispatcher } from "./infrastructure/trigger/zero-credit-pause-dispatcher.service";
import { CreditsController } from "./presentation/http/controllers/credits.controller";

/** The credit pool of a user or an organization. It exports the three services that other modules inject. */
@Module({
	controllers: [CreditsController],
	exports: [
		CreditsService,
		ZeroCreditPauseDispatcher,
		CreditRecoveryDispatcher,
	],
	imports: [DatabaseModule],
	providers: [
		CreditsRepository,
		CreditsService,
		ZeroCreditPauseDispatcher,
		CreditRecoveryDispatcher,
	],
})
export class CreditsModule {}
