/**
 * Shared contract for the V2 LLM proxy (`/api/v2/llm/*`).
 * The API mints short-lived run tokens for sandboxes, verifies them on each
 * proxied call, and prices usage against the shared tables here.
 * WANDIT-174 imports the price and status types for settlement.
 */
import { z } from "zod";

import { billingPlanIdSchema } from "../v1/billing";
import { uuidSchema } from "../v1/shared/primitives";
import { builderThinkingSchema } from "./turns";

/**
 * Claims inside a signed LLM run token. The token is the only auth on the
 * proxy route; the sandbox never sees the provider key.
 */
export const llmProxyTokenClaimsSchema = z.object({
	// Trigger.dev run id of the builder turn that owns the token.
	runId: z.string().min(1),
	// `builder_turns.id` for the turn; ties usage rows to one turn attempt.
	turnId: uuidSchema,
	userId: z.string().min(1),
	projectId: uuidSchema,
	// Organization id; null when the project lives in a personal workspace.
	workspaceId: z.string().min(1).nullable(),
	// Unread since pricing v8: every priced model is open to every user.
	// Optional so a new API accepts a token with no plan. The minters still
	// write one constant for one release: an old API instance requires it.
	plan: billingPlanIdSchema.optional(),
	// Per-run spend ceiling in USD. Decimal dollars, for example 0.5.
	capUsd: z.number().nonnegative(),
	// Expiry in unix seconds. The API mints exp = now + 65 minutes so a
	// 60-minute turn never loses its token mid-call.
	exp: z.int().positive(),
	// The chat whose agent session sends with this token. The proxy reads the
	// chat binding for it, so a request on an older connection of the chat is
	// billed to the turn that runs now. Absent on a token minted before.
	chatId: uuidSchema.optional(),
	// Model id of the turn, in price-table form, for example
	// `anthropic/claude-opus-5`. Absent on a token minted before the model picker.
	model: z.string().min(1).optional(),
	// Thinking level of the turn. The proxy maps it to `output_config.effort`; see `builderThinkingSchema`.
	// Absent on a token minted before the control: no change to the body.
	thinking: builderThinkingSchema.optional(),
});

/** TypeScript run-token claims type. */
export type LlmProxyTokenClaims = z.infer<typeof llmProxyTokenClaimsSchema>;

/**
 * The turn a chat runs now, as the proxy bills it: the claims of that
 * turn's own token, with its `model`. The builder writes it to Redis at the
 * turn start and deletes it at the turn end. The Vercel egress proxy keeps
 * the token rule of a kept-alive connection, so a continued Claude Code
 * process still sends the token of an older turn of the same chat.
 */
export const llmProxyChatBindingSchema = llmProxyTokenClaimsSchema.omit({
	chatId: true,
	exp: true,
});

/** TypeScript chat-binding type; stored as JSON under `llm:chat:<chatId>`. */
export type LlmProxyChatBinding = z.infer<typeof llmProxyChatBindingSchema>;

/**
 * Anthropic and OpenAI inbound shapes the proxy accepts. `openai` is
 * reserved for the OpenCode follow-up; no route reads it yet.
 */
export const llmProxyInboundFormats = ["anthropic", "openai"] as const;

/** Zod schema for `llmProxyInboundFormats`. */
export const llmProxyInboundFormatSchema = z.enum(llmProxyInboundFormats);

/** TypeScript inbound-format type. */
export type LlmProxyInboundFormat = z.infer<typeof llmProxyInboundFormatSchema>;

/**
 * Every status an `llm_proxy_requests` row can hold. Matches the
 * `llm_proxy_request_status` database enum one to one.
 */
export const llmProxyRequestStatuses = [
	"ok",
	"upstream_error",
	"cap_rejected",
	"model_denied",
	"client_aborted",
	"rate_limited",
] as const;

/** Zod schema for `llmProxyRequestStatuses`. */
export const llmProxyRequestStatusSchema = z.enum(llmProxyRequestStatuses);

/** TypeScript proxy-request status type. */
export type LlmProxyRequestStatus = z.infer<typeof llmProxyRequestStatusSchema>;

/**
 * One row of the model price table, in USD per million tokens. Cache prices
 * use the provider's 1-hour cache-write rate where two rates exist.
 */
export const llmModelPriceSchema = z.object({
	// Provider of the model, for example `anthropic`.
	provider: z.string().min(1),
	// Allow-list model id, for example `anthropic/claude-sonnet-5`.
	modelId: z.string().min(1),
	inputUsdPerMTok: z.number().nonnegative(),
	outputUsdPerMTok: z.number().nonnegative(),
	// Zero when the provider has no prompt-cache read rate.
	cacheReadUsdPerMTok: z.number().nonnegative(),
	// 1-hour cache-write rate; zero when the provider has no cache writes.
	cacheWriteUsdPerMTok: z.number().nonnegative(),
	// The rates of a request whose prompt (input, cache read, and cache write
	// tokens) is above `aboveTokens`. Absent: one rate for every prompt size.
	longContext: z
		.object({
			aboveTokens: z.int().positive(),
			inputUsdPerMTok: z.number().nonnegative(),
			outputUsdPerMTok: z.number().nonnegative(),
			cacheReadUsdPerMTok: z.number().nonnegative(),
			cacheWriteUsdPerMTok: z.number().nonnegative(),
		})
		.optional(),
});

/** TypeScript price-row type. */
export type LlmModelPrice = z.infer<typeof llmModelPriceSchema>;

/**
 * The WANDIT-151 typical message: one builder turn is about 60k fresh
 * input, 180k cache reads, 20k cache writes, and 12k output tokens.
 * The server prices the turn estimate with it. The web model slider shows
 * the cost ratio of each tier with it. Source: Linear WANDIT-151, D2 notes.
 */
export const TYPICAL_TURN_USAGE = {
	cacheReadTokens: 180_000,
	cacheWriteTokens: 20_000,
	inputTokens: 60_000,
	outputTokens: 12_000,
} as const;

/**
 * Opaque tier keys the browser shows in the builder model slider, from
 * lowest to highest effort. Server-only tables map each tier to its model.
 */
export const builderTierIds = ["standard", "high", "max", "nuclear"] as const;

/** Zod schema for `builderTierIds`. */
export const builderTierIdSchema = z.enum(builderTierIds);

/** Opaque tier id; see `builderTierIds`. */
export type BuilderTierId = z.infer<typeof builderTierIdSchema>;

/**
 * Opaque model keys accepted by the V2 project and turn routes, and returned
 * on conversation locks. Every tier has a base key and a `-fast` key.
 */
export const builderModelKeys = [
	"standard",
	"standard-fast",
	"high",
	"high-fast",
	"max",
	"max-fast",
	"nuclear",
	"nuclear-fast",
] as const;

/** Zod schema for `builderModelKeys`. */
export const builderModelKeySchema = z.enum(builderModelKeys);

/** Opaque builder model key; see `builderModelKeys`. */
export type BuilderModelKey = z.infer<typeof builderModelKeySchema>;

/**
 * Placeholder lock key returned for a conversation whose stored model is no
 * longer mapped to an active tier. Keeps the lock visible without exposing raw model ids.
 */
export const LEGACY_BUILDER_MODEL_KEY = "legacy";

/**
 * One active tier row in `GET /api/v2/models`. Carries only UI metadata and
 * relative cost ratios, never raw provider names, model ids, or USD rates.
 */
export const builderTierOptionSchema = z.object({
	id: builderTierIdSchema,
	// True when this tier has an active Fast variant.
	hasFast: z.boolean(),
	// True when the user can pick a thinking level on this tier.
	hasThinking: z.boolean(),
	// True when a pool that is not a paid owner can run this tier.
	isStandard: z.boolean(),
	// Typical turn cost divided by the base tier's typical turn cost.
	costRatio: z.number().positive().optional(),
	// Typical turn cost of the Fast variant divided by the base tier's cost.
	fastCostRatio: z.number().positive().optional(),
});

/** TypeScript tier row of `GET /api/v2/models`. */
export type BuilderTierOption = z.infer<typeof builderTierOptionSchema>;

/**
 * Answer of `GET /api/v2/models`: the opaque tiers the builder dropdown offers.
 * Server-side pricing resolves each tier to a real model and drops tiers that ops
 * turned off in `v2DisabledModels`.
 */
export const builderModelsResponseSchema = z.object({
	// Opaque key of the deploy default tier, or null when none is mapped.
	defaultTier: builderModelKeySchema.nullable(),
	// Active tiers in slider order, from lowest to highest effort.
	tiers: z.array(builderTierOptionSchema),
});

/** TypeScript models-list answer. */
export type BuilderModelsResponse = z.infer<typeof builderModelsResponseSchema>;
