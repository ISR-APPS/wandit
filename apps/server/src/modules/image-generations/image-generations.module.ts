/**
 * Image generation attempts: the poll route and the proxied download route.
 * AppModule, AiChatModule, and ProjectAssetsModule import this module.
 * It exports the attempts repository and the Redis rate limit store.
 */
import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { RATE_LIMIT_STORE, RedisRateLimitStore } from "../app-builder";
import { MeteringModule } from "../metering/metering.module";
import { PagesModule } from "../pages/pages.module";
import { ImageGenerationPlacementService } from "./application/services/image-generation-placement.service";
import { ImageGenerationsService } from "./application/services/image-generations.service";
import { ImageGenerationsRepository } from "./infrastructure/persistence/image-generations.repository";
import { ImageGenerationsController } from "./presentation/http/controllers/image-generations.controller";

@Module({
	controllers: [ImageGenerationsController],
	// The download route here and the routes of ProjectAssetsModule count their limits in this store.
	exports: [ImageGenerationsRepository, RATE_LIMIT_STORE],
	imports: [DatabaseModule, MeteringModule, PagesModule],
	providers: [
		ImageGenerationPlacementService,
		ImageGenerationsRepository,
		ImageGenerationsService,
		// LIMIT: this module holds its own lazy Redis connection for the limits, because AppBuilderModule
		// loads only with V2_BUILDER_ENABLED. Upgrade: move the guard to infrastructure/http with one global provider.
		{ provide: RATE_LIMIT_STORE, useClass: RedisRateLimitStore },
	],
})
export class ImageGenerationsModule {}
