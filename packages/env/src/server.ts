// Server-side environment config.
//
// API, worker, auth, Redis, queue, and database code import values from here.
// Zod validates process.env so the app fails early when required config is bad.
//
// AI_GATEWAY_API_KEY is optional at startup, but AI generation/transcription
// will fail later if it is missing.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createEnv } from "@t3-oss/env-core";
import { config } from "dotenv";
import { z } from "zod";
import { codeStoragePrivateKeySchema } from "./code-storage-key";
import { corsExtraOriginsSchema, httpOriginSchema } from "./cors-origins";
import { githubAppPrivateKeySchema } from "./github-app-key";
import { parseLlmProviderOverrides } from "./llm-routing";
import { v2HarnessSchema } from "./v2-harness";

// Build paths from this file location so loading works from different cwd values.
const currentDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(currentDir, "..");
const workspaceRoot = resolve(packageRoot, "../..");

// Try several possible .env file locations.
const envFileCandidates = [
	...(process.env.ENV_FILE
		? [resolve(process.cwd(), process.env.ENV_FILE)]
		: []),
	resolve(workspaceRoot, "apps/server/.env"),
	resolve(process.cwd(), "apps/server/.env"),
	resolve(process.cwd(), ".env"),
];

// Load each existing env file. Existing process env values win.
for (const envFile of new Set(envFileCandidates)) {
	if (existsSync(envFile)) {
		config({ path: envFile });
	}
}

/**
 * Tells why a SlickPay config is not safe for production, or returns null when it is safe.
 * The API env schema (refineServerEnv) and the Trigger.dev SlickPay sweep task call it.
 * The sandbox host and the shared test key accept test cards, so a paid test invoice grants real credits.
 */
export function slickpayProductionConfigIssue(values: {
	SLICKPAY_PUBLIC_KEY?: string;
	SLICKPAY_ENVIRONMENT?: string;
	SLICKPAY_ACCOUNT_TYPE?: string;
}): string | null {
	// Without the key, SlickPay is off, so no invoice can grant credits.
	if (values.SLICKPAY_PUBLIC_KEY === undefined) {
		return null;
	}
	if (
		values.SLICKPAY_ENVIRONMENT === "production" &&
		values.SLICKPAY_ACCOUNT_TYPE === "merchant"
	) {
		return null;
	}
	return "SlickPay on production needs SLICKPAY_ENVIRONMENT=production and SLICKPAY_ACCOUNT_TYPE=merchant";
}

/**
 * Cross-field rules the per-variable schemas cannot express. Exported so the
 * rules are unit-testable without booting createEnv against process.env.
 * With NODE_ENV=production, the API does not boot with billing off.
 * On Railway production, it also does not boot with a SlickPay sandbox host or a user key.
 */
export function refineServerEnv(
	values: {
		GENERATION_BILLING_MODE?: string;
		NODE_ENV?: string;
		/** Set by Railway: "production" or "staging". Unset on a local API and on Trigger.dev. */
		RAILWAY_ENVIRONMENT_NAME?: string;
		SLICKPAY_PUBLIC_KEY?: string;
		SLICKPAY_ENVIRONMENT?: string;
		SLICKPAY_ACCOUNT_TYPE?: string;
	},
	ctx: {
		addIssue: (issue: {
			code: "custom";
			message: string;
			path?: string[];
		}) => void;
	},
): void {
	// Billing off in production silently gives every operation away for free.
	if (
		values.NODE_ENV === "production" &&
		values.GENERATION_BILLING_MODE === "off"
	) {
		ctx.addIssue({
			code: "custom",
			message:
				"GENERATION_BILLING_MODE=off is not allowed when NODE_ENV=production",
			path: ["GENERATION_BILLING_MODE"],
		});
	}
	// Security: staging also runs NODE_ENV=production with the sandbox key, so the Railway environment name selects production.
	if (values.RAILWAY_ENVIRONMENT_NAME === "production") {
		const issue = slickpayProductionConfigIssue(values);
		if (issue !== null) {
			ctx.addIssue({
				code: "custom",
				message: issue,
				path: ["SLICKPAY_ENVIRONMENT"],
			});
		}
	}
}

/**
 * Product rule: the V2 builder runs on staging and on a local API only.
 * On the Railway production environment, V2_BUILDER_ENABLED is always false, whatever Railway sets.
 * The API then never loads the app-builder module, so every /api/v2 route answers 404.
 * BACKEND_LIMIT_OFF is also always false there: free users must not get paid Supabase projects.
 * LLM_DAILY_CAP_OFF is always false there too: one user must not spend without a daily ceiling.
 * Before you remove this rule, restore the V2 production limits (docs/v2/runbook.md).
 */
export function closeV2BuilderInProduction<
	Values extends {
		BACKEND_LIMIT_OFF: boolean;
		LLM_DAILY_CAP_OFF: boolean;
		RAILWAY_ENVIRONMENT_NAME?: string;
		V2_BUILDER_ENABLED: boolean;
	},
>(values: Values): Values {
	if (values.RAILWAY_ENVIRONMENT_NAME !== "production") {
		return values;
	}
	return {
		...values,
		BACKEND_LIMIT_OFF: false,
		LLM_DAILY_CAP_OFF: false,
		V2_BUILDER_ENABLED: false,
	};
}

// Validated config object. Other code should import `env` instead of process.env.
export const env = createEnv({
	createFinalSchema: (shape) =>
		z
			.object(shape)
			.superRefine(refineServerEnv)
			.transform(closeV2BuilderInProduction),
	server: {
		// AI model settings.
		AI_CHAT_MODEL: z.string().min(1).default("openai/gpt-4o-mini"),
		AI_TITLE_MODEL: z.string().min(1).default("openai/gpt-5.6-luna"),
		// The theme designer of the builder Thème sheet: one structured call per design.
		AI_THEME_MODEL: z.string().min(1).default("anthropic/claude-sonnet-5"),
		AI_GATEWAY_API_KEY: z.string().min(1).optional(),
		// Default provider for LLM traffic (chat, page builds, titles, marketing,
		// prompt refinement, and theme design). Image generation and transcription models always
		// stay on the Vercel gateway. "openrouter" needs
		// OPENROUTER_API_KEY; model ids keep the Vercel `creator/model` form and
		// are translated at the provider boundary.
		AI_PROVIDER: z.enum(["openrouter", "vercel"]).default("vercel"),
		// Per-task exceptions to AI_PROVIDER, e.g.
		// "page_build=openrouter,project_title=openrouter". Tasks: chat,
		// marketing, page_build, project_title, prompt_refine, theme_design. A task
		// named here runs on the given provider; every other task follows AI_PROVIDER.
		AI_PROVIDER_OVERRIDES: z
			.string()
			.optional()
			.superRefine((value, ctx) => {
				for (const error of parseLlmProviderOverrides(value).errors) {
					ctx.addIssue({ code: "custom", message: error });
				}
			}),
		OPENROUTER_API_KEY: z.string().min(1).optional(),
		// Optional: the V1 site builder and the chat generate_image tools. The V2
		// builder fixes its models in builder-turn.deps.ts. Needs R2 plus
		// R2_PUBLIC_BASE_URL too; unset means those tools answer "unavailable".
		AI_IMAGE_MODEL: z.string().min(1).optional(),
		// Optional: model used when a generation EDITS user-provided source
		// images (product photo, logo). Gemini image models use generateText;
		// GPT Image models and Muse Image use the native image API.
		// Unset means V1 source-image requests degrade to text-only.
		AI_IMAGE_EDIT_MODEL: z.string().min(1).optional(),
		// Optional override for marketing HTML documents; falls back to
		// AI_PAGE_BUILDER_MODEL, then legacy AI_PAGE_DESIGN_MODEL when unset.
		AI_MARKETING_MODEL: z.string().min(1).optional(),
		// Rewrites the brain's Higgsfield image/video intent into a polished
		// generation prompt before the MCP call. Falls back to the raw prompt
		// when it cannot run (no gateway key, timeout, error).
		AI_PROMPT_REFINER_MODEL: z.string().min(1).default("openai/gpt-5.6-luna"),
		AI_TRANSCRIPTION_MODEL: z
			.string()
			.min(1)
			.default("openai/gpt-4o-mini-transcribe"),
		// Page generation foundation (Trigger.dev queue + Cloudflare R2 storage).
		// All optional: the server must boot before these creds exist; the
		// generate_page tool checks at call time and answers gracefully when
		// unconfigured.
		//
		// AI_PAGE_BUILDER_MODEL is the explicit new name. The older
		// AI_PAGE_DESIGN_MODEL remains as a fallback so existing deployments and
		// .env files keep working during the migration.
		AI_PAGE_BUILDER_MODEL: z.string().min(1).optional(),
		// COD funnels default to a different builder than landing pages; unset
		// falls back to the code default in generate-page.tool.ts.
		AI_PAGE_COD_BUILDER_MODEL: z.string().min(1).optional(),
		AI_PAGE_DESIGN_MODEL: z
			.string()
			.min(1)
			.default("anthropic/claude-sonnet-5"),
		// Builder reasoning fallback, read at build time inside runSiteBuild()
		// and forwarded as providerOptions (openai.reasoningEffort; mapped onto
		// Gemini's two thinking levels and Grok's three efforts). "auto" sends
		// no reasoning parameter at all — the provider picks. The composer's
		// per-message reasoning picker outranks this env knob; "auto" is the
		// default so effort is never silently forced on a build.
		AI_PAGE_DESIGN_REASONING: z
			.enum(["auto", "minimal", "low", "medium", "high", "xhigh"])
			.default("auto"),
		// Optional: the "creative director" that rewrites a video brief into one
		// domain-language provider prompt at queue time. Falls back to
		// AI_PROMPT_REFINER_MODEL; failures degrade to a deterministic prompt,
		// never blocking a paid generation.
		AI_VIDEO_DIRECTOR_MODEL: z.string().min(1).optional(),
		TRIGGER_SECRET_KEY: z.string().min(1).optional(),
		// Lead scraping (scrape_leads chat tool). Serper.dev key for the Google
		// Maps business search. Optional: the tool checks at call time and
		// answers "unavailable" until the key exists (same contract as R2).
		SERPER_API_KEY: z.string().min(1).optional(),
		// Provider cost of one Serper Maps page (USD micros): $0.001 on the
		// Starter plan. Recorded on lead_scrape events as provider cost; the
		// customer price is the per-lead product price, not this.
		SERPER_USD_MICROS_PER_SEARCH: z.coerce
			.number()
			.int()
			.nonnegative()
			.default(1000),
		// Exa (exa.ai) key of the `web_search` host tool of V2 builder turns. The
		// Trigger worker reads it. Absent: the turns have no web search at all.
		EXA_API_KEY: z.string().min(1).optional(),
		// Firecrawl (firecrawl.dev) key of the `web_fetch`, `capture_site`, and `compare_clone` host tools of
		// V2 builder turns. The Trigger worker reads it. Absent: the turns have none of the three tools.
		FIRECRAWL_API_KEY: z.string().min(1).optional(),
		R2_ACCOUNT_ID: z.string().min(1).optional(),
		R2_ACCESS_KEY_ID: z.string().min(1).optional(),
		R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
		R2_BUCKET: z.string().min(1).optional(),
		// Public base URL of the bucket (Cloudflare public dev URL or custom
		// domain) — generated images need a browser-reachable URL.
		R2_PUBLIC_BASE_URL: z.url().optional(),
		// Core API/auth settings.
		// Admin dashboard origin (apps/admin). Optional: unset means no admin
		// origin is trusted for CORS/auth. Normalized to a bare origin: CORS,
		// Better Auth and the cross-site write guard all compare it verbatim
		// with the browser's Origin header, so a trailing slash would block
		// every admin write.
		ADMIN_ORIGIN: httpOriginSchema.optional(),
		// Comma-separated emails auto-promoted to the admin role on signup.
		ADMIN_EMAILS: z.string().optional(),
		DATABASE_URL: z.string().min(1),
		BETTER_AUTH_SECRET: z.string().min(32),
		BETTER_AUTH_URL: z.url(),
		// The single canonical web origin used as a URL base by server features.
		// Normalized to a bare origin for the same reason as ADMIN_ORIGIN.
		CORS_ORIGIN: httpOriginSchema,
		// Optional aliases that can call the API but are never canonical URL bases.
		CORS_EXTRA_ORIGINS: corsExtraOriginsSchema,
		// SameSite for the auth cookies of https deployments. Unset = "lax" when
		// every web/admin origin is on the API's site (production), "none" when
		// one is cross-site (staging on vercel.app). See @wandit/env/cookie-same-site.
		AUTH_COOKIE_SAME_SITE: z.enum(["lax", "none"]).optional(),
		GOOGLE_CLIENT_ID: z.string().min(1),
		GOOGLE_CLIENT_SECRET: z.string().min(1),
		// Email auth + invitation delivery (Resend). All optional: without a
		// key, non-production logs magic links/OTPs to the server console and
		// production refuses email sends with a loud error. The feature is
		// additionally dark behind the emailAuthEnabled product setting.
		RESEND_API_KEY: z.string().min(1).optional(),
		// RFC 5322 From for outgoing auth/invite mail. The resend.dev sender
		// only delivers to the Resend account owner's inbox — set a verified
		// domain sender before enabling email auth for real users.
		EMAIL_FROM: z.string().min(1).default("Wandit <onboarding@resend.dev>"),
		// Cloudflare Turnstile server secret. Unset = captcha plugin not
		// registered (local dev); set in any env that exposes email auth.
		TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
		// Chatwoot website-inbox HMAC secret (Inbox > Configuration > Identity
		// Validation). Signs the user id the widget sends, so a visitor cannot
		// impersonate another account. Unset = identity sent without a hash
		// (local dev). Never ship this to the browser.
		CHATWOOT_HMAC_TOKEN: z.string().min(1).optional(),
		// Comma-separated CIDRs of the proxies in front of this API (the
		// platform edge, Cloudflare, a load balancer). REQUIRED in any
		// deployment that terminates behind a proxy: Better Auth refuses to
		// trust a multi-hop X-Forwarded-For without it, and an unresolvable
		// client IP makes every caller share ONE rate-limit bucket — which a
		// single client can then exhaust for everybody, Google sign-in
		// included. With it set, the address is taken from the last hop the
		// proxy actually appended, so a spoofed header cannot shift it.
		TRUSTED_PROXY_CIDRS: z.string().optional(),
		META_APP_ID: z.string().min(1).optional(),
		META_APP_SECRET: z.string().min(1).optional(),
		NODE_ENV: z
			.enum(["development", "production", "test"])
			.default("development"),
		PORT: z.coerce.number().int().positive().default(3000),
		// Queue/Redis settings. API and worker must share these values.
		QUEUE_ENABLED: z
			.enum(["true", "false"])
			.default("false")
			.transform((value) => value === "true"),
		QUEUE_PREFIX: z.string().min(1).default("isr-ai"),
		REDIS_URL: z.url().default("redis://127.0.0.1:6379"),
		// Billing mode. `off` is useful for local/dev.
		GENERATION_BILLING_MODE: z.enum(["enforce", "off"]).default("enforce"),
		// Stripe is optional at boot.
		STRIPE_SECRET_KEY: z.string().startsWith("sk_").optional(),
		STRIPE_PORTAL_CONFIGURATION_ID: z.string().startsWith("bpc_").optional(),
		STRIPE_WEBHOOK_SECRET: z.string().startsWith("whsec_").optional(),
		// SlickPay (Algerian CIB / Edahabia cards) is optional at boot. Without the
		// key, the API hides SlickPay and the payment sweep does nothing.
		SLICKPAY_PUBLIC_KEY: z.string().min(1).optional(),
		// Sandbox is the default. sandbox calls devapi.slick-pay.com,
		// production calls prodapi.slick-pay.com with a production key.
		// With a key, Railway production and the Trigger.dev PRODUCTION sweep refuse sandbox (slickpayProductionConfigIssue).
		SLICKPAY_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
		// The type of the account that owns the key. It selects merchants/invoices or users/invoices.
		// The Wandit production key is a merchant key. The shared sandbox test key is a user key.
		// With a key, Railway production and the Trigger.dev PRODUCTION sweep refuse user.
		SLICKPAY_ACCOUNT_TYPE: z.enum(["merchant", "user"]).default("merchant"),
		// Domain/Cloudflare settings are optional for chat-only flows.
		// Sandbox is the safe default: switching to production requires one
		// explicit environment change plus production-only credentials.
		NAMECOM_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
		NAMECOM_USERNAME: z.string().min(1).optional(),
		NAMECOM_API_TOKEN: z.string().min(1).optional(),
		CLOUDFLARE_API_TOKEN: z.string().min(1).optional(),
		CLOUDFLARE_KV_NAMESPACE_ID: z.string().min(1).optional(),
		CLOUDFLARE_ZONE_ID_WANDIT_APP: z.string().min(1).optional(),
		// Account that hosts the per-domain Cloudflare zones created by the
		// Trigger purchase/configure tasks for purchased and external domains;
		// POST /zones needs it. Unset means the apex zone step records an error
		// and the domain stays www-only.
		CLOUDFLARE_ACCOUNT_ID: z.string().min(1).optional(),
		// Kill switch for the apex zone step (purchased and external domains).
		// "false" means no NEW zone and restores the previous behavior: Name.com
		// URL forwarding for a purchased apex and no nameserver option for a new
		// external row. An external row that already exposed its zone's nameservers
		// (dns.zoneId) is still finished by the configure task, since its owner
		// may have delegated already and nothing else can fill that zone.
		DOMAINS_APEX_ZONE_ENABLED: z
			.enum(["true", "false"])
			.default("true")
			.transform((value) => value === "true"),
		// Local API-only escape hatch. Hosted publishing must keep this false so
		// a missing edge-routing pointer cannot be reported as live.
		ALLOW_PUBLISH_WITHOUT_KV: z
			.enum(["true", "false"])
			.default("false")
			.transform((value) => value === "true"),
		DOMAINS_FALLBACK_ORIGIN: z.string().min(1).default("customers.wandit.app"),
		// Zone serving published customer sites: {slug}.SITES_DOMAIN.
		SITES_DOMAIN: z.string().min(1).default("wandit.app"),
		// Staging only. Every new slug ends with "-stg", so the staging edge route
		// "*-stg.wandit.app/*" serves it (apps/edge/wrangler.jsonc). Production leaves
		// it unset and refuses a slug that ends with "-stg". Same value as
		// STAGING_SLUG_SUFFIX in apps/server/src/modules/sites/domain/slugify.ts.
		SITES_SLUG_SUFFIX: z.literal("-stg").optional(),
		// Publish preflight over the final bytes: relative asset URLs and
		// provably-gone media (404/410/403) block the publish. "false" is the
		// emergency bypass when an asset host flaps and blocks every publish.
		SITE_PUBLISH_ASSET_CHECK: z
			.enum(["true", "false"])
			.default("true")
			.transform((value) => value === "true"),
		// Sentry error tracking. Unset DSN = Sentry disabled (local dev).
		SENTRY_DSN: z.url().optional(),
		SENTRY_ENVIRONMENT: z
			.enum(["production", "preview", "development"])
			.optional(),
		// Release tag, e.g. server@<RAILWAY_GIT_COMMIT_SHA>.
		SENTRY_RELEASE: z.string().min(1).optional(),
		// PostHog product analytics. Unset = analytics disabled (local dev).
		POSTHOG_KEY: z.string().startsWith("phc_").optional(),
		// Defaults to the EU cloud in the package when unset.
		POSTHOG_HOST: z.url().optional(),
		// Langfuse tracing of the V2 LLM proxy. Unset = off: no network call, no log.
		// Set both keys; one key alone keeps it off and logs one warn at boot.
		LANGFUSE_PUBLIC_KEY: z.string().startsWith("pk-lf-").optional(),
		// Secret. The API sends it only inside the Basic auth header to Langfuse.
		LANGFUSE_SECRET_KEY: z.string().startsWith("sk-lf-").optional(),
		// Langfuse host. Unset means https://cloud.langfuse.com, the EU region.
		LANGFUSE_BASE_URL: z.url().optional(),
		// Linear, for in-app user feedback. Unset = the feedback route answers
		// 503 while the rest of the API boots normally.
		LINEAR_API_KEY: z.string().min(1).optional(),
		LINEAR_FEEDBACK_TEAM_ID: z.string().min(1).optional(),
		// V2 app builder (docs/v2). All optional at boot; requireV2Env() checks at call time.
		// The V2 app builder switch. The API loads the app-builder module only
		// when true. closeV2BuilderInProduction forces it to false on production.
		V2_BUILDER_ENABLED: z
			.enum(["true", "false"])
			.default("false")
			.transform((value) => value === "true"),
		// Railway sets it to the environment name: "production" or "staging".
		// Unset on a local API and on Trigger.dev.
		RAILWAY_ENVIRONMENT_NAME: z.string().min(1).optional(),
		// D17: Claude Code first, OpenCode later; the value changes without a
		// code change.
		V2_HARNESS: v2HarnessSchema,
		// Model id of the default builder model (D10: a cheaper model, not from
		// Anthropic, picked by WANDIT-151).
		V2_DEFAULT_MODEL: z.string().min(1).optional(),
		// Public base URL of this API as the sandbox reaches it; the run token
		// and the LLM proxy live there. Unset means BETTER_AUTH_URL. Local dev
		// sets a tunnel URL because the sandbox runs in the vendor cloud.
		V2_LLM_PROXY_PUBLIC_URL: z.url().optional(),
		// The Anthropic-compatible endpoint the LLM proxy forwards to.
		// Unset means https://api.anthropic.com.
		V2_LLM_UPSTREAM_BASE_URL: z.url().optional(),
		// Egress mode of the V2 sandbox. "open" is the fallback when the allow
		// list breaks a turn; it keeps the deny ranges.
		V2_SANDBOX_EGRESS_MODE: z.enum(["strict", "open"]).default("strict"),
		// Sandbox vendor for new V2 projects. Existing live rows of the other
		// vendor stay routable for stop/destroy during cutover.
		SANDBOX_PROVIDER: z.enum(["vercel", "boat"]).default("vercel"),
		// Boat.dev API key (`boat_...`) for the Boat sandbox provider.
		BOAT_API_KEY: z.string().min(1).optional(),
		VERCEL_SANDBOX_TOKEN: z.string().min(1).optional(),
		VERCEL_TEAM_ID: z.string().min(1).optional(),
		VERCEL_PROJECT_ID: z.string().min(1).optional(),
		VERCEL_SANDBOX_IMAGE: z.string().min(1).optional(),
		// Folder with the `<framework>-<version>.tar.gz` template archives. Unset
		// in dev: the code finds the repo `templates/` folder from the cwd.
		TEMPLATE_ARCHIVE_DIR: z.string().min(1).optional(),
		ANTHROPIC_API_KEY: z.string().min(1).optional(),
		// Paper Instruments key (`pi_live_...`). The LLM proxy sends each
		// `paperinstruments/` model to api.paperinstruments.com with it.
		PAPERINSTRUMENTS_API_KEY: z.string().min(1).optional(),
		// Comma-separated list: the first key signs, any key verifies.
		LLM_PROXY_SIGNING_KEY: z.string().min(1).optional(),
		// Base URL of the harness host process, which keeps Claude Code
		// sessions alive between turns. Unset: every turn runs on Trigger.dev.
		HARNESS_HOST_URL: z.url().optional(),
		// Shared secret of the API and the harness host; only the API may start
		// paid turns there. 32 chars at least, like the other signing keys.
		HARNESS_HOST_SECRET: z.string().min(32).optional(),
		// Port the harness host process listens on.
		HARNESS_HOST_PORT: z.coerce.number().int().positive().optional(),
		// Railway's time in seconds from SIGTERM to SIGKILL of a replaced
		// deploy. The harness host lets its live turns run until 5 s before it.
		// Unset means 0: the host exits at once.
		RAILWAY_DEPLOYMENT_DRAINING_SECONDS: z.coerce
			.number()
			.nonnegative()
			.optional(),
		SUPABASE_PLATFORM_TOKEN: z.string().min(1).optional(),
		SUPABASE_PLATFORM_ORG_ID: z.string().min(1).optional(),
		SUPABASE_PLATFORM_REGION: z.string().min(1).optional(),
		SUPABASE_PLATFORM_INSTANCE_SIZE: z.string().min(1).optional(),
		// Idle days before the daily sweep pauses an unpublished backend.
		// Unset means BACKEND_DEFAULTS.idleDays (7). 0 pauses every active
		// backend at the next run; use it only for a staging test.
		BACKEND_IDLE_DAYS: z.coerce.number().int().nonnegative().optional(),
		// Idle days for a backend with a live publish. Unset means
		// BACKEND_DEFAULTS.publishedIdleDays (30).
		BACKEND_IDLE_DAYS_PUBLISHED: z.coerce
			.number()
			.int()
			.nonnegative()
			.optional(),
		// Staging test switch: "true" lets every payer create backends with no
		// plan limit. closeV2BuilderInProduction forces it to false on production.
		BACKEND_LIMIT_OFF: z
			.enum(["true", "false"])
			.default("false")
			.transform((value) => value === "true"),
		// Staging test switch: "true" removes the $50 daily LLM spend cap per user
		// in the LLM proxy. closeV2BuilderInProduction forces it to false on production.
		LLM_DAILY_CAP_OFF: z
			.enum(["true", "false"])
			.default("false")
			.transform((value) => value === "true"),
		// code.storage org slug: used in the API base URL, the git host, and
		// the JWT `iss` claim (D21).
		CODE_STORAGE_ORG: z.string().min(1).optional(),
		// PKCS8 PEM of the org's ECDSA P-256 key; the API signs per-repository
		// JWTs with it. Multi-line value, `\n` escapes accepted. The schema
		// normalizes the newlines and stops the boot on a bad key (WANDIT-171).
		CODE_STORAGE_PRIVATE_KEY: codeStoragePrivateKeySchema.optional(),
		APP_SECRETS_ENCRYPTION_KEY: z.string().min(1).optional(),
		PREVIEW_DOMAIN: z.string().min(1).optional(),
		PREVIEW_TOKEN_SIGNING_KEY: z.string().min(1).optional(),
		// Token with the scope "Account: Account Analytics: Read" only. The
		// app-hosting task reads the Worker usage of each live app with it.
		CLOUDFLARE_ANALYTICS_TOKEN: z.string().min(1).optional(),
		// Token with the scope "Account: Workers Scripts: Edit" only, separate from CLOUDFLARE_API_TOKEN.
		CLOUDFLARE_V2_DEPLOY_TOKEN: z.string().min(1).optional(),
		// Dispatch namespace of the published V2 app Workers: "production" or "staging".
		CLOUDFLARE_W4P_NAMESPACE: z.string().min(1).optional(),
		// Robot access token of the wandit Expo organization. Only the API and
		// the `mobile-build` task read it; it never enters a sandbox.
		EXPO_TOKEN: z.string().min(1).optional(),
		// Name of the wandit Expo organization that owns every EAS project of a
		// user app (WANDIT-194), for example "wandit".
		EXPO_ACCOUNT: z.string().min(1).optional(),
		// Fine-grained GitHub token with "Actions: read and write" on the
		// desktop builder repo only. Only the API and the `desktop-build` task
		// read it; it never enters a sandbox or the CI run.
		DESKTOP_BUILD_GITHUB_TOKEN: z.string().min(1).optional(),
		// "<owner>/<repo>" of the private repo that runs the desktop build
		// workflows (`build.yml`, `build-macos.yml`) of tooling/desktop-builder,
		// for example "ISR-APPS/wandit-desktop-builder".
		DESKTOP_BUILD_REPO: z
			.string()
			.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
			.optional(),
		// https base URL that serves the `desktop/` keys of the R2 bucket, for
		// example "https://updates.wandit.app". Every installer holds the
		// updater URL built on it, so never change it after the first release.
		// Unset means R2_PUBLIC_BASE_URL.
		DESKTOP_UPDATES_BASE_URL: z.url({ protocol: /^https$/ }).optional(),
		// "true" lets the API start macOS desktop builds (D36). Staging sets it;
		// production keeps "false" until the macOS staging checks pass. It is also
		// the kill switch for macOS: Windows builds do not read it.
		DESKTOP_MACOS_BUILDS_ENABLED: z
			.enum(["true", "false"])
			.default("false")
			.transform((value) => value === "true"),
		APPETIZE_API_TOKEN: z.string().min(1).optional(),
		// Appetize app ids of the store Expo Go builds (WANDIT-196). The upload
		// script prints them; the device-session route answers them to the browser.
		APPETIZE_IOS_PUBLIC_KEY: z.string().min(1).optional(),
		APPETIZE_ANDROID_PUBLIC_KEY: z.string().min(1).optional(),
		// Resend API key of the shared sender of generated apps. Provisioning
		// writes it as the SMTP password into each app backend that sends the
		// code email. Use a `sending_access` key that is restricted to the
		// domain of APP_AUTH_EMAIL_FROM. The Trigger.dev environment needs it.
		RESEND_PLATFORM_API_KEY: z.string().min(1).optional(),
		// Sender address of the sign-up code email of generated apps, for
		// example "no-reply@auth.wandit.app". A bare address: the sender name
		// is the app name. With RESEND_PLATFORM_API_KEY it turns on email
		// confirmation for each new app backend whose template has the code
		// step. The Trigger.dev environment needs it.
		APP_AUTH_EMAIL_FROM: z.email().optional(),
		// The Wandit GitHub App of the GitHub sync. The API and the `github-sync`
		// Trigger task read them; a missing value answers 503 V2_ENV_MISSING.
		// Numeric App ID: the `iss` claim of the App JWT.
		GITHUB_APP_ID: z
			.string()
			.regex(/^\d+$/, "GITHUB_APP_ID must be the numeric App ID")
			.optional(),
		// App slug of the install URL `https://github.com/apps/<slug>/installations/new`.
		GITHUB_APP_SLUG: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]*$/, "GITHUB_APP_SLUG must be the App URL slug")
			.optional(),
		// OAuth client id and secret of the App: the user connect and the token refresh.
		GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
		GITHUB_APP_CLIENT_SECRET: z.string().min(1).optional(),
		// RSA PEM of the App; it signs the App JWT. `\n` escapes accepted, and a bad key stops the boot.
		GITHUB_APP_PRIVATE_KEY: githubAppPrivateKeySchema.optional(),
		// Webhook secret of the App. GitHub signs each delivery with it (`X-Hub-Signature-256`).
		// Without it, the webhook route answers 503 and the status route reads GitHub once a minute.
		GITHUB_APP_WEBHOOK_SECRET: z.string().min(1).optional(),
	},
	// Real data source for validation.
	runtimeEnv: process.env,
	// Escape hatch for tests/local scripts. Avoid in production.
	skipValidation: !!process.env.SKIP_ENV_VALIDATION,
	// Treat empty strings as missing values.
	emptyStringAsUndefined: true,
});
