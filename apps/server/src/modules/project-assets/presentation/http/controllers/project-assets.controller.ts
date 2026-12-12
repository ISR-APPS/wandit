/**
 * HTTP routes of the Assets tab: the workspace list, the project list, and the forced download.
 * They call ProjectAssetsService with the project scope of the caller.
 * `RedisRateLimitGuard` counts each call in the store that ImageGenerationsModule exports.
 */
import {
	Controller,
	Get,
	Inject,
	Param,
	Query,
	Res,
	UseGuards,
} from "@nestjs/common";
import type { AuthUser } from "@wandit/auth";
import {
	type ProjectAssetsResponse,
	uuidSchema,
	type WorkspaceAssetsResponse,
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
import { ProjectAssetsService } from "../../../application/services/project-assets.service";

// R2 object keys are path-ish strings; the service re-validates the prefix
// against the owned project before anything is streamed.
const downloadKeySchema = z.string().min(1).max(1_024);

@Controller("v1")
@UseGuards(RedisRateLimitGuard)
export class ProjectAssetsController {
	constructor(
		@Inject(ProjectAssetsService)
		private readonly projectAssetsService: ProjectAssetsService,
	) {}

	// Dashboard Assets page: every asset across every project the active
	// workspace can see. Scoping is entirely projectScopePredicate inside the
	// service's repositories — no project id in the path.
	@Get("assets")
	// Each call lists up to 50 R2 prefixes, and R2 bills each list as a Class A operation.
	@RateLimit({ key: "workspace-assets", limit: 20, windowMs: 60_000 })
	listForWorkspace(
		@CurrentUser() user: AuthUser,
		@CurrentWorkspace() workspace: WorkspaceContext,
	): Promise<WorkspaceAssetsResponse> {
		return this.projectAssetsService.listWorkspaceAssets(
			projectScopeFrom(workspace, user.id),
		);
	}

	@Get("projects/:projectId/assets")
	// Each call lists one R2 prefix, and R2 bills each list as a Class A operation.
	@RateLimit({ key: "project-assets", limit: 60, windowMs: 60_000 })
	async list(
		@Param("projectId", new ZodValidationPipe(uuidSchema))
		projectId: string,
		@CurrentUser() user: AuthUser,
		@CurrentWorkspace() workspace: WorkspaceContext,
	): Promise<ProjectAssetsResponse> {
		return {
			assets: await this.projectAssetsService.listAssets(
				projectScopeFrom(workspace, user.id),
				projectId,
			),
		};
	}

	@Get("projects/:projectId/assets/download")
	@SkipResponseEnvelope()
	// Each call reads the full object into API memory and sends it out of Railway,
	// which bills egress. So 60 per user in 10 min.
	@RateLimit({ key: "project-asset-download", limit: 60, windowMs: 600_000 })
	async download(
		@Param("projectId", new ZodValidationPipe(uuidSchema))
		projectId: string,
		@Query("key", new ZodValidationPipe(downloadKeySchema))
		key: string,
		@CurrentUser() user: AuthUser,
		@CurrentWorkspace() workspace: WorkspaceContext,
		@Res() reply: FastifyReply,
	): Promise<void> {
		const download = await this.projectAssetsService.download(
			projectScopeFrom(workspace, user.id),
			projectId,
			key,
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
