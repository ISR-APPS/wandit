/**
 * The attachment upload route, POST /api/v1/attachments. AppModule imports this module.
 * It provides UploadsService and the Redis store that the route rate limit
 * and the daily byte budget of UploadsService count in.
 */
import { Module } from "@nestjs/common";

import { RATE_LIMIT_STORE, RedisRateLimitStore } from "../app-builder";
import { UploadsService } from "./application/services/uploads.service";
import { UploadsController } from "./presentation/http/controllers/uploads.controller";

@Module({
	controllers: [UploadsController],
	providers: [
		UploadsService,
		// LIMIT: this module holds its own lazy Redis connection for the limits, because AppBuilderModule
		// loads only with V2_BUILDER_ENABLED. Upgrade: move the guard to infrastructure/http with one global provider.
		{ provide: RATE_LIMIT_STORE, useClass: RedisRateLimitStore },
	],
})
export class UploadsModule {}
