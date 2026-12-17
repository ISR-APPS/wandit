/**
 * Nest module of the credit ledger: balances, grants, debits, and the zero-credit pause start.
 * The metering, billing, user referral, and app builder modules import it.
 */
import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { CreditsService } from "./application/services/credits.service";
import { CreditsRepository } from "./infrastructure/persistence/credits.repository";
import { ZeroCreditPauseDispatcher } from "./infrastructure/trigger/zero-credit-pause-dispatcher.service";
import { CreditsController } from "./presentation/http/controllers/credits.controller";

/** The credit pool of a user or an organization. It exports the two services that other modules inject. */
@Module({
	controllers: [CreditsController],
	exports: [CreditsService, ZeroCreditPauseDispatcher],
	imports: [DatabaseModule],
	providers: [CreditsRepository, CreditsService, ZeroCreditPauseDispatcher],
})
export class CreditsModule {}
