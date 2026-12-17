/**
 * Error codes the API sends in the `error.code` field of a failed reply.
 * The server exception filter and the domain errors produce them. The web app
 * maps each code to a translated message in the `errors.codes` dictionary.
 */
import { z } from "zod";

/** Machine error codes returned in `error.code`. The web maps each code in `errors.codes`. */
export const apiErrorCodes = [
	"AUTH_FAILURE",
	"NETWORK_ERROR",
	"CLIENT_ERROR",
	"VALIDATION_ERROR",
	"NOT_FOUND",
	"EXTERNAL_DOMAIN_UNREGISTERED",
	"CUSTOM_DOMAINS_PRODUCTION_ONLY",
	// 403 on an external domain attach when the pool is not a paid owner (no top-up of 10 USD or more, no subscription).
	"CUSTOM_DOMAIN_PAID_OWNER_REQUIRED",
	// 403 on an external domain attach when the user already has 20 connected external domains.
	"EXTERNAL_DOMAIN_LIMIT_REACHED",
	"FORBIDDEN",
	"PAYMENT_PAST_DUE",
	"INSUFFICIENT_CREDITS",
	"GENERATION_PAYMENT_REQUIRED",
	"SUBSCRIPTIONS_DISABLED",
	"TOPUPS_DISABLED",
	// 409 of a Starter pass checkout when the pool does not need the pass: the switch is off, or the pool has a live pass.
	"STARTER_PASS_NOT_AVAILABLE",
	// 409 of a Starter pass checkout while a SlickPay Starter pass row of the pool is younger than 30 min.
	// The caller is a card checkout, or a SlickPay checkout of another team admin.
	"STARTER_PASS_SLICKPAY_OPEN",
	"ORGANIZATIONS_DISABLED",
	"MEMBER_CREDIT_LIMIT_REACHED",
	"WORKSPACE_PERMISSION_DENIED",
	"WORKSPACE_NOT_SUPPORTED",
	// 409 of POST /api/v2/projects/:id/move. The details carry the reason (`projectMoveBlockedDetailsSchema`).
	"PROJECT_MOVE_BLOCKED",
	// A workspace or project invite link token that is unknown, revoked, or expired.
	"INVITE_LINK_INVALID",
	// A project invitation that is not pending, is expired, or is for another email.
	"PROJECT_INVITATION_INVALID",
	"EMAIL_AUTH_DISABLED",
	"EMAIL_DOMAIN_BLOCKED",
	"EMAIL_SEND_RATE_LIMITED",
	"PHONE_ALREADY_TAKEN",
	"BILLING_CHECKOUT_PENDING",
	"SUBSCRIPTION_CHANGE_PENDING",
	"BILLING_CHANGE_INTENT_EXPIRED",
	"BILLING_CHANGE_INTENT_INVALID",
	"YEARLY_TO_MONTHLY_UNSUPPORTED",
	"ALREADY_SUBSCRIBED",
	"NO_ACTIVE_SUBSCRIPTION",
	"MANUAL_PAYMENTS_DISABLED",
	"MANUAL_REQUEST_PENDING",
	"MANUAL_SUBSCRIPTION_UNSUPPORTED",
	// SlickPay checkout: 503 when the API has no SlickPay key, 502 when SlickPay does not create the invoice.
	"SLICKPAY_NOT_CONFIGURED",
	"SLICKPAY_UNAVAILABLE",
	"V2_BUILDER_DISABLED",
	"V2_ENV_MISSING",
	"V2_MODEL_UNPRICED",
	"V2_MODEL_DENIED",
	// 409 on a turn create whose model differs from the model of the first turn of the chat.
	"V2_MODEL_LOCKED",
	// 409 on a turn create when the locked model of the chat has no price row any more. The user starts a new chat.
	"V2_MODEL_RETIRED",
	// 403 on a V2 turn or project create when the payer is not a paid owner and the model is not a standard model.
	"V2_MODEL_NEEDS_TOPUP",
	"MOBILE_TEMPLATE_UNAVAILABLE",
	// 404 of POST /api/v2/projects/from-starter-template: the id is not in the catalog, or the API has no archive for it.
	"STARTER_TEMPLATE_NOT_FOUND",
	"BUILDER_APPROVAL_PENDING",
	"BUILDER_TURN_ACTIVE",
	// 409 on a turn create while another conversation of the project has an unfinished turn. The details carry its `chatId`.
	"BUILDER_OTHER_CHAT_BUSY",
	"BUILDER_TURN_WAITING",
	// The theme save (PUT /api/v2/projects/:id/theme): a turn or a restore holds the lock, no sandbox
	// runs, or the head moved after the theme GET.
	"BUILDER_TURN_RUNNING",
	"PREVIEW_NOT_RUNNING",
	"THEME_HEAD_MOVED",
	"SANDBOX_NOT_RUNNING",
	"BUILDER_TURN_STALE",
	"PROJECT_CREDIT_CAP_REACHED",
	"TOO_MANY_ACTIVE_TURNS",
	"VERSION_CONFLICT",
	"CODE_PATH_INVALID",
	"CODE_FILE_NOT_FOUND",
	"CODE_FILE_TOO_LARGE",
	// 404 of GET /api/v2/projects/:id/code/archive: the project has no saved version yet.
	"CODE_ARCHIVE_EMPTY",
	// 413 of GET /api/v2/projects/:id/code/archive: the tar.gz is over the API download ceiling.
	"CODE_ARCHIVE_TOO_LARGE",
	"BACKEND_NOT_READY",
	"BACKEND_PAUSED",
	"BACKEND_LIMIT_REACHED",
	"MOBILE_BUILD_ACTIVE",
	"MOBILE_BUILD_NO_VERSION",
	"DESKTOP_BUILD_ACTIVE",
	"DESKTOP_BUILD_NO_VERSION",
	"DESKTOP_BUILD_NOT_READY",
	// 409 on a desktop build create while the paying account already has 2 live desktop builds, in all its projects.
	"DESKTOP_BUILD_LIMIT_REACHED",
	// 409 on a desktop release of a build older than the current build of its platform. Installed apps accept only a newer version.
	"DESKTOP_BUILD_OLDER_THAN_CURRENT",
	// 403 on a macOS desktop build create while DESKTOP_MACOS_BUILDS_ENABLED is false. A request-key replay still answers its build.
	"DESKTOP_PLATFORM_UNAVAILABLE",
	"DESKTOP_TEMPLATE_UNAVAILABLE",
	// 403 on publish, rollback, a desktop build, or a desktop release while staff suspend the app (WANDIT-181).
	"PROJECT_SUSPENDED",
	// 409 on publish or slug rename when another live site already uses the slug.
	"SLUG_TAKEN",
	// 409 on publish or slug rename when the slug is on the reserved infrastructure list.
	"SLUG_RESERVED",
	// 422 on publish or slug rename when the phishing filter blocks the slug.
	"SLUG_BLOCKED",
	// 409 on PATCH /api/v2/projects/:id/publish/slug when the project has no live deployment.
	"PUBLISH_NOT_LIVE",
	"WRITE_NEEDS_CONFIRM",
	"INVALID_IDENTIFIER",
	"QUERY_FAILED",
	"WINDOW_TOO_LARGE",
	"UPSTREAM_UNAVAILABLE",
	"RATE_LIMITED",
	"INTERNAL_ERROR",
	"HTTP_400",
	"HTTP_401",
	"HTTP_403",
	"HTTP_404",
	"HTTP_429",
	"HTTP_500",
] as const;

export const apiErrorCodeSchema = z.enum(apiErrorCodes);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

/**
 * The pool that refused the charge (workspaces-sharing.md 4). The web opens
 * the plan picker only when this pool is the caller's active workspace and
 * the caller can manage its billing; else it shows the "pool empty" notice.
 */
export const creditPayerSchema = z.object({
	// `user`: a personal pool. `org`: a team workspace pool.
	kind: z.enum(["user", "org"]),
	// True when the pool belongs to the caller. False in another user's
	// personal workspace and in every team workspace pool.
	isActor: z.boolean(),
	// The team workspace id when `kind` is `org`; null for a personal pool.
	organizationId: z.string().nullable(),
});

export type CreditPayer = z.infer<typeof creditPayerSchema>;

// Decimal credits: the smallest charge is 0.01 and balances can be fractional
// (or negative after accepted overage), so both fields carry decimals.
// availableCredits is the SETTLED balance — the same number the header pill
// shows — so the paywall never prints a hold-dipped negative the user has
// never seen. heldCredits is the slice temporarily reserved by running
// generations (optional: older servers omit it).
// payer is optional for the same reason; see `creditPayerSchema`.
// reason is set only when the pool has credits it cannot spend yet. Absent means "not enough credits".
export const paymentRequiredDetailsSchema = z.object({
	requiredCredits: z.number().positive(),
	availableCredits: z.number(),
	heldCredits: z.number().nonnegative().optional(),
	payer: creditPayerSchema.optional(),
	// starter_pass_required: the Starter pass switch is on and the pool has no live pass.
	reason: z.enum(["starter_pass_required"]).optional(),
});

export type PaymentRequiredDetails = z.infer<
	typeof paymentRequiredDetailsSchema
>;
