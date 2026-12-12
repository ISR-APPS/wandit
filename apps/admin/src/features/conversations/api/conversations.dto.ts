/**
 * Types of the admin conversations feature: chats, AI calls, the usage log, turn requests, and the cost check.
 * The services, the hooks, and the components of this feature import them.
 * The contract types come from @wandit/contracts.
 */
import type {
	AdminAiFailureSurface,
	AdminGenerationSurface,
} from "@wandit/contracts";

export type {
	AdminAiCall as AiCall,
	AdminAiCostProvenance as AiCostProvenance,
	AdminAiFailure as AiFailure,
	AdminAiFailureSurface as AiFailureSurface,
	AdminAiFailuresResponse as AiFailuresResponse,
	AdminChatCallsResponse as ChatCallsResponse,
	AdminChatDetail as ChatDetail,
	AdminChatMessage as ChatMessage,
	AdminChatMessagesResponse as ChatMessagesResponse,
	AdminChatOwner as ChatOwner,
	AdminChatSummary as ChatSummary,
	AdminCostCheckFlag as CostCheckFlag,
	AdminCostCheckResponse as CostCheckResponse,
	AdminCostCheckRow as CostCheckRow,
	AdminGenerationAttemptDetail as GenerationAttemptDetail,
	AdminGenerationSurface as GenerationSurface,
	AdminListProjectChatsResponse as ProjectChatsResponse,
	AdminListUserChatsResponse as UserChatsResponse,
	AdminProviderRef as ProviderRef,
	AdminTurnRequest as TurnRequest,
	AdminTurnRequestsResponse as TurnRequestsResponse,
} from "@wandit/contracts";

export type ConversationPageParams = {
	page?: number;
	pageSize?: number;
};

export type ListProjectChatsParams = ConversationPageParams & {
	projectId: string;
};

export type ListUserChatsParams = ConversationPageParams & {
	userId: string;
};

export type ListChatMessagesParams = ConversationPageParams & {
	chatId: string;
};

export type ListChatCallsParams = ConversationPageParams & {
	chatId: string;
};

export type ListAiFailuresParams = ConversationPageParams & {
	kind?: string;
	source?: string;
	provider?: string;
	surface?: AdminAiFailureSurface[];
	since?: string;
};

/**
 * The pool or the project whose usage log and cost check the admin reads.
 * A user scope is the personal pool of that user. An organization scope is the team pool.
 */
export type UsageScope = {
	kind: "user" | "organization" | "project";
	/** The user id, the organization id, or the project id, as kind says. */
	id: string;
};

/** Input of listUsage and useUsageQuery. The scope picks the server route. */
export type ListUsageParams = ConversationPageParams & {
	scope: UsageScope;
	/** One UTC day, for example "2026-11-22". Undefined lists all days. */
	day?: string;
};

/** Input of listTurnRequests and useTurnRequestsQuery. TurnRequestsDrawer sends 50 rows per page. */
export type ListTurnRequestsParams = ConversationPageParams & {
	/** `builder_turns` id of one V2 builder turn. */
	turnId: string;
};

/** Input of getCostCheck and useCostCheckQuery. The scope picks the server route. */
export type CostCheckParams = {
	scope: UsageScope;
	/** Number of UTC days back from today, today included. The server accepts 1 to 90. */
	days: number;
};

export type GetGenerationAttemptParams = {
	surface: AdminGenerationSurface;
	attemptId: string;
};
