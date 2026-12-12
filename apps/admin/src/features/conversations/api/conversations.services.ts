/**
 * Fetch calls of the admin conversations feature: chats, AI calls, failures, the usage log, turn requests, and the cost check.
 * The hooks in conversations.queries.ts call them. Each call parses the answer with its schema from @wandit/contracts.
 */
import {
	adminAiFailuresResponseSchema,
	adminChatCallsResponseSchema,
	adminChatDetailSchema,
	adminChatMessagesResponseSchema,
	adminCostCheckQuerySchema,
	adminCostCheckResponseSchema,
	adminGenerationAttemptDetailSchema,
	adminGenerationSurfaceSchema,
	adminListChatFailuresQuerySchema,
	adminListProjectChatsResponseSchema,
	adminListUserChatsResponseSchema,
	adminRoutes,
	adminTurnRequestsResponseSchema,
	adminUsageQuerySchema,
	paginationQuerySchema,
} from "@wandit/contracts";

import { apiGet } from "@/lib/api-client";

import type {
	AiFailuresResponse,
	ChatCallsResponse,
	ChatDetail,
	ChatMessagesResponse,
	CostCheckParams,
	CostCheckResponse,
	GenerationAttemptDetail,
	GetGenerationAttemptParams,
	ListAiFailuresParams,
	ListChatCallsParams,
	ListChatMessagesParams,
	ListProjectChatsParams,
	ListTurnRequestsParams,
	ListUsageParams,
	ListUserChatsParams,
	ProjectChatsResponse,
	TurnRequestsResponse,
	UsageScope,
	UserChatsResponse,
} from "./conversations.dto";

// Each scope has its own route, because the server checks a different read permission for each.
const USAGE_ROUTES: Record<UsageScope["kind"], (id: string) => string> = {
	user: adminRoutes.userUsage,
	organization: adminRoutes.organizationUsage,
	project: adminRoutes.projectUsage,
};

const COST_CHECK_ROUTES: Record<UsageScope["kind"], (id: string) => string> = {
	user: adminRoutes.userCostCheck,
	organization: adminRoutes.organizationCostCheck,
	project: adminRoutes.projectCostCheck,
};

function pageQuery(input: { page?: number; pageSize?: number }) {
	return paginationQuerySchema.parse(input);
}

export async function listProjectChats({
	projectId,
	...params
}: ListProjectChatsParams): Promise<ProjectChatsResponse> {
	const query = pageQuery(params);
	const payload = await apiGet<unknown>(
		adminRoutes.projectChats(projectId),
		query,
	);

	return adminListProjectChatsResponseSchema.parse(payload);
}

export async function listUserChats({
	userId,
	...params
}: ListUserChatsParams): Promise<UserChatsResponse> {
	const query = pageQuery(params);
	const payload = await apiGet<unknown>(adminRoutes.userChats(userId), query);

	return adminListUserChatsResponseSchema.parse(payload);
}

export async function getChatDetail(chatId: string): Promise<ChatDetail> {
	const payload = await apiGet<unknown>(adminRoutes.chat(chatId));

	return adminChatDetailSchema.parse(payload);
}

export async function listChatMessages({
	chatId,
	...params
}: ListChatMessagesParams): Promise<ChatMessagesResponse> {
	const query = pageQuery(params);
	const payload = await apiGet<unknown>(
		adminRoutes.chatMessages(chatId),
		query,
	);

	return adminChatMessagesResponseSchema.parse(payload);
}

export async function listChatCalls({
	chatId,
	...params
}: ListChatCallsParams): Promise<ChatCallsResponse> {
	const query = pageQuery(params);
	const payload = await apiGet<unknown>(adminRoutes.chatCalls(chatId), query);

	return adminChatCallsResponseSchema.parse(payload);
}

/** One page of the usage events of a pool or a project, newest first. Each row is an AiCall, as on the chat page. */
export async function listUsage({
	scope,
	...params
}: ListUsageParams): Promise<ChatCallsResponse> {
	const query = adminUsageQuerySchema.parse(params);
	const payload = await apiGet<unknown>(
		USAGE_ROUTES[scope.kind](scope.id),
		query,
	);

	return adminChatCallsResponseSchema.parse(payload);
}

/** One page of the LLM proxy requests of one V2 builder turn, with the cost sums of the whole turn. */
export async function listTurnRequests({
	turnId,
	...params
}: ListTurnRequestsParams): Promise<TurnRequestsResponse> {
	const query = pageQuery(params);
	const payload = await apiGet<unknown>(
		adminRoutes.turnRequests(turnId),
		query,
	);

	return adminTurnRequestsResponseSchema.parse(payload);
}

/** The cost check of a pool or a project: one row per UTC day and operation, with flags. */
export async function getCostCheck({
	scope,
	days,
}: CostCheckParams): Promise<CostCheckResponse> {
	const query = adminCostCheckQuerySchema.parse({ days });
	const payload = await apiGet<unknown>(
		COST_CHECK_ROUTES[scope.kind](scope.id),
		query,
	);

	return adminCostCheckResponseSchema.parse(payload);
}

export async function listAiFailures(
	params: ListAiFailuresParams,
): Promise<AiFailuresResponse> {
	const parsedQuery = adminListChatFailuresQuerySchema.parse({
		...params,
		surface: params.surface?.join(","),
	});
	const payload = await apiGet<unknown>(adminRoutes.aiFailures, {
		...parsedQuery,
		surface: parsedQuery.surface?.join(","),
	});

	return adminAiFailuresResponseSchema.parse(payload);
}

export async function getGenerationAttempt({
	surface,
	attemptId,
}: GetGenerationAttemptParams): Promise<GenerationAttemptDetail> {
	const parsedSurface = adminGenerationSurfaceSchema.parse(surface);
	const payload = await apiGet<unknown>(
		adminRoutes.generationAttempt(parsedSurface, attemptId),
	);

	return adminGenerationAttemptDetailSchema.parse(payload);
}
