/**
 * Admin contracts for chats, the usage event log, and the cost check.
 * The admin app parses the answers. The server admin module returns them.
 * The usage event log serves the chat, user, organization, and project scopes.
 */
import { z } from "zod";
import {
	paginatedResultSchema,
	paginationQuerySchema,
} from "../http/pagination";
import { llmProxyRequestStatusSchema } from "../v2/llm-proxy";
import { builderTurnStatusSchema } from "../v2/turns";
import { adminAiCostProvenanceSchema, optionalCsvEnum } from "./admin";
import { aiErrorDataSchema } from "./ai-errors";
import { TOPUP_CREDITS_PER_USD } from "./billing";
import {
	isoDateSchema,
	isoDateTimeSchema,
	uuidSchema,
} from "./shared/primitives";

export const adminChatOwnerSchema = z.object({
	id: z.string().nullable(),
	name: z.string(),
	email: z.string(),
	image: z.string().nullable(),
});

export type AdminChatOwner = z.infer<typeof adminChatOwnerSchema>;

export const adminChatSummarySchema = z.object({
	id: uuidSchema,
	projectId: uuidSchema,
	projectName: z.string().nullable(),
	messageCount: z.number().int(),
	failedTurnCount: z.number().int(),
	totalTokens: z.number().int().nullable(),
	// Centi-credits the payer paid for the chat events, their children, and their grandchildren.
	totalCreditsCenti: z.number().int().nullable(),
	// Provider cost of the same events in USD micros. Null when no event has a known cost.
	totalCostUsdMicros: z.number().int().nullable(),
	lastMessageAt: isoDateTimeSchema.nullable(),
	createdAt: isoDateTimeSchema,
	owner: adminChatOwnerSchema.nullable(),
});

export type AdminChatSummary = z.infer<typeof adminChatSummarySchema>;

export const adminChatDetailSchema = z.object({
	chat: z.object({
		id: uuidSchema,
		createdAt: isoDateTimeSchema,
		updatedAt: isoDateTimeSchema,
	}),
	project: z
		.object({
			id: uuidSchema,
			name: z.string(),
		})
		.nullable(),
	owner: adminChatOwnerSchema.nullable(),
	messageCount: z.number().int(),
	failedTurnCount: z.number().int(),
	totalTokens: z.number().int().nullable(),
	cacheReadTokens: z.number().int().nullable(),
	cacheWriteTokens: z.number().int().nullable(),
	totalCostUsdMicros: z.number().int().nullable(),
	totalCreditsCenti: z.number().int().nullable(),
	usageSummary: z.array(
		z.object({
			operation: z.string(),
			model: z.string().nullable(),
			calls: z.number().int(),
			inputTokens: z.number().int().nullable(),
			outputTokens: z.number().int().nullable(),
			cacheReadTokens: z.number().int().nullable(),
			cacheWriteTokens: z.number().int().nullable(),
			costUsdMicros: z.number().int().nullable(),
			creditsCenti: z.number().int().nullable(),
		}),
	),
});

export type AdminChatDetail = z.infer<typeof adminChatDetailSchema>;

export const adminChatMessageSchema = z.object({
	id: z.string().min(1),
	role: z.enum(["user", "assistant", "system"]),
	seq: z.number().int(),
	createdAt: isoDateTimeSchema,
	parts: z.array(z.unknown()),
	metadata: z.unknown().nullable(),
	failure: aiErrorDataSchema.nullable(),
	sentryEventId: z.string().nullable(),
});

export type AdminChatMessage = z.infer<typeof adminChatMessageSchema>;

/** Statuses of one `ai_usage_events` row. Mirrors the `ai_usage_status` DB enum. */
export const adminUsageEventStatuses = [
	"reserved",
	"settled",
	"reconciled",
	"refunded",
	"reconcile_failed",
] as const;

export const adminUsageEventStatusSchema = z.enum(adminUsageEventStatuses);

export type AdminUsageEventStatus = z.infer<typeof adminUsageEventStatusSchema>;

/**
 * Kinds of vendor id on one admin usage row. The admin looks the id up in the vendor console.
 * `provider_request` is the provider id of one `ai_provider_call_evidence` receipt.
 */
export const adminProviderRefKinds = [
	"gateway_generation",
	"exa_request",
	"firecrawl_scrape",
	"eas_build",
	"github_run",
	"supabase_project",
	"worker_script",
	"provider_request",
	"trigger_run",
] as const;

/** One vendor id of an admin usage row. */
export const adminProviderRefSchema = z.object({
	kind: z.enum(adminProviderRefKinds),
	id: z.string().min(1),
});

export type AdminProviderRef = z.infer<typeof adminProviderRefSchema>;

/**
 * The vendor id keys that the settle writers put in `ai_usage_events.raw_usage`.
 * The admin event log reads them. Other keys of raw_usage stay on the server.
 */
export const usageEventVendorRefsSchema = z.object({
	// Exa request id of a web_search settle.
	exaRequestId: z.string().nullish(),
	// Firecrawl scrape ids of a web_fetch or site_capture settle, one per scraped page.
	firecrawlScrapeIds: z.array(z.string()).nullish(),
	// EAS build id of a mobile_build settle. The refund replaces raw_usage, so a refunded build has no id.
	easBuildId: z.string().nullish(),
	// GitHub Actions run id of a desktop_build settle. The refund replaces raw_usage, so a refunded build has no id.
	ciRunId: z.string().nullish(),
	// Supabase project ref of a backend_hosting event.
	supabaseProjectRef: z.string().nullish(),
	// Cloudflare Workers for Platforms script name of an app_hosting event.
	workerScriptName: z.string().nullish(),
});

/**
 * One row of the admin usage event log, newest first.
 * The chat page and the user, organization, and project logs use the same row.
 */
export const adminAiCallSchema = z.object({
	// The `ai_usage_events` id, the `ai_usage_generation_refs` id, or the `ai_provider_call_evidence` id (see rowKind).
	id: uuidSchema,
	// event: one usage event. generation: one gateway generation of that event.
	// provider_call: one vendor receipt of that event. The cost of the last two is part of the event cost.
	rowKind: z.enum(["event", "generation", "provider_call"]),
	operation: z.string(),
	// Status of the usage event. A generation row and a provider_call row show the status of their event.
	status: adminUsageEventStatusSchema,
	model: z.string().nullable(),
	// Model provider. For a provider_call row, the transport of the receipt, for example "serper".
	provider: z.string().nullable(),
	inputTokens: z.number().int().nullable(),
	outputTokens: z.number().int().nullable(),
	cacheReadTokens: z.number().int().nullable(),
	cacheWriteTokens: z.number().int().nullable(),
	reasoningTokens: z.number().int().nullable(),
	totalTokens: z.number().int().nullable(),
	// Provider cost in decimal USD.
	costUsd: z.number().nullable(),
	// Where costUsd comes from. Null when costUsd is null.
	costProvenance: adminAiCostProvenanceSchema.nullable(),
	// Centi-credits that the payer paid: 0 for a refunded event.
	// Null while the hold is reserved, and on generation and provider_call rows.
	creditsCenti: z.number().int().nullable(),
	messageId: z.string().min(1).nullable(),
	gatewayGenerationId: z.string().nullable(),
	// V2 project of the usage event. Null on V1 operations.
	projectId: uuidSchema.nullable(),
	projectName: z.string().nullable(),
	chatId: uuidSchema.nullable(),
	// `builder_turns` id. Set only on an agent_session event row.
	turnId: uuidSchema.nullable(),
	// Vendor ids of the row. The server never returns raw_usage itself.
	providerRefs: z.array(adminProviderRefSchema),
	createdAt: isoDateTimeSchema,
});

export type AdminAiCall = z.infer<typeof adminAiCallSchema>;

/** Query of the user, organization, and project usage logs. `day` keeps one UTC day, for example "2026-11-22". */
export const adminUsageQuerySchema = paginationQuerySchema.extend({
	day: isoDateSchema.optional(),
});

export type AdminUsageQuery = z.infer<typeof adminUsageQuerySchema>;

/**
 * Margin of a charge at the list price of a credit, in percent with one decimal, for example 65.4.
 * The server cost check and the admin app use it. Null when the charge is 0 or less.
 */
export function listPriceMarginPct(
	costUsdMicros: number,
	chargedCentiCredits: number,
): number | null {
	// 1 USD buys TOPUP_CREDITS_PER_USD credits, and 1 credit is 100 centi-credits. 1 USD is 1,000,000 micros.
	const revenueUsdMicros =
		(chargedCentiCredits * 1_000_000) / (TOPUP_CREDITS_PER_USD * 100);
	if (revenueUsdMicros <= 0) return null;

	// Times 1,000, round, then divide by 10: a percent with one decimal.
	return (
		Math.round(((revenueUsdMicros - costUsdMicros) / revenueUsdMicros) * 1000) /
		10
	);
}

export const adminAiFailureSurfaces = [
	"chat",
	"image",
	"marketing",
	"connector",
	"page",
] as const;

export const adminAiFailureSurfaceSchema = z.enum(adminAiFailureSurfaces);

export type AdminAiFailureSurface = z.infer<typeof adminAiFailureSurfaceSchema>;

export const adminAiFailureSchema = z.object({
	surface: adminAiFailureSurfaceSchema,
	id: z.string(),
	chatId: uuidSchema.nullable(),
	projectId: uuidSchema.nullable(),
	userId: z.string().nullable(),
	kind: z.string(),
	source: z.string(),
	provider: z.string().nullable(),
	providerMessage: z.string().nullable(),
	requestId: z.string().nullable(),
	sentryEventId: z.string().nullable(),
	createdAt: isoDateTimeSchema,
});

export type AdminAiFailure = z.infer<typeof adminAiFailureSchema>;

export const adminListChatFailuresQuerySchema = paginationQuerySchema.extend({
	kind: z.string().optional(),
	source: z.string().optional(),
	provider: z.string().optional(),
	surface: optionalCsvEnum(adminAiFailureSurfaces),
	since: isoDateTimeSchema.optional(),
});

export type AdminListChatFailuresQuery = z.infer<
	typeof adminListChatFailuresQuerySchema
>;

export const adminGenerationSurfaces = [
	"image",
	"marketing",
	"connector",
	"page",
] as const;

export const adminGenerationSurfaceSchema = z.enum(adminGenerationSurfaces);

export type AdminGenerationSurface = z.infer<
	typeof adminGenerationSurfaceSchema
>;

export const adminGenerationAttemptDetailSchema = z.object({
	surface: adminGenerationSurfaceSchema,
	id: z.string(),
	status: z.string(),
	error: z.string().nullable(),
	kind: z.string().nullable(),
	source: z.string().nullable(),
	provider: z.string().nullable(),
	providerMessage: z.string().nullable(),
	requestId: z.string().nullable(),
	sentryEventId: z.string().nullable(),
	createdAt: isoDateTimeSchema,
	updatedAt: isoDateTimeSchema.nullable(),
	projectId: uuidSchema.nullable(),
	userId: z.string().nullable(),
	raw: z.record(z.string(), z.unknown()),
});

export type AdminGenerationAttemptDetail = z.infer<
	typeof adminGenerationAttemptDetailSchema
>;

export const adminListProjectChatsResponseSchema = paginatedResultSchema(
	adminChatSummarySchema,
);

export type AdminListProjectChatsResponse = z.infer<
	typeof adminListProjectChatsResponseSchema
>;

export const adminListUserChatsResponseSchema = paginatedResultSchema(
	adminChatSummarySchema,
);

export type AdminListUserChatsResponse = z.infer<
	typeof adminListUserChatsResponseSchema
>;

export const adminChatMessagesResponseSchema = paginatedResultSchema(
	adminChatMessageSchema,
);

export type AdminChatMessagesResponse = z.infer<
	typeof adminChatMessagesResponseSchema
>;

export const adminChatCallsResponseSchema =
	paginatedResultSchema(adminAiCallSchema);

export type AdminChatCallsResponse = z.infer<
	typeof adminChatCallsResponseSchema
>;

export const adminAiFailuresResponseSchema =
	paginatedResultSchema(adminAiFailureSchema);

export type AdminAiFailuresResponse = z.infer<
	typeof adminAiFailuresResponseSchema
>;

/** One `llm_proxy_requests` row of a V2 builder turn, oldest first. Rows are insert-only. */
export const adminTurnRequestSchema = z.object({
	id: uuidSchema,
	createdAt: isoDateTimeSchema,
	status: llmProxyRequestStatusSchema,
	// Short machine detail of a rejected or failed row, for example "run_cap". Null on "ok".
	reason: z.string().nullable(),
	// Model id that the proxy sent upstream. Null when nothing went upstream.
	model: z.string().nullable(),
	provider: z.string().nullable(),
	// Host that answered through the gateway, for example "baseten". Null without a gateway cost.
	gatewayProvider: z.string().nullable(),
	inputTokens: z.number().int().nullable(),
	outputTokens: z.number().int().nullable(),
	cacheReadTokens: z.number().int().nullable(),
	cacheWriteTokens: z.number().int().nullable(),
	// usd_micros of the row: the gateway cost when known, else the price-table cost. Null for a rejection.
	catalogUsdMicros: z.number().int().nullable(),
	// Real gateway cost in USD micros. Null when the price table priced the row.
	gatewayUsdMicros: z.number().int().nullable(),
	// Gateway generation id (gen_...), else the provider request id.
	upstreamRequestId: z.string().nullable(),
	latencyMs: z.number().int().nullable(),
});

export type AdminTurnRequest = z.infer<typeof adminTurnRequestSchema>;

/** Answer of GET adminRoutes.turnRequests: one page of proxy requests and the sums of the whole turn. */
export const adminTurnRequestsResponseSchema = paginatedResultSchema(
	adminTurnRequestSchema,
).extend({
	turn: z.object({
		id: uuidSchema,
		status: builderTurnStatusSchema,
		triggerRunId: z.string().nullable(),
		projectId: uuidSchema,
		chatId: uuidSchema.nullable(),
		// Settled centi-credits of the turn. Null until settlement.
		creditsCenti: z.number().int().nullable(),
		// Trigger.dev cost of the run in USD micros. The platform pays it. Null for a host-runner turn.
		computeUsdMicros: z.number().int().nullable(),
		// Proxy rows of the turn, all statuses.
		requestCount: z.number().int(),
		// Sum of usd_micros of all rows.
		catalogUsdMicros: z.number().int(),
		// Sum of gateway_usd_micros of all rows.
		gatewayUsdMicros: z.number().int(),
		// Sum of coalesce(gateway_usd_micros, usd_micros) of all rows: the best-known provider cost.
		realUsdMicros: z.number().int(),
	}),
});

export type AdminTurnRequestsResponse = z.infer<
	typeof adminTurnRequestsResponseSchema
>;

/**
 * How the admin cost check compares the charge of one operation with its provider cost.
 * ai_anchor: the AI credit anchor. third_party_markup: vendor cost plus the vendor markup.
 * fixed_price: a value price, only a negative margin is a flag. platform_cost: the platform pays, no flag.
 */
export const adminCostRules = [
	"ai_anchor",
	"third_party_markup",
	"fixed_price",
	"platform_cost",
] as const;

export type AdminCostRule = (typeof adminCostRules)[number];

/**
 * Flags of one cost check row. below_ai_anchor and below_markup mean that the charge is below the rule.
 * ledger_drift means that the credit ledger and the event charges do not agree.
 */
export const adminCostCheckFlags = [
	"negative_margin",
	"below_ai_anchor",
	"below_markup",
	"refunded_with_cost",
	"unpriced_events",
	"ledger_drift",
] as const;

export type AdminCostCheckFlag = (typeof adminCostCheckFlags)[number];

/** Query of the cost check routes: the number of UTC days back from today, today included. */
export const adminCostCheckQuerySchema = z.object({
	// The check reads every event of the scope in the range, so 90 days caps one scan. The default shows two weeks.
	days: z.coerce.number().int().min(1).max(90).default(14),
});

export type AdminCostCheckQuery = z.infer<typeof adminCostCheckQuerySchema>;

/** One cost check row: the events of one operation on one UTC day (the day of the event). */
export const adminCostCheckRowSchema = z.object({
	day: isoDateSchema,
	// The `ai_usage_operation` DB enum value.
	operation: z.string(),
	costRule: z.enum(adminCostRules),
	// Events that are not reserved.
	events: z.number().int(),
	// Provider cost of the events that are not reserved, in USD micros.
	costUsdMicros: z.number().int(),
	// Sum of final_credits of the settled, reconciled, and reconcile_failed events, in centi-credits.
	chargedCenti: z.number().int(),
	// Net centi-credits of the credit ledger rows of the events. Null in the project scope.
	ledgerCenti: z.number().int().nullable(),
	// The promo bucket part of ledgerCenti. Null in the project scope.
	promoCenti: z.number().int().nullable(),
	// Provider cost of the refunded events, in USD micros.
	refundedCostUsdMicros: z.number().int(),
	// Charged events with no cost or with an estimate cost.
	unpricedEvents: z.number().int(),
	// Events that still hold a reserve.
	openHolds: z.number().int(),
	// Sums of usd_micros and gateway_usd_micros of the proxy rows of the agent_session events. Null for other operations.
	proxyCatalogUsdMicros: z.number().int().nullable(),
	proxyGatewayUsdMicros: z.number().int().nullable(),
	// Proxy rows that the price table priced (no gateway cost).
	proxyTablePricedRequests: z.number().int(),
	// chargedCenti at the list price of a credit, in USD micros.
	revenueUsdMicros: z.number().int(),
	// listPriceMarginPct(costUsdMicros, chargedCenti).
	marginPct: z.number().nullable(),
	flags: z.array(z.enum(adminCostCheckFlags)),
});

export type AdminCostCheckRow = z.infer<typeof adminCostCheckRowSchema>;

/** Answer of the userCostCheck, organizationCostCheck, and projectCostCheck routes. */
export const adminCostCheckResponseSchema = z.object({
	// Start of the first UTC day, included.
	from: isoDateTimeSchema,
	// 00:00 UTC of the day after today, excluded.
	to: isoDateTimeSchema,
	// The AI anchor of the ai_anchor rule: USD micros of provider cost per credit.
	aiUsdMicrosPerCredit: z.number().int(),
	rows: z.array(adminCostCheckRowSchema),
	totals: z.object({
		costUsdMicros: z.number().int(),
		chargedCenti: z.number().int(),
		revenueUsdMicros: z.number().int(),
		marginPct: z.number().nullable(),
		// Rows with one flag or more.
		flaggedRows: z.number().int(),
	}),
});

export type AdminCostCheckResponse = z.infer<
	typeof adminCostCheckResponseSchema
>;
