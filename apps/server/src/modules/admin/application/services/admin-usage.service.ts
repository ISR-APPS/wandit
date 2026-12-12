/**
 * Admin cost views: the usage event log of a pool or a project, the proxy requests of one builder turn,
 * the cost check per UTC day and operation, and the project infrastructure.
 * AdminUsageController calls it. It calls AdminUsageRepository, AdminConversationsRepository, and the admin-cost-check rules.
 */
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
	type AdminChatCallsResponse,
	type AdminCostCheckQuery,
	type AdminCostCheckResponse,
	type AdminProjectInfrastructure,
	type AdminTurnRequestsResponse,
	type AdminUsageQuery,
	appWorkerName,
	type PaginationQuery,
} from "@wandit/contracts";

import { DEFAULT_USD_MICROS_PER_CREDIT } from "../../../metering/domain/model-pricing";
import { AdminConversationsRepository } from "../../infrastructure/persistence/admin-conversations.repository";
import { AdminUsageRepository } from "../../infrastructure/persistence/admin-usage.repository";
import type { AdminCostScope } from "../../infrastructure/persistence/ai-usage-cost.sql";
import {
	assembleCostCheckRow,
	costCheckRange,
	costCheckTotals,
} from "./admin-cost-check";

const MS_PER_DAY = 86_400_000;

/** Read-only. It throws NotFoundException for an unknown turn or project. An unknown user or organization gives empty results. */
@Injectable()
export class AdminUsageService {
	constructor(
		@Inject(AdminUsageRepository)
		private readonly usageRepository: AdminUsageRepository,
		@Inject(AdminConversationsRepository)
		private readonly conversationsRepository: AdminConversationsRepository,
	) {}

	/** One page of the usage event log of a pool or a project, newest first. `day` keeps one UTC day. */
	listUsage(
		scope: AdminCostScope,
		query: AdminUsageQuery,
	): Promise<AdminChatCallsResponse> {
		const from =
			query.day === undefined
				? undefined
				: new Date(`${query.day}T00:00:00.000Z`);
		const to =
			from === undefined ? undefined : new Date(from.getTime() + MS_PER_DAY);

		return this.conversationsRepository.listUsageCalls(
			{ kind: "cost", scope, from, to },
			query,
		);
	}

	/** One page of the proxy requests of a turn, oldest first, with the sums of the whole turn. Throws 404 for an unknown turn. */
	async listTurnRequests(
		turnId: string,
		query: PaginationQuery,
	): Promise<AdminTurnRequestsResponse> {
		const [turn, requests] = await Promise.all([
			this.usageRepository.findTurn(turnId),
			this.usageRepository.listTurnRequests(turnId, query),
		]);
		if (turn === null) throw new NotFoundException("Turn not found");

		return {
			items: requests.items,
			page: query.page,
			pageSize: query.pageSize,
			total: requests.totals.requestCount,
			turn: { ...turn, ...requests.totals },
		};
	}

	/** The cost check of a pool or a project over the last `days` UTC days, today included. */
	async getCostCheck(
		scope: AdminCostScope,
		query: AdminCostCheckQuery,
	): Promise<AdminCostCheckResponse> {
		const range = costCheckRange(new Date(), query.days);
		const dbRows = await this.usageRepository.costCheckRows(scope, range);
		// The anchor of new holds. ModelPricingService reads the same constant, and no runtime option changes it.
		const rows = dbRows.map((row) =>
			assembleCostCheckRow(row, DEFAULT_USD_MICROS_PER_CREDIT),
		);

		return {
			from: range.from.toISOString(),
			to: range.to.toISOString(),
			aiUsdMicrosPerCredit: DEFAULT_USD_MICROS_PER_CREDIT,
			rows,
			totals: costCheckTotals(rows),
		};
	}

	/** The vendor resources of a project, to compare with the Supabase and Cloudflare dashboards. Throws 404 for a missing project. */
	async getProjectInfrastructure(
		projectId: string,
	): Promise<AdminProjectInfrastructure> {
		const infrastructure =
			await this.usageRepository.findProjectInfrastructure(projectId);
		if (infrastructure === null) {
			throw new NotFoundException("Project not found");
		}

		return {
			...infrastructure,
			// Only a V2 app has a user Worker. The publish task uploads it under this name.
			workerScriptName:
				infrastructure.engine === "v2_app" ? appWorkerName(projectId) : null,
		};
	}
}
