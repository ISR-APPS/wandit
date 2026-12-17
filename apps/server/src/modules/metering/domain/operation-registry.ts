/**
 * The product-owned price registry of the metering module.
 * MeteringService and the API reserve path read it for credit amounts,
 * settlement ceilings, and legal parent/child nesting of usage operations.
 * Pure constants and helpers. It calls only `vendorCostToCentiCredits` of
 * `@wandit/contracts`, to derive the host tool holds.
 */
import {
	DESKTOP_BUILD_CREDITS,
	DEVICE_MINUTE_CENTI_CREDITS,
	MOBILE_BUILD_ANDROID_CREDITS,
	vendorCostToCentiCredits,
} from "@wandit/contracts";
import type { aiUsageOperation } from "@wandit/db/schema/credits";

export type AiUsageOperation = (typeof aiUsageOperation.enumValues)[number];
export type PricingMode = "fixed" | "measured" | "per_minute" | "token";

// All credit amounts in this registry are integer centi-credits (cc):
// 1 credit = 100 cc. The API/UI divide by 100 at their own boundary.
//
// Measured reserve floors are credit amounts. The seed catalog at $0.04/credit
// set their size. At the $0.035 anchor they cover 12.5% less USD:
// - video 550 cc: retained for historical reservations; connector children
//   override this with the connector reserve floor and settle at provider cost 0.
// - transcription 25 cc: openai/whisper-1 $0.0001/s x 60 s -> 18 cc at $0.035.
// - connector 1 cc: the MCP render runs on the user's own Higgsfield
//   subscription, so our LLM tokens around it bill into the parent chat or turn.
//   The follow run also uses Trigger.dev machine time, which the platform pays.
// The size/duration/mode-aware estimate raises the reserve above the floor.
// Image floor sized for meta/muse-image-1.0 ($0.01/img -> ~29 cc at $0.035)
// with 3x headroom for pricier fallback models; settlement's allowOverdraft
// collects any remainder, so the floor no longer needs to cover the worst
// model.
export const IMAGE_RESERVE_FLOOR_CREDITS = 100;
export const VIDEO_RESERVE_FLOOR_CREDITS = 550;
// A typical build settles near 2-3 credits. The old 10-credit hold was more
// than half of a fresh 18-credit signup wallet and dipped small balances deep
// negative for the whole build; 3 credits keeps real collateral while
// settlement overdraft (metering applyCreditAdjustment) collects any genuine
// excess.
export const PAGE_BUILD_RESERVE_FLOOR_CREDITS = 300;
export const MARKETING_RESERVE_FLOOR_CREDITS = 150;
export const CONNECTOR_RESERVE_FLOOR_CREDITS = 1;
export const TRANSCRIPTION_RESERVE_FLOOR_CREDITS = 25;
export const TRANSCRIPTION_MAX_DURATION_SECONDS = 5 * 60;
// About $0.175 at $0.035/credit: the smallest hold that still blocks a
// zero-balance payer, because the reserve admits any positive balance.
export const AGENT_SESSION_RESERVE_FLOOR_CREDITS = 500;
// $87.50 of provider cost, the same ceiling as `page_build`. The contract
// refuses a per-turn cap above it.
export const AGENT_SESSION_RESERVE_CEILING_CREDITS = 250_000;
// Lead scrape is a value-priced product: 0.05 credits per delivered lead,
// never less than 1 credit per scrape (ruling: not measured from Serper).
export const LEAD_SCRAPE_CREDITS_PER_LEAD = 5;
export const LEAD_SCRAPE_MINIMUM_CREDITS = 100;
/**
 * One Android APK build on EAS (WANDIT-194), a fixed price. The contract
 * price is in whole credits; the registry keeps centi-credits.
 */
export const MOBILE_BUILD_CREDITS = MOBILE_BUILD_ANDROID_CREDITS * 100;
/**
 * One desktop build of a desktop app, Windows or macOS, at a fixed price. The contract
 * price is in whole credits; the registry keeps centi-credits.
 */
export const DESKTOP_BUILD_CREDITS_CENTI = DESKTOP_BUILD_CREDITS * 100;
/**
 * The hold of one AI theme design, in centi-credits. One call reads about 4k
 * input tokens and writes about 800 output tokens. On the default
 * anthropic/claude-sonnet-5 ($2 in, $10 out per MTok) that is $0.016, which
 * is 46 cc at $0.035 per credit, so 50 cc covers it. Settlement overdraft
 * collects a longer answer.
 */
export const THEME_DESIGN_RESERVE_FLOOR_CREDITS = 50;
// The Exa price of one search, in USD micros, for up to 10 results (https://exa.ai/docs/admin/pricing).
// "auto" costs $7 and "deep" costs $12 per 1,000 searches.
const EXA_SEARCH_USD_MICROS = { auto: 7_000, deep: 12_000 } as const;
// The Exa price of one result page with text, in USD micros ($1 per 1,000 pages).
const EXA_RESULT_TEXT_USD_MICROS = 1_000;
// The most results that the `web_search` tool input permits (`numResults` in contracts host-tools.ts).
const EXA_MAX_RESULTS = 10;
/**
 * The documented Exa price of one search, in USD micros: the price of its type plus the text of each page.
 * The `web_search` holds use it, and so does the cost of an Exa answer that reports no cost.
 */
export function exaDocumentedCostUsdMicros(
	type: keyof typeof EXA_SEARCH_USD_MICROS,
	pageCount: number,
): number {
	return EXA_SEARCH_USD_MICROS[type] + EXA_RESULT_TEXT_USD_MICROS * pageCount;
}
/**
 * The cost of one Firecrawl credit, in USD micros. `firecrawl.client.ts`
 * multiplies `creditsUsed` of each answer by it.
 */
// LIMIT: one rate for all credits. A credit above the plan costs $0.0025. A Standard plan credit costs $0.00099. Upgrade: read the rate from the monthly Firecrawl invoice.
export const FIRECRAWL_USD_MICROS_PER_CREDIT = 2_500;
// 1 credit for the scrape plus 1 for each of the 5 PDF pages (FETCH_PDF_MAX_PAGES in firecrawl.client.ts).
const WEB_FETCH_MAX_FIRECRAWL_CREDITS = 6;
// 2 viewports, each with at most 2 requests (the second request drops the optional parts).
const SITE_CAPTURE_MAX_FIRECRAWL_CREDITS = 4;
/**
 * The hold of one `web_search` call, in centi-credits (21 cc), for 10 results.
 * A call settles at the real Exa cost plus 20 percent (founder rule F2), else at the documented price of the request.
 */
export const WEB_SEARCH_CREDITS = vendorCostToCentiCredits(
	exaDocumentedCostUsdMicros("auto", EXA_MAX_RESULTS),
);
/**
 * The hold of one `web_search` call with depth "deep", in centi-credits (27 cc), for 10 results. It settles under
 * the `web_search` operation at the real Exa cost plus 20 percent (F2), else at the documented price of the request.
 */
export const DEEP_WEB_SEARCH_CREDITS = vendorCostToCentiCredits(
	exaDocumentedCostUsdMicros("deep", EXA_MAX_RESULTS),
);
/**
 * The hold of one `web_fetch` call that reaches Firecrawl, in centi-credits (18 cc), and its price
 * when Firecrawl reports no cost. A call settles at the real Firecrawl cost plus 20 percent (F2).
 */
export const WEB_FETCH_CREDITS = vendorCostToCentiCredits(
	WEB_FETCH_MAX_FIRECRAWL_CREDITS * FIRECRAWL_USD_MICROS_PER_CREDIT,
);
/**
 * The hold of one `capture_site` call, in centi-credits (12 cc), and its price when a scrape reports
 * no cost. A call settles at the real Firecrawl cost of its scrapes plus 20 percent (F2).
 */
export const SITE_CAPTURE_CREDITS = vendorCostToCentiCredits(
	SITE_CAPTURE_MAX_FIRECRAWL_CREDITS * FIRECRAWL_USD_MICROS_PER_CREDIT,
);

type ParentChildRules = {
	allowedParentOperations: readonly AiUsageOperation[];
	allowedChildOperations: readonly AiUsageOperation[];
	rootAllowed: boolean;
};

export type TokenOperationPricing = ParentChildRules & {
	mode: "token";
	reserveFloorCredits: number;
};

export type FixedOperationPricing = ParentChildRules & {
	creditsPerUnit: number;
	/** Smallest charge per settled event (optional; defaults to 0). */
	minimumCredits?: number;
	mode: "fixed";
	reserveFloorCredits: number;
	unit: "adjustment" | "image" | "lead" | "minute" | "operation";
};

/**
 * Legacy mode kept only so reservation snapshots written before measured
 * billing still settle under their reservation-time terms.
 */
export type PerMinuteOperationPricing = ParentChildRules & {
	creditsPerMinute: number;
	maxDurationSeconds: number;
	minimumCredits: number;
	mode: "per_minute";
	reserveFloorCredits: number;
};

/**
 * Billed from real provider cost / USD-per-credit. The floor sizes the
 * reserve when no local price estimate exists; settlement charges the local
 * estimate and gateway reconciliation corrects it to the exact cost.
 */
export type MeasuredOperationPricing = ParentChildRules & {
	/** Absent means the customer pays; `false` means the event only records cost. */
	customerBillable?: false;
	maxDurationSeconds?: number;
	mode: "measured";
	reserveFloorCredits: number;
	unit: "image" | "minute" | "operation" | "video";
};

export type OperationPricing =
	| FixedOperationPricing
	| MeasuredOperationPricing
	| PerMinuteOperationPricing
	| TokenOperationPricing;

const NO_PARENTS = [] as const;
const NO_CHILDREN = [] as const;

/**
 * The one product-owned price registry. Provider model prices report cost;
 * this registry reports customer credits and legal nesting. `topup_adjust` is
 * an internal zero-price reconciliation event, not an AI invocation.
 */
export const OPERATION_REGISTRY = {
	agent_session: {
		allowedChildOperations: [
			"image",
			"connector",
			"sandbox",
			"web_search",
			"web_fetch",
			"site_capture",
		],
		allowedParentOperations: NO_PARENTS,
		mode: "token",
		reserveFloorCredits: AGENT_SESSION_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
	},
	// One AI call of a V2 app. The app's own backend calls the gateway, never a
	// chat or a turn, so it has no parent.
	app_ai_gateway: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		mode: "token",
		reserveFloorCredits: 1,
		rootAllowed: true,
	},
	// One UTC day of Cloudflare hosting of a live V2 app (Worker requests, CPU,
	// script fee, R2 bytes, hostnames) at vendor cost + 20 percent. The app-hosting
	// task debits it after use with recordPostpaidUsage: no reserve, no parent.
	app_hosting: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		mode: "measured",
		reserveFloorCredits: 0,
		rootAllowed: true,
		unit: "operation",
	},
	// Supabase minutes of a V2 backend, plus storage, function calls, and auth
	// users, at vendor cost + 20 percent. The daily backend sweep debits it
	// after use with recordPostpaidUsage: no reserve, no parent.
	backend_hosting: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		mode: "measured",
		reserveFloorCredits: 0,
		rootAllowed: true,
		unit: "minute",
	},
	chat: {
		allowedChildOperations: [
			"page_build",
			"image",
			"marketing",
			"connector",
			"lead_scrape",
		],
		allowedParentOperations: NO_PARENTS,
		mode: "token",
		reserveFloorCredits: 10,
		rootAllowed: true,
	},
	connector: {
		allowedChildOperations: ["image", "video"],
		allowedParentOperations: ["agent_session", "chat"],
		mode: "measured",
		reserveFloorCredits: CONNECTOR_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
		unit: "operation",
	},
	// The user starts a desktop build from the Release popover, never from a
	// chat or a turn, so it has no parent.
	desktop_build: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		creditsPerUnit: DESKTOP_BUILD_CREDITS_CENTI,
		mode: "fixed",
		reserveFloorCredits: DESKTOP_BUILD_CREDITS_CENTI,
		rootAllowed: true,
		unit: "operation",
	},
	image: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: [
			"agent_session",
			"chat",
			"connector",
			"page_build",
		],
		mode: "measured",
		reserveFloorCredits: IMAGE_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
		unit: "image",
	},
	lead_scrape: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["chat"],
		creditsPerUnit: LEAD_SCRAPE_CREDITS_PER_LEAD,
		minimumCredits: LEAD_SCRAPE_MINIMUM_CREDITS,
		mode: "fixed",
		reserveFloorCredits: LEAD_SCRAPE_MINIMUM_CREDITS,
		rootAllowed: true,
		unit: "lead",
	},
	marketing: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["chat"],
		mode: "token",
		reserveFloorCredits: MARKETING_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
	},
	// The user starts a build from the publish popover, never from a chat
	// or a turn, so it has no parent.
	mobile_build: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		creditsPerUnit: MOBILE_BUILD_CREDITS,
		mode: "fixed",
		reserveFloorCredits: MOBILE_BUILD_CREDITS,
		rootAllowed: true,
		unit: "operation",
	},
	// Appetize device minutes (WANDIT-196): each minute costs the Appetize rate plus 20 percent (F2).
	// The start route holds the full session; the device-minutes task settles the measured minutes.
	mobile_preview: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		creditsPerUnit: DEVICE_MINUTE_CENTI_CREDITS,
		mode: "fixed",
		reserveFloorCredits: DEVICE_MINUTE_CENTI_CREDITS,
		rootAllowed: true,
		unit: "minute",
	},
	page_build: {
		allowedChildOperations: ["image"],
		allowedParentOperations: ["chat"],
		mode: "token",
		reserveFloorCredits: PAGE_BUILD_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
	},
	sandbox: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["agent_session"],
		customerBillable: false,
		mode: "measured",
		reserveFloorCredits: 0,
		rootAllowed: false,
		unit: "minute",
	},
	// Only the `capture_site` host tool of a builder turn reserves it, always under the turn hold.
	site_capture: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["agent_session"],
		creditsPerUnit: SITE_CAPTURE_CREDITS,
		mode: "fixed",
		reserveFloorCredits: SITE_CAPTURE_CREDITS,
		rootAllowed: false,
		unit: "operation",
	},
	// The user asks for a theme in the Thème sheet, never inside a turn, so it has no parent.
	theme_design: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		mode: "token",
		reserveFloorCredits: THEME_DESIGN_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
	},
	topup_adjust: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		creditsPerUnit: 0,
		mode: "fixed",
		reserveFloorCredits: 0,
		rootAllowed: true,
		unit: "adjustment",
	},
	transcription: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: NO_PARENTS,
		maxDurationSeconds: TRANSCRIPTION_MAX_DURATION_SECONDS,
		mode: "measured",
		reserveFloorCredits: TRANSCRIPTION_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
		unit: "operation",
	},
	video: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["connector"],
		mode: "measured",
		reserveFloorCredits: VIDEO_RESERVE_FLOOR_CREDITS,
		rootAllowed: true,
		unit: "video",
	},
	// Only the `web_fetch` host tool of a builder turn reserves it, always under the turn hold.
	web_fetch: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["agent_session"],
		creditsPerUnit: WEB_FETCH_CREDITS,
		mode: "fixed",
		reserveFloorCredits: WEB_FETCH_CREDITS,
		rootAllowed: false,
		unit: "operation",
	},
	// Only the `web_search` host tool of a builder turn reserves it, always under the turn hold.
	web_search: {
		allowedChildOperations: NO_CHILDREN,
		allowedParentOperations: ["agent_session"],
		creditsPerUnit: WEB_SEARCH_CREDITS,
		mode: "fixed",
		reserveFloorCredits: WEB_SEARCH_CREDITS,
		rootAllowed: false,
		unit: "operation",
	},
} as const satisfies Record<AiUsageOperation, OperationPricing>;

export function operationPricing(
	operation: AiUsageOperation,
): OperationPricing {
	return OPERATION_REGISTRY[operation];
}

// Per-event settlement sanity ceiling (guards pricing-unit bugs, not honest
// runs): 200 credits ≈ $7.00 provider cost at the $0.035/credit anchor.
export const EVENT_CEILING_FLOOR_CC = 20_000;
export const EVENT_CEILING_MULTIPLIER = 25;

// Operations whose single legitimate run can cost far more than the default
// floor. Token operations reserve a single-call input quote, not a run
// estimate: a 64-step page build with helper calls billed into the parent can
// legitimately exceed $10 of provider cost (page_build: 250_000 cc = $87.50;
// chat: 50_000 cc = $17.50). Connector media generations keep their own floors.
const EVENT_CEILING_FLOOR_OVERRIDES_CC: Partial<
	Record<AiUsageOperation, number>
> = {
	// A long honest turn settles from many proxy rows and must never hit the
	// default 200-credit floor.
	agent_session: 250_000,
	// One hosting event is one day, 1,000 credits at most. A Supabase day of
	// compute is 864 cc. The rest is headroom for the other usage lines.
	app_hosting: 100_000,
	backend_hosting: 100_000,
	chat: 50_000,
	connector: 100_000,
	page_build: 250_000,
	video: 100_000,
};

/**
 * Largest finalCredits a settlement/reconciliation may debit for one event.
 * A breach never discards a finished deliverable: the debit is capped at the
 * ceiling and the event carries a `sanityCeiling` snapshot marker for admin
 * review (see MeteringService.applyCreditAdjustment).
 */
export function maxFinalCreditsCeiling(
	operation: AiUsageOperation,
	reservedCredits: number,
): number {
	const floor =
		EVENT_CEILING_FLOOR_OVERRIDES_CC[operation] ?? EVENT_CEILING_FLOOR_CC;

	return Math.max(floor, reservedCredits * EVENT_CEILING_MULTIPLIER);
}

/**
 * The reserve of these long runs needs a raw pool balance above 0, not above the stacking floor.
 * They reserve at task start and can settle far above their hold. MeteringService.reserveWithReplay reads it.
 * agent_session is not here: a queued turn holds with zero spend, and its limit is the spendable balance.
 */
export const UNSTACKED_RESERVE_OPERATIONS: readonly AiUsageOperation[] = [
	"page_build",
	"marketing",
];
// LIMIT: a marketing asset is one model call, so it can cross the pool by that call. Upgrade: maxOutputTokens from the budget.
// LIMIT: a V1 chat run can cross the pool by 12 steps of 16,000 output tokens on AI_CHAT_MODEL. Upgrade: report live spend per step like the page build.

/** Product price of a lead scrape: per delivered lead, never below 1 credit. */
export function leadScrapeCredits(leads: number): number {
	const pricing = OPERATION_REGISTRY.lead_scrape;

	if (!Number.isSafeInteger(leads) || leads < 0) {
		throw new Error("Lead count must be a non-negative integer");
	}

	return Math.max(pricing.minimumCredits, leads * pricing.creditsPerUnit);
}

export function assertTranscriptionDurationAllowed(
	durationSeconds: number,
): void {
	const pricing = OPERATION_REGISTRY.transcription;

	if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
		throw new Error("Transcription duration must be a non-negative number");
	}

	if (durationSeconds > pricing.maxDurationSeconds) {
		throw new Error(
			`Transcription duration exceeds ${pricing.maxDurationSeconds} seconds`,
		);
	}
}

export function canNestOperation(
	parent: AiUsageOperation,
	child: AiUsageOperation,
): boolean {
	const parentAllows = OPERATION_REGISTRY[parent].allowedChildOperations.some(
		(operation) => operation === child,
	);
	const childAllows = OPERATION_REGISTRY[child].allowedParentOperations.some(
		(operation) => operation === parent,
	);

	return parentAllows && childAllows;
}

export function assertOperationParentAllowed(
	operation: AiUsageOperation,
	parentOperation?: AiUsageOperation | null,
): void {
	if (parentOperation == null) {
		if (!OPERATION_REGISTRY[operation].rootAllowed) {
			throw new Error(`${operation} must have a parent usage event`);
		}
		return;
	}

	if (!canNestOperation(parentOperation, operation)) {
		throw new Error(`${operation} cannot be nested under ${parentOperation}`);
	}
}

export type AiInvocationCoverage = {
	billing: // Helper LLM calls bill inside the parent operation (helper_billable).
		| { billedInto: AiUsageOperation; kind: "helper" }
		| { kind: "metered"; operation: AiUsageOperation };
	id: string;
	marker: string;
	source: string;
};

/**
 * Grep-verifiable logical workflow inventory from billing v2 §5.6. The spec
 * checks every entry's marker still exists and every operation is registered.
 */
export const AI_INVOCATION_COVERAGE = [
	{
		billing: { kind: "metered", operation: "chat" },
		id: "ai-stream-chat",
		marker: "new ToolLoopAgent({",
		source: "apps/server/src/modules/ai-chat/agent/chat-agent.ts",
	},
	{
		billing: { kind: "metered", operation: "page_build" },
		id: "site-builder-steps",
		marker: "const agent = new ToolLoopAgent({",
		source:
			"apps/server/src/modules/ai-chat/agent/site-builder/site-builder-agent.ts",
	},
	{
		billing: { kind: "metered", operation: "image" },
		id: "site-builder-image-child",
		marker: "export async function generateBuildImage",
		source:
			"apps/server/src/modules/ai-chat/agent/site-builder/generate-image.ts",
	},
	{
		billing: { kind: "metered", operation: "image" },
		id: "standalone-image",
		marker: "export async function generateStandaloneImage",
		source:
			"apps/server/src/modules/image-generations/application/services/image-generator.ts",
	},
	{
		billing: { kind: "metered", operation: "image" },
		id: "builder-host-tool-image",
		marker: "const result = await generateImage({",
		source:
			"apps/server/src/modules/app-builder/application/host-tools/generate-image.host-tool.ts",
	},
	{
		billing: { kind: "metered", operation: "web_search" },
		id: "builder-host-tool-web-search",
		marker: "outcome = await deps.searchWeb(",
		source:
			"apps/server/src/modules/app-builder/application/host-tools/web-search.host-tool.ts",
	},
	{
		billing: { kind: "metered", operation: "web_fetch" },
		id: "builder-host-tool-web-fetch",
		marker: "outcome = await deps.fetchWebPage(",
		source:
			"apps/server/src/modules/app-builder/application/host-tools/web-fetch.host-tool.ts",
	},
	{
		billing: { kind: "metered", operation: "site_capture" },
		id: "builder-host-tool-site-capture",
		marker: "await deps.captureSitePage(",
		source:
			"apps/server/src/modules/app-builder/application/host-tools/capture-site.host-tool.ts",
	},
	{
		billing: { kind: "metered", operation: "marketing" },
		id: "marketing",
		marker: "generateMarketingAssetHtml",
		source:
			"apps/server/src/modules/marketing-assets/application/services/marketing-html.ts",
	},
	{
		billing: { kind: "metered", operation: "connector" },
		id: "connector-inline",
		marker: "client.callTool({",
		source:
			"apps/server/src/modules/mcp-connectors/application/services/mcp-chat-tools.service.ts",
	},
	{
		billing: { kind: "metered", operation: "connector" },
		id: "connector-background",
		marker: "const result = await client.callTool({",
		source: "apps/server/src/trigger/run-connector-generation.task.ts",
	},
	{
		billing: { kind: "metered", operation: "lead_scrape" },
		id: "lead-scrape",
		marker: "export const scrapeLeadsTask = task({",
		source: "apps/server/src/trigger/scrape-leads.task.ts",
	},
	{
		billing: { kind: "metered", operation: "transcription" },
		id: "transcription",
		marker: "model.doGenerate({",
		source:
			"apps/server/src/modules/generation/application/services/transcription.service.ts",
	},
	{
		billing: { kind: "metered", operation: "app_ai_gateway" },
		id: "app-ai-media-image",
		marker: "const result = await generateImage({",
		source:
			"apps/server/src/modules/app-builder/application/services/app-ai-media.service.ts",
	},
	{
		// A Google image model of the app AI gateway is a language model.
		billing: { kind: "metered", operation: "app_ai_gateway" },
		id: "app-ai-media-google-image",
		marker: "const result = await generateText({",
		source:
			"apps/server/src/modules/app-builder/application/services/app-ai-media.service.ts",
	},
	{
		billing: { kind: "metered", operation: "app_ai_gateway" },
		id: "app-ai-media-speech",
		marker: "gateway.speechModel(request.model).doGenerate({",
		source:
			"apps/server/src/modules/app-builder/application/services/app-ai-media.service.ts",
	},
	{
		billing: { kind: "metered", operation: "app_ai_gateway" },
		id: "app-ai-media-transcription",
		marker: ".transcriptionModel(request.model)",
		source:
			"apps/server/src/modules/app-builder/application/services/app-ai-media.service.ts",
	},
	{
		billing: { kind: "metered", operation: "app_ai_gateway" },
		id: "app-ai-video",
		marker: "const started = await experimental_startVideo({",
		source:
			"apps/server/src/modules/app-builder/application/services/app-ai-video.service.ts",
	},
	{
		billing: { kind: "metered", operation: "chat" },
		id: "legacy-worker-chat",
		marker: "const result = streamText({",
		source: "apps/worker/src/processors/ai-generation.processor.ts",
	},
	{
		billing: { kind: "metered", operation: "theme_design" },
		id: "theme-design",
		marker: "const result = await generateObject({",
		source:
			"apps/server/src/modules/app-builder/application/services/app-theme-design.service.ts",
	},
	{
		billing: { billedInto: "chat", kind: "helper" },
		id: "project-title-helper",
		marker: "const result = await generateText({",
		source:
			"apps/server/src/modules/projects/application/services/project-title.service.ts",
	},
	{
		billing: { billedInto: "chat", kind: "helper" },
		id: "higgsfield-prompt-refine-helper",
		marker: "const result = await generateText({",
		source:
			"apps/server/src/modules/mcp-connectors/application/services/higgsfield-prompt-refiner.service.ts",
	},
	{
		billing: { billedInto: "chat", kind: "helper" },
		id: "video-director-helper",
		marker: "const result = await generateText({",
		source:
			"apps/server/src/modules/media-generations/application/services/video-director.ts",
	},
	{
		// The LLM proxy describes images for a text-only model and writes a priced proxy row on the turn.
		billing: { billedInto: "agent_session", kind: "helper" },
		id: "llm-proxy-image-describer-helper",
		marker: "const result = await generateText({",
		source:
			"apps/server/src/modules/app-builder/application/services/llm-proxy-image-describer.service.ts",
	},
	{
		billing: { billedInto: "chat", kind: "helper" },
		id: "chat-tool-call-repair-helper",
		marker: "const result = await generateObject({",
		source: "apps/server/src/modules/ai-chat/agent/chat-agent.ts",
	},
] as const satisfies readonly AiInvocationCoverage[];
