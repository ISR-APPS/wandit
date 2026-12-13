/**
 * Credit and metering tables: the append-only `credit_ledger`, plan holds,
 * AI usage events, provider call evidence, and model prices.
 * CreditsService and MeteringService write them through their repositories.
 * A balance is the sum of ledger deltas in centi-credits (100 = 1 credit).
 */
import { relations, sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { organization } from "./organizations";

// Payment-provider-agnostic by design: Stripe, CIB, admin grants — every
// writer just inserts rows. Refunds are compensating `grant` rows meta-linked
// to the consume they reverse; money reversals (Stripe refund/dispute, CIB
// reversal) claw purchased credits back with `revoke` rows meta-linked to the
// topup they reverse.
export const creditKind = pgEnum("credit_kind", [
	"grant",
	"consume",
	"topup",
	"expire",
	"revoke",
]);

export const creditBucket = pgEnum("credit_bucket", ["plan", "promo", "topup"]);

export const aiUsageOperation = pgEnum("ai_usage_operation", [
	"chat",
	"page_build",
	"image",
	"video",
	"marketing",
	"connector",
	"lead_scrape",
	"transcription",
	// One V2 builder turn, billed from the llm_proxy_requests rows.
	"agent_session",
	// Sandbox minutes at a zero rate; not billed to the customer before WANDIT-196.
	"sandbox",
	// One V2 mobile app build on EAS, at a fixed price (WANDIT-194).
	"mobile_build",
	// Appetize device minutes (WANDIT-196): zero credits inside the plan allowance.
	"mobile_preview",
	// One AI call of a V2 app through the app AI gateway, billed by tokens.
	"app_ai_gateway",
	// One desktop build of a V2 desktop app, Windows or macOS, at a fixed price.
	"desktop_build",
	// One AI theme design of the builder Thème sheet, billed from the model tokens.
	"theme_design",
	// One Exa web search of a V2 builder turn, at a fixed price, under the turn hold.
	"web_search",
	// One Firecrawl page read of a V2 builder turn, at a fixed price, under the turn hold.
	"web_fetch",
	// One Firecrawl page capture for a site clone in a V2 builder turn, at a fixed price, under the turn hold.
	"site_capture",
	// One UTC day of a running V2 backend (Supabase): provider cost plus 20 percent.
	"backend_hosting",
	// One UTC day of hosting of a live V2 app: Worker requests, CPU, script fee, R2, hostnames. Written by the app-hosting task.
	"app_hosting",
	"topup_adjust",
]);

export const aiUsageStatus = pgEnum("ai_usage_status", [
	"reserved",
	"settled",
	"reconciled",
	"refunded",
	"reconcile_failed",
]);

// Append-only: rows are never updated or deleted. Balance = sum(delta).
export const creditLedger = pgTable(
	"credit_ledger",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// Owner semantics (teams-workspaces.md §3.2):
		//   personal row — userId set, organizationId NULL (every pre-org row).
		//   org row      — organizationId set; userId = acting member on
		//                  consumption rows (provenance), NULL on grants/refills/
		//                  topups/revokes that originate from invoices.
		userId: text("user_id")
			// restrict, not cascade: financial history must survive account rows —
			// user deletion is soft/anonymize at the app layer, never a DB cascade.
			.references(() => user.id, { onDelete: "restrict" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		bucket: creditBucket("bucket").notNull().default("plan"),
		// Signed: grant/topup positive, consume/expire/revoke negative.
		// UNIT: centi-credits (1 cc = 0.01 credit; 100 cc = 1 credit) — 1 cc is
		// the minimum billable amount. Migration 0038 rescaled every pre-v4
		// whole-credit row ×100.
		delta: integer("delta").notNull(),
		kind: creditKind("kind").notNull(),
		// Dedupe for retryable writers (worker jobs, payment webhooks):
		// e.g. `consume:{jobId}`, `stripe:{eventId}`. Unique when present.
		idempotencyKey: text("idempotency_key"),
		// reason, jobId, refundOf, provider reference…
		meta: jsonb("meta"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("credit_ledger_createdAt_idx").on(table.createdAt),
		// Serves both the balance sum and the ledger-history endpoint.
		index("credit_ledger_userId_createdAt_idx").on(
			table.userId,
			table.createdAt,
		),
		index("credit_ledger_userId_bucket_idx").on(table.userId, table.bucket),
		index("credit_ledger_paymentIntentId_idx").on(
			sql`(${table.meta} ->> 'paymentIntentId')`,
		),
		index("credit_ledger_chargeId_idx").on(sql`(${table.meta} ->> 'chargeId')`),
		// Serves the admin credit grant log. Manual grants are a few rows among
		// many consume rows. The partial index stops a full table scan for the log.
		index("credit_ledger_adminGrant_createdAt_idx")
			.on(table.createdAt)
			.where(sql`(${table.meta} ->> 'reason') = 'admin_grant'`),
		uniqueIndex("credit_ledger_idempotencyKey_uq")
			.on(table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
		// Org pool balance + history.
		index("credit_ledger_orgId_createdAt_idx")
			.on(table.organizationId, table.createdAt)
			.where(sql`${table.organizationId} IS NOT NULL`),
		index("credit_ledger_orgId_bucket_idx")
			.on(table.organizationId, table.bucket)
			.where(sql`${table.organizationId} IS NOT NULL`),
		check(
			"credit_ledger_delta_sign_chk",
			sql`(${table.kind} IN ('grant', 'topup') AND ${table.delta} > 0) OR (${table.kind} IN ('consume', 'expire', 'revoke') AND ${table.delta} < 0)`,
		),
		check(
			"credit_ledger_owner_present_ck",
			sql`${table.userId} IS NOT NULL OR ${table.organizationId} IS NOT NULL`,
		),
	],
);

export const creditLedgerRelations = relations(creditLedger, ({ one }) => ({
	user: one(user, {
		fields: [creditLedger.userId],
		references: [user.id],
	}),
}));

/**
 * A refill can happen while several metering reservations still hold plan
 * credits. The pool is the shared carry allowance retained for those holds at
 * one rollover boundary. Keeping the allowance shared avoids assigning the
 * carry cap to an arbitrary operation before any operation's final cost is
 * known.
 */
export const creditPlanHoldPools = pgTable(
	"credit_plan_hold_pools",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// Pool owner: personal → userId set / org NULL; org → organizationId set /
		// userId NULL. Same owner semantics as credit_ledger.
		userId: text("user_id").references(() => user.id, { onDelete: "restrict" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		boundaryIdempotencyKey: text("boundary_idempotency_key").notNull(),
		// UNIT: centi-credits (1 cc = 0.01 credit).
		remainingCredits: integer("remaining_credits").notNull(),
		closedAt: timestamp("closed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("credit_plan_hold_pools_boundary_key_uq").on(
			table.boundaryIdempotencyKey,
		),
		index("credit_plan_hold_pools_userId_idx").on(table.userId),
		index("credit_plan_hold_pools_orgId_idx")
			.on(table.organizationId)
			.where(sql`${table.organizationId} IS NOT NULL`),
		check(
			"credit_plan_hold_pools_remaining_nonnegative_ck",
			sql`${table.remainingCredits} >= 0`,
		),
		check(
			"credit_plan_hold_pools_owner_present_ck",
			sql`${table.userId} IS NOT NULL OR ${table.organizationId} IS NOT NULL`,
		),
	],
);

/**
 * Durable refundable plan entitlement for an idempotent metering consume.
 * `active` means the provider operation is still reserved, so its remaining
 * entitlement participates in the next rollover snapshot. Once settlement
 * makes the consumption real, the right remains available for a same-cycle
 * reconciliation correction but no longer counts as unused rollover credit.
 */
export const creditPlanHolds = pgTable(
	"credit_plan_holds",
	{
		consumeIdempotencyKey: text("consume_idempotency_key").primaryKey(),
		consumeLedgerId: uuid("consume_ledger_id")
			.notNull()
			.references(() => creditLedger.id, { onDelete: "restrict" }),
		// Hold owner: same personal/org semantics as credit_ledger.
		userId: text("user_id").references(() => user.id, { onDelete: "restrict" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		poolId: uuid("pool_id").references(() => creditPlanHoldPools.id, {
			onDelete: "restrict",
		}),
		// UNIT: centi-credits, both columns.
		originalCredits: integer("original_credits").notNull(),
		refundableCredits: integer("refundable_credits").notNull(),
		active: boolean("active").default(true).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("credit_plan_holds_consumeLedgerId_uq").on(
			table.consumeLedgerId,
		),
		index("credit_plan_holds_userId_active_idx").on(table.userId, table.active),
		index("credit_plan_holds_orgId_active_idx")
			.on(table.organizationId, table.active)
			.where(sql`${table.organizationId} IS NOT NULL`),
		check(
			"credit_plan_holds_owner_present_ck",
			sql`${table.userId} IS NOT NULL OR ${table.organizationId} IS NOT NULL`,
		),
		check(
			"credit_plan_holds_original_positive_ck",
			sql`${table.originalCredits} > 0`,
		),
		check(
			"credit_plan_holds_refundable_range_ck",
			sql`${table.refundableCredits} >= 0 AND ${table.refundableCredits} <= ${table.originalCredits}`,
		),
	],
);

export const creditPlanHoldPoolsRelations = relations(
	creditPlanHoldPools,
	({ one, many }) => ({
		user: one(user, {
			fields: [creditPlanHoldPools.userId],
			references: [user.id],
		}),
		holds: many(creditPlanHolds),
	}),
);

export const creditPlanHoldsRelations = relations(
	creditPlanHolds,
	({ one }) => ({
		consumeLedger: one(creditLedger, {
			fields: [creditPlanHolds.consumeLedgerId],
			references: [creditLedger.id],
		}),
		pool: one(creditPlanHoldPools, {
			fields: [creditPlanHolds.poolId],
			references: [creditPlanHoldPools.id],
		}),
		user: one(user, {
			fields: [creditPlanHolds.userId],
			references: [user.id],
		}),
	}),
);

export const aiUsageEvents = pgTable(
	"ai_usage_events",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// ALWAYS the acting member — actor attribution is never lost. The payer
		// pool is organizationId ?? userId (teams-workspaces.md §4.1).
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		// Set when the work was done in an org workspace: the org pool pays.
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		// Set only when another user's personal pool pays for this actor's work
		// (a shared personal workspace). NULL: the pool of `organizationId`, or
		// of `userId` when that is NULL too (workspaces-sharing.md 4).
		payerUserId: text("payer_user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		operation: aiUsageOperation("operation").notNull(),
		parentEventId: uuid("parent_event_id").references(
			(): AnyPgColumn => aiUsageEvents.id,
			{ onDelete: "restrict" },
		),
		status: aiUsageStatus("status").notNull().default("reserved"),
		model: text("model"),
		provider: text("provider"),
		// UNIT: centi-credits (metering reserve/settle amounts).
		reservedCredits: integer("reserved_credits").notNull(),
		finalCredits: integer("final_credits"),
		// UNIT: centi-credits. Live spend of a running hold. The builder turn pulse
		// and the page build step write it. Null before the run reports. Read only
		// while the event is in flight.
		liveSpendCredits: integer("live_spend_credits"),
		estimatedCostUsdMicros: integer("estimated_cost_usd_micros"),
		reconciledCostUsdMicros: integer("reconciled_cost_usd_micros"),
		inputTokens: integer("input_tokens"),
		outputTokens: integer("output_tokens"),
		cacheReadTokens: integer("cache_read_tokens"),
		cacheWriteTokens: integer("cache_write_tokens"),
		rawUsage: jsonb("raw_usage"),
		pricingSnapshot: jsonb("pricing_snapshot"),
		chatId: uuid("chat_id"),
		messageId: text("message_id"),
		attemptRef: text("attempt_ref"),
		// V2 project the usage belongs to. No FK: metering writes must never
		// block on a projects row. Null on V1 operations.
		projectId: uuid("project_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		// Cross-replica execution lease (chat streams): while unexpired, the
		// stream owning this token is provably live somewhere, so sweeps and
		// duplicate admissions must not touch the hold.
		executionLeaseToken: uuid("execution_lease_token"),
		executionLeaseExpiresAt: timestamp("execution_lease_expires_at", {
			withTimezone: true,
		}),
		// Reconciliation retry bookkeeping: reconcile_failed rows stay sweepable
		// with exponential backoff until the dead-letter cap NULLs the schedule.
		reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
		nextReconcileAttemptAt: timestamp("next_reconcile_attempt_at", {
			withTimezone: true,
		}),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		settledAt: timestamp("settled_at", { withTimezone: true }),
		reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
	},
	(table) => [
		index("ai_usage_events_createdAt_idx").on(table.createdAt),
		index("ai_usage_events_userId_createdAt_idx").on(
			table.userId,
			table.createdAt,
		),
		index("ai_usage_events_chatId_createdAt_idx")
			.on(table.chatId, table.createdAt)
			.where(sql`${table.chatId} IS NOT NULL`),
		// Per-member spend aggregation inside an org (calendar-month limits).
		index("ai_usage_events_orgId_userId_createdAt_idx")
			.on(table.organizationId, table.userId, table.createdAt)
			.where(sql`${table.organizationId} IS NOT NULL`),
		// The personal pool balance (in-flight holds) and the per-member spend
		// of a shared personal workspace both filter on the payer first.
		index("ai_usage_events_payerUserId_userId_createdAt_idx")
			.on(table.payerUserId, table.userId, table.createdAt)
			.where(sql`${table.payerUserId} IS NOT NULL`),
		index("ai_usage_events_attemptRef_operation_createdAt_idx")
			.on(table.attemptRef, table.operation, table.createdAt)
			.where(sql`${table.attemptRef} IS NOT NULL`),
		// Per-project spend for V2 cost caps and the receipt.
		index("ai_usage_events_projectId_createdAt_idx")
			.on(table.projectId, table.createdAt)
			.where(sql`${table.projectId} IS NOT NULL`),
		// getFunnelSnapshot resolves the acting user of the latest usage event per
		// generation attempt (DISTINCT ON (operation, attempt_ref) ... ORDER BY
		// operation, attempt_ref, created_at DESC). This ordered partial index feeds
		// that DISTINCT ON pre-sorted and index-only; without it the sort of ~170k
		// rows spills to disk and dominates the funnel endpoint.
		index("ai_usage_events_operation_attemptRef_createdAt_userId_idx")
			.on(
				table.operation,
				table.attemptRef,
				table.createdAt.desc(),
				table.userId,
			)
			.where(
				sql`${table.attemptRef} IS NOT NULL AND ${table.operation} IN ('page_build', 'image', 'video', 'marketing', 'lead_scrape')`,
			),
		index("ai_usage_events_reserved_status_idx")
			.on(table.status)
			.where(sql`${table.status} = 'reserved'`),
		// The admin chat and usage views read the child events of a parent.
		// Most rows have no parent, so the index skips them.
		index("ai_usage_events_parentEventId_idx")
			.on(table.parentEventId)
			.where(sql`${table.parentEventId} IS NOT NULL`),
		index("ai_usage_events_reconcile_failed_retry_idx")
			.on(table.nextReconcileAttemptAt)
			.where(
				sql`${table.status} = 'reconcile_failed' AND ${table.nextReconcileAttemptAt} IS NOT NULL`,
			),
		uniqueIndex("ai_usage_events_idempotencyKey_uq").on(table.idempotencyKey),
	],
);

export const aiUsageGenerationRefs = pgTable(
	"ai_usage_generation_refs",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		usageEventId: uuid("usage_event_id")
			.notNull()
			.references(() => aiUsageEvents.id, { onDelete: "restrict" }),
		gatewayGenerationId: text("gateway_generation_id").notNull(),
		// Which provider produced this generation: "vercel" (AI Gateway) or
		// "openrouter". Reconciliation routes its cost lookup on this value.
		providerSource: text("provider_source").notNull().default("vercel"),
		stepUsage: jsonb("step_usage"),
		reconciledCostUsdMicros: integer("reconciled_cost_usd_micros"),
		reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
	},
	(table) => [
		index("ai_usage_generation_refs_usageEventId_idx").on(table.usageEventId),
		uniqueIndex("ai_usage_generation_refs_gatewayGenerationId_uq").on(
			table.gatewayGenerationId,
		),
	],
);

// Which external provider transport produced a piece of cost evidence.
// `vercel`/`openrouter` exist for optional mirroring of gateway generations;
// the evidence writers emit serper/higgsfield/mcp/appetize/supabase/cloudflare rows.
export const aiCostTransport = pgEnum("ai_cost_transport", [
	"vercel",
	"openrouter",
	"serper",
	"higgsfield",
	"mcp",
	// Appetize device minutes of the mobile preview (WANDIT-196).
	"appetize",
	// Hosting of a V2 backend: compute minutes, storage, function calls, auth users.
	"supabase",
	// Hosting usage of a live V2 app, read from the Cloudflare GraphQL Analytics API.
	"cloudflare",
]);

export const aiCostStatus = pgEnum("ai_cost_status", [
	// Exact charge confirmed by the provider.
	"measured",
	// units × configured contract rate.
	"contract_rate",
	// Provider preflight or heuristic.
	"estimated",
	// Provider accepted the work; the charge is not known yet.
	"pending",
]);

/**
 * Durable receipt of one non-gateway provider call (Serper search pages, a
 * Higgsfield/MCP job submit). Separate from ai_usage_generation_refs on
 * purpose: refs are gateway generation ids that reconciliation prices via
 * the gateway; evidence rows carry their own cost and are summed next to
 * the gateway total. Evidence may attach to a refunded event — a failed
 * lead scrape still paid Serper.
 */
export const aiProviderCallEvidence = pgTable(
	"ai_provider_call_evidence",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		usageEventId: uuid("usage_event_id")
			.notNull()
			.references(() => aiUsageEvents.id, { onDelete: "restrict" }),
		transport: aiCostTransport("transport").notNull(),
		// Provider-side id: Higgsfield job id, MCP tool-call ref, Serper attempt.
		providerRequestId: text("provider_request_id"),
		// e.g. "search_page", "video", "image", "operation". Units are integers.
		unitKind: text("unit_kind").notNull(),
		units: integer("units").notNull(),
		chargedUsdMicros: integer("charged_usd_micros"),
		// Snapshot of the rate used, so a later rate change never rewrites history.
		rateUsdMicrosPerUnit: integer("rate_usd_micros_per_unit"),
		costStatus: aiCostStatus("cost_status").notNull(),
		costSource: text("cost_source"),
		// False when the user pays a product price instead of this provider cost
		// (per-lead scrape price; renders on the user's own Higgsfield plan).
		customerBillable: boolean("customer_billable").notNull().default(true),
		rawReceipt: jsonb("raw_receipt"),
		idempotencyKey: text("idempotency_key").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("ai_provider_call_evidence_usageEventId_idx").on(table.usageEventId),
		index("ai_provider_call_evidence_transport_createdAt_idx").on(
			table.transport,
			table.createdAt,
		),
		uniqueIndex("ai_provider_call_evidence_idempotencyKey_uq").on(
			table.idempotencyKey,
		),
		check(
			"ai_provider_call_evidence_units_positive_ck",
			sql`${table.units} > 0`,
		),
		check(
			"ai_provider_call_evidence_cost_present_ck",
			sql`${table.costStatus} = 'pending' OR ${table.chargedUsdMicros} IS NOT NULL`,
		),
	],
);

export const modelPrices = pgTable(
	"model_prices",
	{
		modelId: text("model_id").notNull(),
		provider: text("provider").notNull(),
		modelType: text("model_type").notNull(),
		inputUsdMicrosPerMTok: integer("input_usd_micros_per_mtok"),
		outputUsdMicrosPerMTok: integer("output_usd_micros_per_mtok"),
		cacheReadUsdMicrosPerMTok: integer("cache_read_usd_micros_per_mtok"),
		cacheWriteUsdMicrosPerMTok: integer("cache_write_usd_micros_per_mtok"),
		imageUsdMicros: integer("image_usd_micros"),
		transcriptionUsdMicrosPerSecond: integer(
			"transcription_usd_micros_per_second",
		),
		variantPricing: jsonb("variant_pricing"),
		raw: jsonb("raw").notNull(),
		refreshedAt: timestamp("refreshed_at", { withTimezone: true }).notNull(),
	},
	(table) => [uniqueIndex("model_prices_modelId_uq").on(table.modelId)],
);

export const aiUsageEventsRelations = relations(
	aiUsageEvents,
	({ one, many }) => ({
		user: one(user, {
			fields: [aiUsageEvents.userId],
			references: [user.id],
		}),
		parentEvent: one(aiUsageEvents, {
			fields: [aiUsageEvents.parentEventId],
			references: [aiUsageEvents.id],
			relationName: "aiUsageEventChildren",
		}),
		childEvents: many(aiUsageEvents, {
			relationName: "aiUsageEventChildren",
		}),
		generationRefs: many(aiUsageGenerationRefs),
		providerCallEvidence: many(aiProviderCallEvidence),
	}),
);

export const aiProviderCallEvidenceRelations = relations(
	aiProviderCallEvidence,
	({ one }) => ({
		usageEvent: one(aiUsageEvents, {
			fields: [aiProviderCallEvidence.usageEventId],
			references: [aiUsageEvents.id],
		}),
	}),
);

export const aiUsageGenerationRefsRelations = relations(
	aiUsageGenerationRefs,
	({ one }) => ({
		usageEvent: one(aiUsageEvents, {
			fields: [aiUsageGenerationRefs.usageEventId],
			references: [aiUsageEvents.id],
		}),
	}),
);
