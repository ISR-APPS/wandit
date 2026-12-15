/**
 * NestJS module for user feedback reports and the admin feedback inbox.
 * Registered by `AppModule`; exposes `/api/v1/feedback` and `/api/v1/admin/feedback`.
 * Wires Postgres storage, R2 screenshots, project access checks, Linear, and Langfuse scores.
 */
import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../infrastructure/database/database.module";
import { AdminSecurityModule } from "../admin/admin-security.module";
import { ProjectsModule } from "../projects/projects.module";
import { FeedbackService } from "./application/services/feedback.service";
import { FeedbackAdminService } from "./application/services/feedback-admin.service";
import { FeedbackLangfuseClient } from "./infrastructure/langfuse/feedback-langfuse.client";
import { LinearClient } from "./infrastructure/linear/linear.client";
import { FeedbackRepository } from "./infrastructure/persistence/feedback.repository";
import { FeedbackScreenshotStore } from "./infrastructure/storage/feedback-screenshot.store";
import { FeedbackController } from "./presentation/http/controllers/feedback.controller";
import { FeedbackAdminController } from "./presentation/http/controllers/feedback-admin.controller";
import { FeedbackRateLimitGuard } from "./presentation/http/guards/rate-limit.guard";

// Feedback rows live in Postgres. Linear and Langfuse are best-effort mirrors.
@Module({
	controllers: [FeedbackAdminController, FeedbackController],
	imports: [AdminSecurityModule, DatabaseModule, ProjectsModule],
	providers: [
		FeedbackAdminService,
		FeedbackLangfuseClient,
		FeedbackRateLimitGuard,
		FeedbackRepository,
		FeedbackScreenshotStore,
		FeedbackService,
		LinearClient,
	],
})
export class FeedbackModule {}
