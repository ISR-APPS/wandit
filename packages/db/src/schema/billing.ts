/**
 * Defines billing tables and constraints for server repositories.
 * Uses Drizzle schema builders and shared owner tables.
 */
import { relations, sql } from "drizzle-orm";
import {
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

export const billingPlan = pgEnum("billing_plan", [
	"pro",
	"business",
	"starter",
]);

export const billingInterval = pgEnum("billing_interval", ["month", "year"]);

export const billingWebhookStatus = pgEnum("billing_webhook_status", [
	"received",
	"processing",
	"processed",
	"failed",
	"skipped",
]);

export const subscriptionRefillSlotStatus = pgEnum(
	"subscription_refill_slot_status",
	["pending", "granted", "canceled"],
);

export const billingChangeIntentStatus = pgEnum(
	"billing_change_intent_status",
	["open", "processing", "consumed", "expired"],
);

export const billingCheckoutPurpose = pgEnum("billing_checkout_purpose", [
	"subscription",
	"topup",
]);

export const billingCheckoutAttemptStatus = pgEnum(
	"billing_checkout_attempt_status",
	["created", "session_attached", "completed", "expired"],
);

export const subscriptionStateEventKind = pgEnum(
	"subscription_state_event_kind",
	[
		"created",
		"plan_changed",
		"status_changed",
		"cancel_scheduled",
		"cancel_unscheduled",
		"ended",
	],
);

export const billingPaymentAdjustmentKind = pgEnum(
	"billing_payment_adjustment_kind",
	["refund", "failed_payment"],
);

export const signupGrantOutboxStatus = pgEnum("signup_grant_outbox_status", [
	"pending",
	"done",
	"skipped",
]);

export const betaAccessAction = pgEnum("beta_access_action", [
	"granted",
	"revoked",
]);

// Offline ("cash on delivery" / wire) billing: a user files a request from the
// plan picker, an admin calls them, records the payment, and grants a
// provider = "manual" subscription by hand. No Stripe object exists for these.
// The call-outcome statuses (no_answer, call_back, wrong_number,
// awaiting_payment) are OPEN: the request stays in the admin queue.
export const manualSubscriptionRequestStatus = pgEnum(
	"manual_subscription_request_status",
	[
		"pending",
		"contacted",
		"no_answer",
		"call_back",
		"wrong_number",
		"awaiting_payment",
		"approved",
		"rejected",
		"canceled",
	],
);

// The SlickPay checkout (slickpayPayments) records "slickpay". An admin picks it only to resolve a SlickPay payment by hand.
export const manualPaymentMethod = pgEnum("manual_payment_method", [
	"cash_on_delivery",
	"bank_transfer",
	"ccp",
	"baridimob",
	"slickpay",
	"other",
]);

// Lifecycle of one row in slickpay_payments. This list equals slickpayPaymentStatuses
// in packages/contracts, which packages/db cannot import. The meaning of each value is there.
export const slickpayPaymentStatus = pgEnum("slickpay_payment_status", [
	"created",
	"pending",
	"paid",
	"fulfilled",
	"failed",
	"expired",
]);

// Why a pool has its Starter pass. This list equals starterPassSources in packages/contracts,
// which packages/db cannot import. The meaning of each value is there.
export const starterPassSource = pgEnum("starter_pass_source", [
	"stripe",
	"slickpay",
	"offline",
	"grandfathered",
	"admin",
]);

export const manualSubscriptionPaymentKind = pgEnum(
	"manual_subscription_payment_kind",
	["initial", "renewal"],
);

/** One row (`id = 1`) of admin switches and amounts. `version` is the optimistic lock of the admin PATCH. */
export const productSettings = pgTable(
	"product_settings",
	{
		id: integer("id").primaryKey().default(1),
		earlyAccessRequired: boolean("early_access_required")
			.notNull()
			.default(true),
		signupGrantEnabled: boolean("signup_grant_enabled")
			.notNull()
			.default(false),
		// UNIT: centi-credits (2000 cc = 20 credits).
		signupGrantCredits: integer("signup_grant_credits").notNull().default(2000),
		paidSubscriptionsEnabled: boolean("paid_subscriptions_enabled")
			.notNull()
			.default(false),
		topupsEnabled: boolean("topups_enabled").notNull().default(false),
		// Teams/Workspaces kill switch: gates workspace creation and Business
		// checkout admission. Webhooks always honor paid org money regardless.
		organizationsEnabled: boolean("organizations_enabled")
			.notNull()
			.default(false),
		// Email auth kill switch: gates magic-link/OTP email SENDS (no send ⇒
		// no token ⇒ verify can never succeed; ≤10-min token tail after a
		// flip-off). Google sign-in is never affected.
		emailAuthEnabled: boolean("email_auth_enabled").notNull().default(false),
		// Lifecycle automation kill switch: capture always continues, while the
		// dispatcher terminally drops queued rows when delivery is disabled.
		lifecycleEmailsEnabled: boolean("lifecycle_emails_enabled")
			.notNull()
			.default(false),
		// Offline payments kill switch: gates the "cash / transfer" tab in the plan
		// picker and the manual-request endpoint. Admin grants/renewals of manual
		// subscriptions never depend on it.
		manualPaymentsEnabled: boolean("manual_payments_enabled")
			.notNull()
			.default(false),
		// V2 app builder kill switch. The V2 guard reads it together with the
		// PostHog flag per user.
		v2BuilderEnabled: boolean("v2_builder_enabled").notNull().default(false),
		// Model ids of `LLM_MODEL_PRICES` that ops turn off during a provider incident.
		// The models list hides them, and a turn and the LLM proxy refuse them.
		v2DisabledModels: text("v2_disabled_models")
			.array()
			.notNull()
			.default(sql`'{}'::text[]`),
		// User referral program kill switch. Off: no claim, no summary, and the sweep pays nothing.
		userReferralsEnabled: boolean("user_referrals_enabled")
			.notNull()
			.default(false),
		// UNIT: centi-credits (1000 cc = 10 credits). The bonus of the invited friend.
		userReferralFriendCredits: integer("user_referral_friend_credits")
			.notNull()
			.default(1000),
		// UNIT: centi-credits. The reward of the referrer when the friend builds.
		userReferralActivationCredits: integer("user_referral_activation_credits")
			.notNull()
			.default(1000),
		// UNIT: centi-credits (10000 cc = 100 credits). The reward of the referrer when the friend pays.
		userReferralPaidCredits: integer("user_referral_paid_credits")
			.notNull()
			.default(10_000),
		manualGraceDays: integer("manual_grace_days").notNull().default(0),
		// Hundredths of a DZD per 1 USD (25000 = 250.00 DZD/USD).
		dzdPerUsdRate: integer("dzd_per_usd_rate").notNull().default(25_000),
		// Fraud gate. On: a pool with no live row in starter_passes cannot spend credits.
		// Off by default, so a new deploy changes nothing until an admin turns it on.
		starterPassRequired: boolean("starter_pass_required")
			.notNull()
			.default(false),
		version: integer("version").notNull().default(1),
		updatedByUserId: text("updated_by_user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		check("product_settings_singleton_id_ck", sql`${table.id} = 1`),
		check(
			"product_settings_signup_grant_credits_positive_ck",
			sql`${table.signupGrantCredits} > 0`,
		),
		check(
			"product_settings_manual_grace_days_range_ck",
			sql`${table.manualGraceDays} >= 0 AND ${table.manualGraceDays} <= 30`,
		),
		check(
			"product_settings_dzd_per_usd_rate_range_ck",
			sql`${table.dzdPerUsdRate} > 0 AND ${table.dzdPerUsdRate} <= 1000000`,
		),
		// 1 to 10000 whole credits, in centi-credits. Zero is not a legal amount.
		check(
			"product_settings_user_referral_friend_credits_range_ck",
			sql`${table.userReferralFriendCredits} > 0 AND ${table.userReferralFriendCredits} <= 1000000`,
		),
		check(
			"product_settings_user_referral_activation_credits_range_ck",
			sql`${table.userReferralActivationCredits} > 0 AND ${table.userReferralActivationCredits} <= 1000000`,
		),
		check(
			"product_settings_user_referral_paid_credits_range_ck",
			sql`${table.userReferralPaidCredits} > 0 AND ${table.userReferralPaidCredits} <= 1000000`,
		),
	],
);

export const billingCustomers = pgTable(
	"billing_customers",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		provider: text("provider").notNull(),
		providerCustomerId: text("provider_customer_id").notNull(),
		openCheckoutSessionId: text("open_checkout_session_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		uniqueIndex("billing_customers_userId_uq").on(table.userId),
		uniqueIndex("billing_customers_provider_customerId_uq").on(
			table.provider,
			table.providerCustomerId,
		),
	],
);

export const subscriptions = pgTable(
	"subscriptions",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		userId: text("user_id")
			.notNull()
			// For org subscriptions this mirrors the purchasing admin — provenance
			// only; NO money path reads it. Owner identity = organizationId ?? userId.
			.references(() => user.id, { onDelete: "restrict" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		provider: text("provider").notNull(),
		providerSubscriptionId: text("provider_subscription_id").notNull(),
		plan: billingPlan("plan").notNull(),
		// UNIT: whole display credits (tier identity — NOT centi-credits).
		// Grant/refill writers multiply ×100 when inserting ledger rows.
		tierCredits: integer("tier_credits").notNull(),
		pendingTierCredits: integer("pending_tier_credits"),
		pendingPlan: billingPlan("pending_plan"),
		pendingInterval: billingInterval("pending_interval"),
		pendingAppliedBy: text("pending_applied_by"),
		interval: billingInterval("interval").notNull(),
		status: text("status").notNull(),
		priceLookupKey: text("price_lookup_key").notNull(),
		currentPeriodStart: timestamp("current_period_start", {
			withTimezone: true,
		}).notNull(),
		currentPeriodEnd: timestamp("current_period_end", {
			withTimezone: true,
		}).notNull(),
		cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull(),
		// The current_period_end value that the last renewal reminder email covered.
		// A renewal moves current_period_end, so the next period gets its own reminder.
		// Only the subscription-renewal-reminders Trigger task writes it. Null means no reminder yet.
		renewalReminderPeriodEnd: timestamp("renewal_reminder_period_end", {
			withTimezone: true,
		}),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		index("subscriptions_createdAt_idx").on(table.createdAt),
		// Manual-subscription expiry sweep: provider = 'manual' rows whose period
		// has ended and that are still entitled.
		index("subscriptions_provider_status_periodEnd_idx").on(
			table.provider,
			table.status,
			table.currentPeriodEnd,
		),
		uniqueIndex("subscriptions_providerSubscriptionId_uq").on(
			table.providerSubscriptionId,
		),
		// One live PERSONAL subscription per user. Org subscriptions are exempt:
		// the same user may administer several org subscriptions.
		uniqueIndex("subscriptions_userId_nonTerminal_uq")
			.on(table.userId)
			.where(
				sql`${table.status} NOT IN ('canceled', 'incomplete_expired') AND ${table.organizationId} IS NULL`,
			),
		// One live subscription per organization.
		uniqueIndex("subscriptions_orgId_nonTerminal_uq")
			.on(table.organizationId)
			.where(
				sql`${table.status} NOT IN ('canceled', 'incomplete_expired') AND ${table.organizationId} IS NOT NULL`,
			),
	],
);

// Org Stripe customers live in their OWN table so the personal
// billing_customers invariants (one row per user, ON CONFLICT (user_id)
// upsert, findByUserId) stay byte-identical — relaxing them was reviewed and
// rejected as a personal-money-path outage (teams-workspaces.md §5.1).
export const organizationBillingCustomers = pgTable(
	"organization_billing_customers",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "restrict" }),
		provider: text("provider").notNull(),
		providerCustomerId: text("provider_customer_id").notNull(),
		// Affiliate policy snapshot: the org's earliest owner-role member at
		// customer-creation time. Org invoices attribute to THIS user's affiliate
		// attribution — never the checkout actor.
		attributionUserId: text("attribution_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		createdByUserId: text("created_by_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		openCheckoutSessionId: text("open_checkout_session_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		uniqueIndex("organization_billing_customers_orgId_uq").on(
			table.organizationId,
		),
		uniqueIndex("organization_billing_customers_provider_customerId_uq").on(
			table.provider,
			table.providerCustomerId,
		),
	],
);

export const billingWebhookEvents = pgTable(
	"billing_webhook_events",
	{
		id: text("id").primaryKey(),
		provider: text("provider").notNull(),
		type: text("type").notNull(),
		payload: jsonb("payload").notNull(),
		status: billingWebhookStatus("status").notNull(),
		attemptCount: integer("attempt_count").notNull().default(0),
		claimedAt: timestamp("claimed_at", { withTimezone: true }),
		eventCreatedAt: timestamp("event_created_at", { withTimezone: true }),
		error: text("error"),
		deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
		processedAt: timestamp("processed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [index("billing_webhook_events_status_idx").on(table.status)],
);

export const subscriptionStateEvents = pgTable(
	"subscription_state_events",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		stripeEventId: text("stripe_event_id").notNull(),
		stripeSubscriptionId: text("stripe_subscription_id").notNull(),
		userId: text("user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		kind: subscriptionStateEventKind("kind").notNull(),
		fromLookupKey: text("from_lookup_key"),
		toLookupKey: text("to_lookup_key"),
		fromStatus: text("from_status"),
		toStatus: text("to_status"),
		occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("subscription_state_events_stripeEventId_uq").on(
			table.stripeEventId,
		),
		index("subscription_state_events_occurredAt_idx").on(table.occurredAt),
		index("subscription_state_events_stripeSubscriptionId_occurredAt_idx").on(
			table.stripeSubscriptionId,
			table.occurredAt,
		),
	],
);

export const billingPaymentAdjustments = pgTable(
	"billing_payment_adjustments",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		stripeEventId: text("stripe_event_id").notNull(),
		kind: billingPaymentAdjustmentKind("kind").notNull(),
		stripeObjectId: text("stripe_object_id").notNull(),
		userId: text("user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		amountCents: integer("amount_cents").notNull(),
		currency: text("currency").notNull(),
		cumulativeRefundedCents: integer("cumulative_refunded_cents"),
		occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("billing_payment_adjustments_stripeEventId_uq").on(
			table.stripeEventId,
		),
		index("billing_payment_adjustments_occurredAt_idx").on(table.occurredAt),
		index("billing_payment_adjustments_kind_occurredAt_idx").on(
			table.kind,
			table.occurredAt,
		),
	],
);

export const billingCheckoutAttempts = pgTable(
	"billing_checkout_attempts",
	{
		id: uuid("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		// NULL = personal checkout. Set = checkout on behalf of this org
		// (userId is then the acting billing manager).
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		purpose: billingCheckoutPurpose("purpose").notNull(),
		priceLookupKey: text("price_lookup_key"),
		// Pricing v7 top-up pack. NULL for a v8 top-up, which sets the two amount columns below.
		packId: text("pack_id"),
		// UNIT: USD cents. The top-up amount. The webhook compares it with the Stripe amount_subtotal.
		amountUsdCents: integer("amount_usd_cents"),
		// UNIT: centi-credits. The webhook grants this value, never a value from Stripe metadata.
		credits: integer("credits"),
		providerSessionId: text("provider_session_id"),
		status: billingCheckoutAttemptStatus("status").notNull().default("created"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		uniqueIndex("billing_checkout_attempts_providerSessionId_uq").on(
			table.providerSessionId,
		),
		index("billing_checkout_attempts_userId_purpose_status_idx").on(
			table.userId,
			table.purpose,
			table.status,
		),
		// A top-up attempt never grants zero credits, and never has a charge with no credits.
		// Each comparison has an IS NOT NULL guard: Postgres accepts a CHECK that gives NULL.
		check(
			"billing_checkout_attempts_topup_amount_ck",
			sql`(${table.amountUsdCents} IS NULL AND ${table.credits} IS NULL) OR (${table.amountUsdCents} IS NOT NULL AND ${table.credits} IS NOT NULL AND ${table.amountUsdCents} > 0 AND ${table.credits} > 0)`,
		),
	],
);

export const subscriptionRefillSlots = pgTable(
	"subscription_refill_slots",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		subscriptionId: uuid("subscription_id")
			.notNull()
			.references(() => subscriptions.id, { onDelete: "restrict" }),
		periodOrdinal: integer("period_ordinal").notNull(),
		dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
		// UNIT: centi-credits.
		credits: integer("credits").notNull(),
		fundingInvoiceId: text("funding_invoice_id").notNull(),
		fundingChargeId: text("funding_charge_id"),
		fundingPaymentIntentId: text("funding_payment_intent_id"),
		status: subscriptionRefillSlotStatus("status").notNull().default("pending"),
		grantedAt: timestamp("granted_at", { withTimezone: true }),
		// Cancellation provenance (app-enforced values: replaced | clawback |
		// ownership | ended). A won dispute restores only `clawback` rows;
		// `replaced` rows point at the invoice whose slots superseded them;
		// `ended` rows belong to a manual subscription that was closed.
		canceledReason: text("canceled_reason"),
		supersededByInvoiceId: text("superseded_by_invoice_id"),
		canceledAt: timestamp("canceled_at", { withTimezone: true }),
	},
	(table) => [
		uniqueIndex("subscription_refill_slots_subscription_invoice_ordinal_uq").on(
			table.subscriptionId,
			table.fundingInvoiceId,
			table.periodOrdinal,
		),
		index("subscription_refill_slots_status_dueAt_idx").on(
			table.status,
			table.dueAt,
		),
		index("subscription_refill_slots_fundingChargeId_status_idx")
			.on(table.fundingChargeId, table.status)
			.where(sql`${table.fundingChargeId} is not null`),
		check(
			"subscription_refill_slots_period_ordinal_ck",
			sql`${table.periodOrdinal} BETWEEN 2 AND 12`,
		),
		check(
			"subscription_refill_slots_credits_positive_ck",
			sql`${table.credits} > 0`,
		),
	],
);

export const billingInvoiceApplications = pgTable(
	"billing_invoice_applications",
	{
		stripeInvoiceId: text("stripe_invoice_id").notNull(),
		subscriptionId: uuid("subscription_id")
			.notNull()
			.references(() => subscriptions.id, { onDelete: "restrict" }),
		billingReason: text("billing_reason").notNull(),
		oldPriceLookupKey: text("old_price_lookup_key"),
		newPriceLookupKey: text("new_price_lookup_key").notNull(),
		periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
		periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
		// UNIT: centi-credits.
		creditsDelta: integer("credits_delta").notNull(),
		// Settlement snapshot for revenue reporting: what Stripe actually
		// collected for this invoice. Nullable — rows written before these
		// columns existed carry no snapshot.
		amountPaidMinor: integer("amount_paid_minor"),
		currency: text("currency"),
		paidAt: timestamp("paid_at", { withTimezone: true }),
		appliedAt: timestamp("applied_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("billing_invoice_applications_paidAt_idx").on(table.paidAt),
		uniqueIndex("billing_invoice_applications_stripeInvoiceId_uq").on(
			table.stripeInvoiceId,
		),
		index("billing_invoice_applications_subscriptionId_idx").on(
			table.subscriptionId,
		),
		index("billing_invoice_applications_cycle_periodEnd_idx")
			.on(table.subscriptionId, table.periodEnd)
			.where(sql`${table.billingReason} = 'subscription_cycle'`),
	],
);

export const billingChangeIntents = pgTable(
	"billing_change_intents",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		// NULL = change on a personal subscription. Set = change on this org's
		// subscription (userId is then the acting billing manager).
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		subscriptionId: uuid("subscription_id")
			.notNull()
			.references(() => subscriptions.id, { onDelete: "restrict" }),
		currentPriceLookupKey: text("current_price_lookup_key").notNull(),
		targetPriceLookupKey: text("target_price_lookup_key").notNull(),
		prorationDate: timestamp("proration_date", {
			withTimezone: true,
		}).notNull(),
		previewTotalMinor: integer("preview_total_minor").notNull(),
		currency: text("currency").notNull(),
		// Ruling 7: decided at preview time and replayed verbatim at execution,
		// so the preview and the Stripe call use the same anchor mode.
		anchorReset: boolean("anchor_reset").notNull().default(false),
		status: billingChangeIntentStatus("status").notNull().default("open"),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		providerAttemptedAt: timestamp("provider_attempted_at", {
			withTimezone: true,
		}),
		providerOutcome: text("provider_outcome"),
		providerHostedInvoiceUrl: text("provider_hosted_invoice_url"),
		providerPendingExpiresAt: timestamp("provider_pending_expires_at", {
			withTimezone: true,
		}),
		consumedAt: timestamp("consumed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("billing_change_intents_userId_idx").on(table.userId),
		index("billing_change_intents_subscriptionId_idx").on(table.subscriptionId),
		index("billing_change_intents_status_expiresAt_idx").on(
			table.status,
			table.expiresAt,
		),
	],
);

export const signupGrantOutbox = pgTable(
	"signup_grant_outbox",
	{
		userId: text("user_id")
			.primaryKey()
			.references(() => user.id, { onDelete: "restrict" }),
		// UNIT: centi-credits.
		credits: integer("credits").notNull(),
		settingsVersion: integer("settings_version").notNull(),
		status: signupGrantOutboxStatus("status").notNull().default("pending"),
		attempts: integer("attempts").notNull().default(0),
		lastError: text("last_error"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		doneAt: timestamp("done_at", { withTimezone: true }),
	},
	(table) => [
		check("signup_grant_outbox_credits_positive_ck", sql`${table.credits} > 0`),
		check(
			"signup_grant_outbox_attempts_nonnegative_ck",
			sql`${table.attempts} >= 0`,
		),
	],
);

export const billingFinancialReconciliationStatus = pgEnum(
	"billing_financial_reconciliation_status",
	["pending", "done"],
);

/**
 * Transactional outbox for post-grant charge reconciliation. Every
 * payment-funded credit grant enqueues its charge inside the grant
 * transaction; the fast path marks the row done right after commit and the
 * sweep drains whatever a crash left pending.
 */
export const billingFinancialReconciliationOutbox = pgTable(
	"billing_financial_reconciliation_outbox",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		chargeId: text("charge_id").notNull(),
		// inv:{invoiceId} | slot:{slotId} | topup:{sessionId}
		triggerRef: text("trigger_ref").notNull(),
		status: billingFinancialReconciliationStatus("status")
			.notNull()
			.default("pending"),
		attempts: integer("attempts").notNull().default(0),
		lastError: text("last_error"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		doneAt: timestamp("done_at", { withTimezone: true }),
	},
	(table) => [
		uniqueIndex("billing_financial_reconciliation_outbox_charge_trigger_uq").on(
			table.chargeId,
			table.triggerRef,
		),
		index("billing_financial_reconciliation_outbox_status_createdAt_idx").on(
			table.status,
			table.createdAt,
		),
	],
);

/**
 * Payment history of the wallet: one row for each top-up, for every provider (Stripe, SlickPay, offline).
 * The grant of the credits writes it in the same transaction. Idempotent on `providerReference`.
 * getRevenueBySource reads only the `stripe` rows. The margin card reads amount_usd_cents of all providers.
 */
export const billingTopupReceipts = pgTable(
	"billing_topup_receipts",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// Stripe Checkout Session id, `slickpay:{paymentId}`, or `offline:{idempotencyKey}`.
		// The SQL column keeps its old name `session_id`.
		providerReference: text("session_id").notNull(),
		// Values `stripe`, `slickpay`, `offline` (topupReceiptProviders in packages/contracts).
		// The default keeps the inserts of the old API instances valid during a deploy.
		provider: text("provider").notNull().default("stripe"),
		// The buyer. For an organization row, the acting billing manager. The lifecycle query reads it.
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		// Pricing v7 pack of an old Stripe receipt. NULL for a v8 top-up.
		packId: text("pack_id"),
		// UNIT: minor unit of `currency` (USD cents, DZD centimes). The money received.
		amountCents: integer("amount_cents").notNull(),
		// ISO 4217 code in lower case ("usd", "dzd").
		currency: text("currency").notNull(),
		// UNIT: USD cents. The USD value that set the credits. NULL for a receipt from before v8.
		amountUsdCents: integer("amount_usd_cents"),
		// UNIT: centi-credits, the unit of the ledger. The credits granted. NULL for a receipt from before v8.
		credits: integer("credits"),
		// How the customer paid an offline or SlickPay top-up. NULL for Stripe.
		method: manualPaymentMethod("method"),
		// Bank or transfer reference that the admin typed. Offline rows only.
		reference: text("reference"),
		// Admin note of an offline row.
		note: text("note"),
		// The admin who recorded an offline row. NULL for Stripe and SlickPay.
		recordedByUserId: text("recorded_by_user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		// The offline request that this receipt approved.
		requestId: uuid("request_id").references(
			() => manualSubscriptionRequests.id,
			{ onDelete: "restrict" },
		),
		chargeId: text("charge_id"),
		paymentIntentId: text("payment_intent_id"),
		paidAt: timestamp("paid_at", { withTimezone: true }).notNull(),
		// Set by the admin action "Reverse top-up" (SlickPay and offline rows only).
		reversedAt: timestamp("reversed_at", { withTimezone: true }),
		reversedByUserId: text("reversed_by_user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		// Keep this name. A new name makes drizzle-kit drop and create the unique index.
		uniqueIndex("billing_topup_receipts_sessionId_uq").on(
			table.providerReference,
		),
		index("billing_topup_receipts_paidAt_idx").on(table.paidAt),
		// GET /billing/payments reads the last receipts of one pool, newest first.
		index("billing_topup_receipts_userId_paidAt_idx").on(
			table.userId,
			table.paidAt,
		),
		index("billing_topup_receipts_organizationId_paidAt_idx")
			.on(table.organizationId, table.paidAt)
			.where(sql`${table.organizationId} is not null`),
		check(
			"billing_topup_receipts_provider_ck",
			sql`${table.provider} IN ('stripe', 'slickpay', 'offline')`,
		),
		// A receipt never records a grant of zero or fewer credits.
		check(
			"billing_topup_receipts_credits_positive_ck",
			sql`${table.credits} > 0`,
		),
		// "Reverse top-up" revokes the receipt credits. Only an old Stripe receipt can have no credits.
		check(
			"billing_topup_receipts_non_stripe_credits_ck",
			sql`${table.provider} = 'stripe' OR ${table.credits} IS NOT NULL`,
		),
		check(
			"billing_topup_receipts_amount_usd_cents_positive_ck",
			sql`${table.amountUsdCents} > 0`,
		),
	],
);

/**
 * Starter pass of a credit pool: the proof that the pool paid at least once.
 * When product_settings.starter_pass_required is on, a pool with no live row cannot spend credits.
 * The top-up grants, the admin routes, and the switch backfill write it. A live row has no `revoked_at`.
 */
export const starterPasses = pgTable(
	"starter_passes",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// The personal pool. NULL for a team pass: a team pass never holds the buyer here.
		userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
		// The team pool. NULL for a personal pass.
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "cascade",
		}),
		source: starterPassSource("source").notNull(),
		// The paid top-up that gave the pass. NULL for a grant or the backfill.
		receiptId: uuid("receipt_id").references(() => billingTopupReceipts.id, {
			onDelete: "set null",
		}),
		// The staff account of an admin grant. NULL for every other source.
		grantedByUserId: text("granted_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		// The note of an admin grant, or "dev seed".
		note: text("note"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
		revokedByUserId: text("revoked_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		// For example `admin:{note}`, `receipt_reversed:{receiptId}`, or `dispute:{disputeId}`.
		revokedReason: text("revoked_reason"),
	},
	(table) => [
		// A pass belongs to exactly one pool: personal or team.
		check(
			"starter_passes_one_owner_ck",
			sql`num_nonnulls(${table.userId}, ${table.organizationId}) = 1`,
		),
		// One live pass for each pool. A second grant is a no-op (ON CONFLICT DO NOTHING).
		uniqueIndex("starter_passes_live_user_uq")
			.on(table.userId)
			.where(
				sql`${table.organizationId} IS NULL AND ${table.revokedAt} IS NULL`,
			),
		uniqueIndex("starter_passes_live_organization_uq")
			.on(table.organizationId)
			.where(
				sql`${table.organizationId} IS NOT NULL AND ${table.revokedAt} IS NULL`,
			),
		// A receipt reverse or a dispute finds the pass of that receipt.
		index("starter_passes_receiptId_idx").on(table.receiptId),
	],
);

export const betaAccessEvents = pgTable(
	"beta_access_events",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		action: betaAccessAction("action").notNull(),
		actorUserId: text("actor_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		reason: text("reason"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("beta_access_events_userId_createdAt_idx").on(
			table.userId,
			table.createdAt,
		),
		index("beta_access_events_actorUserId_idx").on(table.actorUserId),
	],
);

/**
 * Offline requests. The partial unique indexes allow one OPEN request per owner.
 * A pricing v8 request asks for a top-up amount. A request from before v8 asks for a plan.
 */
export const manualSubscriptionRequests = pgTable(
	"manual_subscription_requests",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// The requester / contact person. For org requests this is the acting
		// billing owner; the pool the top-up will fund is organizationId.
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		// The plan columns are NULL for a v8 request, never a placeholder, so old code fails closed.
		plan: billingPlan("plan"),
		// UNIT: whole display credits (tier identity) — same as subscriptions.
		tierCredits: integer("tier_credits"),
		interval: billingInterval("interval"),
		// UNIT: USD cents. The top-up amount the customer asks for. NULL for a request from before v8.
		amountUsdCents: integer("amount_usd_cents"),
		fullName: text("full_name").notNull(),
		phone: text("phone").notNull(),
		company: text("company"),
		// ISO 3166-1 alpha-2 ("DZ", "TN", "MA") or "OTHER".
		country: text("country").notNull(),
		city: text("city"),
		preferredPaymentMethod: manualPaymentMethod("preferred_payment_method"),
		notes: text("notes"),
		status: manualSubscriptionRequestStatus("status")
			.notNull()
			.default("pending"),
		adminNotes: text("admin_notes"),
		handledByUserId: text("handled_by_user_id").references(() => user.id, {
			onDelete: "restrict",
		}),
		handledAt: timestamp("handled_at", { withTimezone: true }),
		// Set when an admin approves the request by granting a subscription.
		subscriptionId: uuid("subscription_id").references(() => subscriptions.id, {
			onDelete: "restrict",
		}),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		index("manual_subscription_requests_status_createdAt_idx").on(
			table.status,
			table.createdAt,
		),
		index("manual_subscription_requests_userId_createdAt_idx").on(
			table.userId,
			table.createdAt,
		),
		// One OPEN request per owner (personal user / organization).
		// OPEN means every status except approved, rejected, and canceled. This equals
		// OPEN_MANUAL_REQUEST_STATUSES in packages/contracts, which packages/db cannot import.
		// The predicate names only the three terminal values. They exist before any
		// migration that adds a status, so Postgres accepts the index in that transaction.
		uniqueIndex("manual_subscription_requests_userId_open_uq")
			.on(table.userId)
			.where(
				sql`${table.status} NOT IN ('approved', 'rejected', 'canceled') AND ${table.organizationId} IS NULL`,
			),
		uniqueIndex("manual_subscription_requests_orgId_open_uq")
			.on(table.organizationId)
			.where(
				sql`${table.status} NOT IN ('approved', 'rejected', 'canceled') AND ${table.organizationId} IS NOT NULL`,
			),
		check(
			"manual_subscription_requests_tier_credits_positive_ck",
			sql`${table.tierCredits} > 0`,
		),
		// A request asks for a full plan (before v8) or for a positive top-up amount (v8).
		check(
			"manual_subscription_requests_plan_or_amount_ck",
			sql`(${table.plan} IS NOT NULL AND ${table.tierCredits} IS NOT NULL AND ${table.interval} IS NOT NULL) OR (${table.amountUsdCents} IS NOT NULL AND ${table.amountUsdCents} > 0)`,
		),
	],
);

// Append-only record of every offline payment an admin recorded against a
// manual subscription (initial grant + each renewal). Amounts are in the
// MINOR unit of `currency` (DZD centimes, USD cents).
export const manualSubscriptionPayments = pgTable(
	"manual_subscription_payments",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		subscriptionId: uuid("subscription_id")
			.notNull()
			.references(() => subscriptions.id, { onDelete: "restrict" }),
		requestId: uuid("request_id").references(
			() => manualSubscriptionRequests.id,
			{ onDelete: "restrict" },
		),
		kind: manualSubscriptionPaymentKind("kind").notNull(),
		method: manualPaymentMethod("method").notNull(),
		amountMinor: integer("amount_minor").notNull(),
		currency: text("currency").notNull(),
		reference: text("reference"),
		note: text("note"),
		// The service period this payment funds.
		periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
		periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
		// Client-minted per-submission id: a retried or double-submitted admin
		// grant/renewal must not record twice or credit twice.
		idempotencyKey: text("idempotency_key").notNull(),
		recordedByUserId: text("recorded_by_user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("manual_subscription_payments_idempotencyKey_uq").on(
			table.idempotencyKey,
		),
		index("manual_subscription_payments_subscriptionId_createdAt_idx").on(
			table.subscriptionId,
			table.createdAt,
		),
		index("manual_subscription_payments_createdAt_idx").on(table.createdAt),
		check(
			"manual_subscription_payments_amount_nonnegative_ck",
			sql`${table.amountMinor} >= 0`,
		),
		check(
			"manual_subscription_payments_period_ck",
			sql`${table.periodEnd} > ${table.periodStart}`,
		),
	],
);

/**
 * One SlickPay (CIB / Edahabia card) payment. A pricing v8 row buys one wallet top-up.
 * The API inserts it at checkout and grants top-up credits when SlickPay says paid.
 * A row from before v8 bought one period of one plan. The Trigger.dev sweep refreshes the open rows.
 */
export const slickpayPayments = pgTable(
	"slickpay_payments",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		// The paying user. For an org payment, this is the acting billing manager.
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		// NULL = personal payment. Set = the payment funds this organization.
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "restrict",
		}),
		// The plan columns are NULL for a v8 row, never a placeholder, so old code fails closed.
		plan: billingPlan("plan"),
		// UNIT: whole display credits (tier identity), same as subscriptions.
		tierCredits: integer("tier_credits"),
		interval: billingInterval("interval"),
		// UNIT: USD cents. The top-up amount. NULL for a row from before v8.
		amountUsdCents: integer("amount_usd_cents"),
		// UNIT: centi-credits. Set at checkout; the fulfil step grants this value. NULL for a row from before v8.
		credits: integer("credits"),
		// UNIT: whole DZD. The SlickPay invoice charges this exact amount.
		amountDzd: integer("amount_dzd").notNull(),
		// UNIT: centi-DZD per 1 USD (25000 = 250.00). Copy of product_settings at checkout.
		dzdPerUsdRate: integer("dzd_per_usd_rate").notNull(),
		// SlickPay invoice id. NULL until SlickPay creates the invoice.
		invoiceId: text("invoice_id"),
		// SlickPay hosted payment page. NULL until SlickPay creates the invoice.
		paymentUrl: text("payment_url"),
		status: slickpayPaymentStatus("status").notNull().default("created"),
		// The granted or renewed subscription. Set when the status becomes fulfilled.
		subscriptionId: uuid("subscription_id").references(() => subscriptions.id, {
			onDelete: "restrict",
		}),
		// Last SlickPay or fulfillment error. An admin reads it to resolve a "paid" row by hand.
		lastError: text("last_error"),
		paidAt: timestamp("paid_at", { withTimezone: true }),
		fulfilledAt: timestamp("fulfilled_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [
		uniqueIndex("slickpay_payments_invoiceId_uq").on(table.invoiceId),
		// The sweep reads the open rows, least recently checked first. Each check writes updated_at.
		index("slickpay_payments_status_updatedAt_idx").on(
			table.status,
			table.updatedAt,
		),
		// The checkout counts the recent payments of one user (per-user limit).
		index("slickpay_payments_userId_createdAt_idx").on(
			table.userId,
			table.createdAt,
		),
		check(
			"slickpay_payments_amount_dzd_positive_ck",
			sql`${table.amountDzd} > 0`,
		),
		// A v8 row sets both amounts above zero, so it can never fulfil with zero credits.
		check(
			"slickpay_payments_topup_amount_ck",
			sql`(${table.amountUsdCents} IS NULL AND ${table.credits} IS NULL) OR (${table.amountUsdCents} IS NOT NULL AND ${table.credits} IS NOT NULL AND ${table.amountUsdCents} > 0 AND ${table.credits} > 0)`,
		),
		// A row buys a full plan (before v8) or a top-up (v8).
		check(
			"slickpay_payments_plan_or_topup_ck",
			sql`(${table.plan} IS NOT NULL AND ${table.tierCredits} IS NOT NULL AND ${table.interval} IS NOT NULL) OR ${table.credits} IS NOT NULL`,
		),
	],
);

export const billingCustomersRelations = relations(
	billingCustomers,
	({ one }) => ({
		user: one(user, {
			fields: [billingCustomers.userId],
			references: [user.id],
		}),
	}),
);

export const billingCheckoutAttemptsRelations = relations(
	billingCheckoutAttempts,
	({ one }) => ({
		user: one(user, {
			fields: [billingCheckoutAttempts.userId],
			references: [user.id],
		}),
	}),
);

export const subscriptionsRelations = relations(subscriptions, ({ one }) => ({
	user: one(user, {
		fields: [subscriptions.userId],
		references: [user.id],
	}),
}));

export const manualSubscriptionRequestsRelations = relations(
	manualSubscriptionRequests,
	({ one }) => ({
		user: one(user, {
			fields: [manualSubscriptionRequests.userId],
			references: [user.id],
		}),
		subscription: one(subscriptions, {
			fields: [manualSubscriptionRequests.subscriptionId],
			references: [subscriptions.id],
		}),
	}),
);

export const manualSubscriptionPaymentsRelations = relations(
	manualSubscriptionPayments,
	({ one }) => ({
		subscription: one(subscriptions, {
			fields: [manualSubscriptionPayments.subscriptionId],
			references: [subscriptions.id],
		}),
		request: one(manualSubscriptionRequests, {
			fields: [manualSubscriptionPayments.requestId],
			references: [manualSubscriptionRequests.id],
		}),
	}),
);
