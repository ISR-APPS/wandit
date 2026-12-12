/**
 * Admin API for user accounts: list, detail, credit ledger, credit grants, Starter pass, role, and ban.
 * The admin app calls these routes under /api/v1/admin/users.
 * Each handler calls AdminUsersService. AdminGuard checks the permission.
 */
import {
	Body,
	Controller,
	Get,
	HttpCode,
	Inject,
	Param,
	Post,
	Put,
	Query,
} from "@nestjs/common";
import type { AuthUser } from "@wandit/auth";
import {
	type AdminGrantCreditsInput,
	type AdminListUsersQuery,
	type AdminListUsersResponse,
	type AdminSetAdminViewsInput,
	type AdminSetBannedInput,
	type AdminSetRoleInput,
	type AdminStarterPassBody,
	type AdminStarterPassResponse,
	type AdminUserCreditLedgerResponse,
	type AdminUserDetail,
	type AdminUserPagesQuery,
	type AdminUserPagesResponse,
	type AdminUserProjectsQuery,
	type AdminUserProjectsResponse,
	adminGrantCreditsInputSchema,
	adminListUsersQuerySchema,
	adminSetAdminViewsInputSchema,
	adminSetBannedInputSchema,
	adminSetRoleInputSchema,
	adminStarterPassBodySchema,
	adminUserPagesQuerySchema,
	adminUserProjectsQuerySchema,
	type PaginationQuery,
	paginationQuerySchema,
} from "@wandit/contracts";

import { ZodValidationPipe } from "../../../../../infrastructure/http/zod-validation.pipe";
import { CurrentUser } from "../../../../auth";
import { AdminUsersService } from "../../../application/services/admin-users.service";
import { AdminOnly } from "../decorators/admin-only.decorator";
import { AdminPermission } from "../decorators/admin-permission.decorator";

@Controller("v1/admin/users")
@AdminOnly()
@AdminPermission({ users: ["read"] })
export class AdminUsersController {
	constructor(
		@Inject(AdminUsersService)
		private readonly adminUsersService: AdminUsersService,
	) {}

	@Get()
	list(
		@Query(new ZodValidationPipe(adminListUsersQuerySchema))
		query: AdminListUsersQuery,
	): Promise<AdminListUsersResponse> {
		return this.adminUsersService.listUsers(query);
	}

	@Get(":userId/pages")
	pages(
		@Param("userId") userId: string,
		@Query(new ZodValidationPipe(adminUserPagesQuerySchema))
		query: AdminUserPagesQuery,
	): Promise<AdminUserPagesResponse> {
		return this.adminUsersService.listUserPages(userId, query);
	}

	@Get(":userId/projects")
	projects(
		@Param("userId") userId: string,
		@Query(new ZodValidationPipe(adminUserProjectsQuerySchema))
		query: AdminUserProjectsQuery,
	): Promise<AdminUserProjectsResponse> {
		return this.adminUsersService.listUserProjects(userId, query);
	}

	// Security: users:read of the class is enough. The ledger is part of the user record that it shows.
	@Get(":userId/credit-ledger")
	creditLedger(
		@Param("userId") userId: string,
		@Query(new ZodValidationPipe(paginationQuerySchema))
		query: PaginationQuery,
	): Promise<AdminUserCreditLedgerResponse> {
		return this.adminUsersService.listUserCreditLedger(userId, query);
	}

	@Get(":userId")
	detail(@Param("userId") userId: string): Promise<AdminUserDetail> {
		return this.adminUsersService.getUserDetail(userId);
	}

	// Support reaches this route only when an admin ticks the "credits" view.
	@Post(":userId/credits")
	@AdminPermission({ users: ["read"], credits: ["grant"] })
	@HttpCode(200)
	grantCredits(
		@Param("userId") userId: string,
		@Body(new ZodValidationPipe(adminGrantCreditsInputSchema))
		body: AdminGrantCreditsInput,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminUserDetail> {
		return this.adminUsersService.grantCredits(admin, userId, body);
	}

	// The Starter pass unlocks credits, so it takes the credit grant permission.
	@Post(":userId/starter-pass")
	@AdminPermission({ users: ["read"], credits: ["grant"] })
	@HttpCode(200)
	grantStarterPass(
		@Param("userId") userId: string,
		@Body(new ZodValidationPipe(adminStarterPassBodySchema))
		body: AdminStarterPassBody,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminStarterPassResponse> {
		return this.adminUsersService.grantStarterPass(admin, userId, body);
	}

	@Post(":userId/starter-pass/revoke")
	@AdminPermission({ users: ["read"], credits: ["grant"] })
	@HttpCode(200)
	revokeStarterPass(
		@Param("userId") userId: string,
		@Body(new ZodValidationPipe(adminStarterPassBodySchema))
		body: AdminStarterPassBody,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminStarterPassResponse> {
		return this.adminUsersService.revokeStarterPass(admin, userId, body);
	}

	@Post(":userId/role")
	@AdminPermission({ users: ["set-role"] })
	@HttpCode(200)
	setRole(
		@Param("userId") userId: string,
		@Body(new ZodValidationPipe(adminSetRoleInputSchema))
		body: AdminSetRoleInput,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminUserDetail> {
		return this.adminUsersService.setRole(admin.id, userId, body);
	}

	@Post(":userId/banned")
	@AdminPermission({ users: ["ban"] })
	@HttpCode(200)
	setBanned(
		@Param("userId") userId: string,
		@Body(new ZodValidationPipe(adminSetBannedInputSchema))
		body: AdminSetBannedInput,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminUserDetail> {
		return this.adminUsersService.setBanned(admin.id, userId, body);
	}

	@Put(":userId/admin-views")
	@AdminPermission({ users: ["set-role"] })
	@HttpCode(200)
	setAdminViews(
		@Param("userId") userId: string,
		@Body(new ZodValidationPipe(adminSetAdminViewsInputSchema))
		body: AdminSetAdminViewsInput,
		@CurrentUser() admin: AuthUser,
	): Promise<AdminUserDetail> {
		return this.adminUsersService.setAdminViews(admin.id, userId, body);
	}
}
