/**
 * HTTP routes of one image generation attempt: the poll and the forced download.
 * They call ImageGenerationsService with the project scope of the caller.
 * `RedisRateLimitGuard` counts each download in the store of ImageGenerationsModule.
 */
import { Controller, Get, Inject, Param, Res, UseGuards } from "@nestjs/common";
import type { AuthUser } from "@wandit/auth";
import {
	type ImageGenerationAttempt,
	MAX_IMAGES_PER_GENERATION,
	uuidSchema,
} from "@wandit/contracts";
import type { FastifyReply } from "fastify";
import { z } from "zod";

import { SkipResponseEnvelope } from "../../../../../infrastructure/http/skip-envelope.decorator";
import { ZodValidationPipe } from "../../../../../infrastructure/http/zod-validation.pipe";
import { RateLimit, RedisRateLimitGuard } from "../../../../app-builder";
import { CurrentUser } from "../../../../auth";
import { projectScopeFrom } from "../../../../projects/domain/project-scope";
import type { WorkspaceContext } from "../../../../workspaces/domain/workspace-context";
import { CurrentWorkspace } from "../../../../workspaces/presentation/http/decorators/workspace.decorators";
import { ImageGenerationsService } from "../../../application/services/image-generations.service";

// 1-based index into the attempt's images, bounded by the contract's cap.
const downloadIndexSchema = z.coerce
	.number()
	.int()
	.min(1)
	.max(MAX_IMAGES_PER_GENERATION);

@Controller("v1/image-generations")
export class ImageGenerationsController {
	constructor(
		@Inject(ImageGenerationsService)
		private readonly imageGenerationsService: ImageGenerationsService,
	) {}

	@Get(":attemptId")
	attempt(
		@Param("attemptId", new ZodValidationPipe(uuidSchema))
		attemptId: string,
		@CurrentUser() user: AuthUser,
		@CurrentWorkspace() workspace: WorkspaceContext,
	): Promise<ImageGenerationAttempt> {
		return this.imageGenerationsService.attempt(
			projectScopeFrom(workspace, user.id),
			attemptId,
		);
	}

	@Get(":attemptId/download/:index")
	@SkipResponseEnvelope()
	// Each call reads the full object into API memory and sends it out of Railway,
	// which bills egress. So 60 per user in 10 min.
	@UseGuards(RedisRateLimitGuard)
	@RateLimit({ key: "image-download", limit: 60, windowMs: 600_000 })
	async download(
		@Param("attemptId", new ZodValidationPipe(uuidSchema))
		attemptId: string,
		@Param("index", new ZodValidationPipe(downloadIndexSchema))
		index: number,
		@CurrentUser() user: AuthUser,
		@CurrentWorkspace() workspace: WorkspaceContext,
		@Res() reply: FastifyReply,
	): Promise<void> {
		const download = await this.imageGenerationsService.download(
			projectScopeFrom(workspace, user.id),
			attemptId,
			index,
		);

		await reply
			.header("Content-Type", download.mediaType)
			.header(
				"Content-Disposition",
				`attachment; filename="${download.fileName}"`,
			)
			.header("Cache-Control", "private, no-store")
			.send(Buffer.from(download.bytes));
	}
}
