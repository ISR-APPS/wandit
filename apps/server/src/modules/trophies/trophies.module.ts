/**
 * Nest module of the trophies: personal achievements that give points only, never credits.
 * AppModule imports it. It serves the routes under `/api/v1/trophies` and one admin read route.
 * It imports CreditsModule for the net spend of the personal wallet, and AdminSecurityModule for AdminGuard.
 * The list route uses the Redis rate limit guard of the app-builder module.
 */
import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { AdminSecurityModule } from "../admin/admin-security.module";
import {
	RATE_LIMIT_STORE,
	RedisRateLimitGuard,
	RedisRateLimitStore,
} from "../app-builder";
import { CreditsModule } from "../credits/credits.module";
import { TrophiesService } from "./application/services/trophies.service";
import { TrophiesRepository } from "./infrastructure/persistence/trophies.repository";
import { TrophiesController } from "./presentation/http/controllers/trophies.controller";
import { TrophiesAdminController } from "./presentation/http/controllers/trophies-admin.controller";

@Module({
	controllers: [TrophiesAdminController, TrophiesController],
	imports: [AdminSecurityModule, CreditsModule, DatabaseModule],
	providers: [
		TrophiesRepository,
		TrophiesService,
		RedisRateLimitGuard,
		// AppBuilderModule loads only with V2_BUILDER_ENABLED, so this module registers its own store for the guard.
		// LIMIT: one more lazy Redis connection per API process. Upgrade: move the guard to infrastructure/http with one global provider.
		{ provide: RATE_LIMIT_STORE, useClass: RedisRateLimitStore },
	],
})
export class TrophiesModule {}
