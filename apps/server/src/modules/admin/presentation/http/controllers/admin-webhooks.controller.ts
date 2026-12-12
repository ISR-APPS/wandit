/**
 * Admin HTTP routes for stored Stripe webhook events: list the unsettled events and replay one.
 * The class guards need an admin with billing:manage. It calls AdminWebhookReplayService.
 */
import {
	Controller,
	Get,
	HttpCode,
	HttpStatus,
	Inject,
	Param,
	Post,
} from "@nestjs/common";
import type { AuthUser } from "@wandit/auth";
import type {
	AdminUnsettledWebhookEventsResponse,
	AdminWebhookReplayResponse,
} from "@wandit/contracts";

import { CurrentUser } from "../../../../auth";
import { AdminWebhookReplayService } from "../../../application/services/admin-webhook-replay.service";
import { AdminOnly } from "../decorators/admin-only.decorator";
import { AdminPermission } from "../decorators/admin-permission.decorator";

@Controller("v1/admin/webhooks")
@AdminOnly()
@AdminPermission({ billing: ["manage"] })
export class AdminWebhooksController {
	constructor(
		@Inject(AdminWebhookReplayService)
		private readonly replayService: AdminWebhookReplayService,
	) {}

	/** GET /api/v1/admin/webhooks/unsettled. The admin Billing ops card reads it. */
	@Get("unsettled")
	listUnsettled(): Promise<AdminUnsettledWebhookEventsResponse> {
		return this.replayService.listUnsettled();
	}

	@Post(":id/replay")
	@HttpCode(HttpStatus.ACCEPTED)
	replay(
		@Param("id") eventId: string,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminWebhookReplayResponse> {
		return this.replayService.enqueue(admin.id, eventId);
	}
}
