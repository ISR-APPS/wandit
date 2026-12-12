/**
 * HTTP routes of the trophies, under `/api/v1/trophies`. The web feature `trophies` calls them.
 * Both routes need a signed-in user. They call TrophiesService.
 * RedisRateLimitGuard of the app-builder module reads the `@RateLimit` of the list route.
 */
import {
	Body,
	Controller,
	Get,
	HttpCode,
	HttpStatus,
	Inject,
	Post,
	UseGuards,
} from "@nestjs/common";
import type { AuthUser } from "@wandit/auth";
import {
	type MarkTrophiesSeenBody,
	markTrophiesSeenBodySchema,
	type TrophiesResponse,
} from "@wandit/contracts";

import { ZodValidationPipe } from "../../../../../infrastructure/http/zod-validation.pipe";
import {
	RateLimit,
	type RateLimitOptions,
	RedisRateLimitGuard,
} from "../../../../app-builder";
import { CurrentUser } from "../../../../auth";
import { TrophiesService } from "../../../application/services/trophies.service";

/**
 * 60 per user in 1 min. The web reads one time per page load and per finished action.
 * The cap stops a script that reads in a loop: each read runs the facts query.
 * The Redis key is `builder:rate:trophies-list:{userId}`.
 */
const TROPHIES_LIST_RATE_LIMIT = {
	key: "trophies-list",
	limit: 60,
	windowMs: 60_000,
} satisfies RateLimitOptions;

// The routes are user-scoped and ignore the workspace header: a trophy belongs to the caller, not to a workspace.
@Controller("v1/trophies")
@UseGuards(RedisRateLimitGuard)
export class TrophiesController {
	constructor(
		@Inject(TrophiesService)
		private readonly trophiesService: TrophiesService,
	) {}

	/**
	 * Every trophy of the catalog with the progress of the caller. It also stores the new unlocks.
	 * Above TROPHIES_LIST_RATE_LIMIT it answers 429 with `Retry-After`. A Redis error lets the read through.
	 */
	@Get()
	@RateLimit(TROPHIES_LIST_RATE_LIMIT)
	list(@CurrentUser() user: AuthUser): Promise<TrophiesResponse> {
		return this.trophiesService.list(user.id, new Date());
	}

	/** Marks the given new trophies of the caller as seen. An id that is not stored or already seen is a no-op. */
	@Post("seen")
	@HttpCode(HttpStatus.NO_CONTENT)
	markSeen(
		@Body(new ZodValidationPipe(markTrophiesSeenBodySchema))
		body: MarkTrophiesSeenBody,
		@CurrentUser() user: AuthUser,
	): Promise<void> {
		return this.trophiesService.markSeen(user.id, body.trophyIds);
	}
}
