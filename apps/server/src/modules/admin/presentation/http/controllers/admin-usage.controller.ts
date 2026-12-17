/**
 * Read-only admin cost routes (paths in adminRoutes): the usage event log and the cost check of a user pool,
 * a team pool, or a project, the project infrastructure, and the proxy requests of one builder turn.
 * It calls AdminUsageService. Each route needs costs:read and the read permission of its subject.
 */
import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import {
	type AdminChatCallsResponse,
	type AdminCostCheckQuery,
	type AdminCostCheckResponse,
	type AdminProjectInfrastructure,
	type AdminTurnRequestsResponse,
	type AdminUsageQuery,
	adminCostCheckQuerySchema,
	adminUsageQuerySchema,
	type PaginationQuery,
	paginationQuerySchema,
	uuidSchema,
} from "@wandit/contracts";

import { ZodValidationPipe } from "../../../../../infrastructure/http/zod-validation.pipe";
import { AdminUsageService } from "../../../application/services/admin-usage.service";
import { AdminOnly } from "../decorators/admin-only.decorator";
import { AdminPermission } from "../decorators/admin-permission.decorator";

/**
 * Eight GET routes. The handler permission replaces the class permission, so each handler names costs:read again.
 * userId and organizationId are text ids, not uuids. They go only into SQL parameters.
 */
@Controller("v1/admin")
@AdminOnly()
// Safe default: a handler without its own permission still needs costs:read.
@AdminPermission({ costs: ["read"] })
export class AdminUsageController {
	constructor(
		@Inject(AdminUsageService)
		private readonly usageService: AdminUsageService,
	) {}

	@Get("users/:userId/usage")
	@AdminPermission({ users: ["read"], costs: ["read"] })
	userUsage(
		@Param("userId") userId: string,
		@Query(new ZodValidationPipe(adminUsageQuerySchema)) query: AdminUsageQuery,
	): Promise<AdminChatCallsResponse> {
		return this.usageService.listUsage({ kind: "user", userId }, query);
	}

	@Get("users/:userId/cost-check")
	@AdminPermission({ users: ["read"], costs: ["read"] })
	userCostCheck(
		@Param("userId") userId: string,
		@Query(new ZodValidationPipe(adminCostCheckQuerySchema))
		query: AdminCostCheckQuery,
	): Promise<AdminCostCheckResponse> {
		return this.usageService.getCostCheck({ kind: "user", userId }, query);
	}

	@Get("organizations/:organizationId/usage")
	@AdminPermission({ organizations: ["read"], costs: ["read"] })
	organizationUsage(
		@Param("organizationId") organizationId: string,
		@Query(new ZodValidationPipe(adminUsageQuerySchema)) query: AdminUsageQuery,
	): Promise<AdminChatCallsResponse> {
		return this.usageService.listUsage(
			{ kind: "organization", organizationId },
			query,
		);
	}

	@Get("organizations/:organizationId/cost-check")
	@AdminPermission({ organizations: ["read"], costs: ["read"] })
	organizationCostCheck(
		@Param("organizationId") organizationId: string,
		@Query(new ZodValidationPipe(adminCostCheckQuerySchema))
		query: AdminCostCheckQuery,
	): Promise<AdminCostCheckResponse> {
		return this.usageService.getCostCheck(
			{ kind: "organization", organizationId },
			query,
		);
	}

	@Get("projects/:projectId/usage")
	@AdminPermission({ users: ["read"], costs: ["read"] })
	projectUsage(
		@Param("projectId", new ZodValidationPipe(uuidSchema)) projectId: string,
		@Query(new ZodValidationPipe(adminUsageQuerySchema)) query: AdminUsageQuery,
	): Promise<AdminChatCallsResponse> {
		return this.usageService.listUsage({ kind: "project", projectId }, query);
	}

	@Get("projects/:projectId/cost-check")
	@AdminPermission({ users: ["read"], costs: ["read"] })
	projectCostCheck(
		@Param("projectId", new ZodValidationPipe(uuidSchema)) projectId: string,
		@Query(new ZodValidationPipe(adminCostCheckQuerySchema))
		query: AdminCostCheckQuery,
	): Promise<AdminCostCheckResponse> {
		return this.usageService.getCostCheck(
			{ kind: "project", projectId },
			query,
		);
	}

	@Get("projects/:projectId/infrastructure")
	@AdminPermission({ users: ["read"], costs: ["read"] })
	projectInfrastructure(
		@Param("projectId", new ZodValidationPipe(uuidSchema)) projectId: string,
	): Promise<AdminProjectInfrastructure> {
		return this.usageService.getProjectInfrastructure(projectId);
	}

	@Get("turns/:turnId/requests")
	@AdminPermission({ conversations: ["read"], costs: ["read"] })
	turnRequests(
		@Param("turnId", new ZodValidationPipe(uuidSchema)) turnId: string,
		@Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
	): Promise<AdminTurnRequestsResponse> {
		return this.usageService.listTurnRequests(turnId, query);
	}
}
