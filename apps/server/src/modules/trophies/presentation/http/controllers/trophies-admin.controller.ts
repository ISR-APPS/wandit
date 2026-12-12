/**
 * Admin HTTP route of the stored trophies of one user, under `/api/v1/admin/users`.
 * The admin app calls it from the user detail page. It calls TrophiesService.listStored.
 * AdminGuard lets only staff with users:read pass. The route is read-only: no unlock, no revoke.
 */
import { Controller, Get, Inject, Param } from "@nestjs/common";
import type { AdminUserTrophiesResponse } from "@wandit/contracts";

import { AdminOnly } from "../../../../admin/presentation/http/decorators/admin-only.decorator";
import { AdminPermission } from "../../../../admin/presentation/http/decorators/admin-permission.decorator";
import { TrophiesService } from "../../../application/services/trophies.service";

/** Read-only admin view of `user_trophies`. The admin metadata spec checks the guard and the permission. */
@Controller("v1/admin/users")
@AdminOnly()
@AdminPermission({ users: ["read"] })
export class TrophiesAdminController {
	constructor(
		@Inject(TrophiesService)
		private readonly trophiesService: TrophiesService,
	) {}

	/** The stored trophies of the user, newest first, with the points total and the level. */
	@Get(":userId/trophies")
	list(@Param("userId") userId: string): Promise<AdminUserTrophiesResponse> {
		return this.trophiesService.listStored(userId);
	}
}
