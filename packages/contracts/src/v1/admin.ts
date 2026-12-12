/**
 * Defines admin payloads for API handlers and the admin app.
 * Uses Zod and feature contracts to validate input and responses.
 */
import { z } from "zod";
import {
	paginatedResultSchema,
	paginationQuerySchema,
} from "../http/pagination";
import { appBuildSchema, appSuspensionSchema } from "../v2/app-publish";
import { cloudBackendStatusSchema } from "../v2/cloud";
import { suspendedReasonCodes } from "../v2/publish";
import {
	billingIntervalSchema,
	billingPlanIdSchema,
	manualPaymentMethodSchema,
	manualSubscriptionRequestSchema,
	manualSubscriptionRequestStatusSchema,
	OPEN_MANUAL_REQUEST_STATUSES,
	preferredPaymentMethodSchema,
	starterPassSourceSchema,
	topupReceiptProviderSchema,
} from "./billing";
import {
	creditBalanceResponseSchema,
	creditBucketSchema,
	creditKindSchema,
} from "./credits";
import {
	deploymentSlugSchema,
	deploymentStatusSchema,
	deploymentUiStateSchema,
} from "./deployments";
import {
	countryIsoCodeSchema,
	type DialCountryIso,
	dialCountryIsoCodes,
} from "./dial-codes";
import { domainStatusSchema } from "./domains";
import { leadScrapeAttemptSchema } from "./lead-scrapes";
import { leadSchema } from "./leads";
import {
	marketingAssetStatusSchema,
	marketingAssetTypeSchema,
} from "./marketing-assets";
import { pageAttemptStatusSchema, pageVersionListItemSchema } from "./pages";
import { projectAssetSourceSchema } from "./project-assets";
import { dzdPerUsdRateSchema } from "./settings";
import { isoDateTimeSchema, uuidSchema } from "./shared/primitives";
import { workspaceKindSchema } from "./shared/project-access";
import { projectEngineSchema } from "./shared/project-engine";
import { workspaceRoleNames } from "./workspaces";

// Admin contracts (consumed by apps/admin only). Every route below sits behind
// the AdminGuard: non-staff sessions get 404; staff permissions are enforced
// per docs/api-security.md.

// Other admin contract files reuse this CSV enum parser.
export function optionalCsvEnum<
	const Values extends readonly [string, ...string[]],
>(values: Values) {
	return z
		.string()
		.optional()
		.transform((value) => {
			if (value === undefined) {
				return undefined;
			}

			const uniqueValues = [
				...new Set(
					value
						.split(",")
						.map((item) => item.trim())
						.filter((item) => item.length > 0),
				),
			];

			return uniqueValues.length > 0 ? uniqueValues : undefined;
		})
		.pipe(z.array(z.enum(values)).nonempty().optional());
}

// Platform roles stored in user.role (ascending privilege). Better Auth may
// persist several comma-joined ("user,admin") — never compare with ===.
export const adminUserRoles = ["user", "support", "admin"] as const;

export const adminUserRoleSchema = z.enum(adminUserRoles);

export type AdminUserRole = z.infer<typeof adminUserRoleSchema>;

// Roles that may sign in to the admin dashboard.
export const staffRoles = [
	"support",
	"admin",
] as const satisfies readonly AdminUserRole[];

export type StaffRole = (typeof staffRoles)[number];

export function parseStoredRoles(role: string | null | undefined): string[] {
	return (role ?? "")
		.split(",")
		.map((value) => value.trim().toLowerCase())
		.filter((value) => value.length > 0);
}

/**
 * Admin check for the stored `user.role` string.
 *
 * Better Auth persists multiple roles comma-joined ("user,admin"), so an exact
 * `role === "admin"` comparison would silently miss a real admin.
 */
export function isAdminRole(role: string | null | undefined): boolean {
	return parseStoredRoles(role).includes("admin");
}

export function isStaffRole(role: string | null | undefined): boolean {
	return parseStoredRoles(role).some((value) =>
		staffRoles.includes(value as StaffRole),
	);
}

/** Highest-privilege contract role in a stored value: admin > support > user. */
export function normalizeStoredRole(
	role: string | null | undefined,
): AdminUserRole {
	const roles = parseStoredRoles(role);
	if (roles.includes("admin")) return "admin";
	if (roles.includes("support")) return "support";
	return "user";
}

// Dashboard views available for per-user support grants. This list is kept in
// contracts so API payloads can be validated without importing @wandit/auth.
// A server matrix spec pins it to Object.keys(adminStatement).
export const adminViewValues = [
	"overview",
	"users",
	"organizations",
	"billing",
	"credits",
	"publications",
	"feedback",
	"affiliates",
	"links",
	"costs",
	"academy",
	"analytics",
	"conversations",
	"settings",
] as const;

export const adminViewSchema = z.enum(adminViewValues);

export type AdminView = z.infer<typeof adminViewSchema>;

// "free" is derived (no entitled subscription row), not stored.
export const adminUserPlans = ["free", "starter", "pro", "business"] as const;

export const adminUserPlanSchema = z.enum(adminUserPlans);

export type AdminUserPlan = z.infer<typeof adminUserPlanSchema>;

export const adminUserFreeCreditsStates = ["consumed", "available"] as const;

export const adminUserCountryFilters = [
	...dialCountryIsoCodes,
	"unknown",
] as const;

export type AdminUserCountryFilter = DialCountryIso | "unknown";

/** The live Starter pass of one pool (a row of `starter_passes` with no `revoked_at`). */
export const adminStarterPassSchema = z.object({
	source: starterPassSourceSchema,
	createdAt: isoDateTimeSchema,
	// The staff account that granted it. Null for a pass from a payment or from the grandfather backfill.
	grantedByUserId: z.string().nullable(),
	// The note of the staff grant, or of the dev seed. Null for a pass from a payment.
	note: z.string().nullable(),
});

export type AdminStarterPass = z.infer<typeof adminStarterPassSchema>;

/** Body of the admin Starter pass grant and revoke routes. The note goes to the audit log and the pass row. */
export const adminStarterPassBodySchema = z.object({
	note: z.string().trim().min(3).max(500),
});

export type AdminStarterPassBody = z.infer<typeof adminStarterPassBodySchema>;

/** Answer of the admin Starter pass grant and revoke routes: the live pass after the call, null after a revoke. */
export const adminStarterPassResponseSchema = z.object({
	starterPass: adminStarterPassSchema.nullable(),
});

export type AdminStarterPassResponse = z.infer<
	typeof adminStarterPassResponseSchema
>;

export const adminUserSummarySchema = z.object({
	id: z.string(),
	name: z.string(),
	email: z.email(),
	phone: z.string().nullable(),
	countryCode: countryIsoCodeSchema.nullable(),
	emailVerified: z.boolean(),
	image: z.string().nullable(),
	role: adminUserRoleSchema,
	banned: z.boolean(),
	createdAt: isoDateTimeSchema,
	// Last authenticated request, refreshed at most every few minutes; null when
	// the user has never been seen since the column was introduced.
	lastSeenAt: isoDateTimeSchema.nullable(),
	plan: adminUserPlanSchema,
	// True when the personal pool has a top-up or had a subscription (the
	// paid-owner rule of billing). "plan: free" with this true means a past payer.
	isPaidOwner: z.boolean(),
	// Live Starter pass of the personal pool. Null when it has none. Optional: an older API omits it.
	starterPass: adminStarterPassSchema.nullable().optional(),
	// Decimal credits (server divides internal centi-credits by 100).
	creditsBalance: z.number(),
	creditsConsumed: z.number().nonnegative(),
	projectsCount: z.int(),
});

export type AdminUserSummary = z.infer<typeof adminUserSummarySchema>;

export const adminListUsersSorts = [
	"newest",
	"oldest",
	"name",
	"email",
	"most_projects",
	"most_credits",
	"most_consumed",
	"recently_seen",
] as const;

export const adminListUsersSortSchema = z.enum(adminListUsersSorts);

export type AdminListUsersSort = z.infer<typeof adminListUsersSortSchema>;

export const adminUserStatuses = ["active", "banned"] as const;

export const adminUserStatusSchema = z.enum(adminUserStatuses);

export type AdminUserStatus = z.infer<typeof adminUserStatusSchema>;

export const adminUserVerificationStatuses = [
	"verified",
	"unverified",
] as const;

export const adminUserVerificationStatusSchema = z.enum(
	adminUserVerificationStatuses,
);

export type AdminUserVerificationStatus = z.infer<
	typeof adminUserVerificationStatusSchema
>;

// Publication reach, one exclusive state per user: "custom_domain" = at least
// one live custom domain on a published project; "subdomain" = published but
// only on {slug}.wandit sites-domain hosts; "unpublished" = no live site.
export const adminUserPublicationStates = [
	"unpublished",
	"subdomain",
	"custom_domain",
] as const;

export const adminUserPublicationStateSchema = z.enum(
	adminUserPublicationStates,
);

export type AdminUserPublicationState = z.infer<
	typeof adminUserPublicationStateSchema
>;

export const adminListUsersQuerySchema = paginationQuerySchema
	.extend({
		q: z.string().trim().min(1).max(200).optional(),
		sort: adminListUsersSortSchema.default("newest"),
		plan: optionalCsvEnum(adminUserPlans),
		role: optionalCsvEnum(adminUserRoles),
		status: optionalCsvEnum(adminUserStatuses),
		verified: optionalCsvEnum(adminUserVerificationStatuses),
		published: optionalCsvEnum(adminUserPublicationStates),
		freeCredits: optionalCsvEnum(adminUserFreeCreditsStates),
		country: optionalCsvEnum(adminUserCountryFilters),
		// Net credits-consumed range in decimal credits (the server compares
		// x100 against centi-credit sums). Both bounds are inclusive; an
		// omitted max means unbounded. Query params arrive as strings — coerce.
		creditsUsedMin: z.coerce.number().nonnegative().optional(),
		creditsUsedMax: z.coerce.number().nonnegative().optional(),
	})
	.refine(
		(query) =>
			query.creditsUsedMin === undefined ||
			query.creditsUsedMax === undefined ||
			query.creditsUsedMin <= query.creditsUsedMax,
		{
			message: "creditsUsedMin must be less than or equal to creditsUsedMax",
			path: ["creditsUsedMin"],
		},
	);

export type AdminListUsersQuery = z.infer<typeof adminListUsersQuerySchema>;

export const adminListUsersResponseSchema = paginatedResultSchema(
	adminUserSummarySchema,
);

export type AdminListUsersResponse = z.infer<
	typeof adminListUsersResponseSchema
>;

export const adminUserSubscriptionSchema = z.object({
	id: uuidSchema,
	// "stripe" | "manual" — manual rows are admin-granted offline subscriptions
	// (cash / wire); they have no portal, no Stripe object, and never auto-renew.
	provider: z.string(),
	plan: billingPlanIdSchema,
	status: z.string(),
	interval: z.enum(["month", "year"]),
	// Purchased credit tier of the current price (credits refilled per month).
	// Plain positive int rather than creditTierSchema so legacy or hand-migrated
	// prices outside the current catalog still render in the admin.
	tierCredits: z.int().positive(),
	// Scheduled period-end downgrade target, when one is pending.
	pendingTierCredits: z.int().positive().nullable(),
	currentPeriodEnd: isoDateTimeSchema.nullable(),
	cancelAtPeriodEnd: z.boolean(),
});

export type AdminUserSubscription = z.infer<typeof adminUserSubscriptionSchema>;

export const adminUserProjectSchema = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: isoDateTimeSchema,
});

export type AdminUserProject = z.infer<typeof adminUserProjectSchema>;

export const adminUserProjectsSorts = ["newest", "oldest"] as const;

export const adminUserProjectsSortSchema = z.enum(adminUserProjectsSorts);

export type AdminUserProjectsSort = z.infer<typeof adminUserProjectsSortSchema>;

export const adminUserProjectsQuerySchema = paginationQuerySchema.extend({
	sort: adminUserProjectsSortSchema.default("newest"),
});

export type AdminUserProjectsQuery = z.infer<
	typeof adminUserProjectsQuerySchema
>;

export const adminUserProjectsResponseSchema = paginatedResultSchema(
	adminUserProjectSchema,
);

export type AdminUserProjectsResponse = z.infer<
	typeof adminUserProjectsResponseSchema
>;

/**
 * Where an admin provider cost figure comes from.
 * measured: a vendor reported the charge. Sources: the gateway reconciliation, the call evidence,
 * a gateway cost on each proxy row of a V2 turn, or a refund with provider cost.
 * contract: the price table or the settle-time cost, for example a proxy row that the table priced.
 * estimate: the reservation estimate, or a settle that had no known cost.
 */
export const adminAiCostProvenances = [
	"measured",
	"contract",
	"estimate",
] as const;

export const adminAiCostProvenanceSchema = z.enum(adminAiCostProvenances);

export type AdminAiCostProvenance = z.infer<typeof adminAiCostProvenanceSchema>;

export const adminCreditLedgerEntrySchema = z.object({
	id: uuidSchema,
	// Decimal credits; settle deltas can be fractional (e.g. -0.37).
	delta: z.number(),
	kind: creditKindSchema,
	bucket: creditBucketSchema,
	meta: z.record(z.string(), z.unknown()).nullable(),
	createdAt: isoDateTimeSchema,
	// Provider cost data, joined from the ai_usage_events row that meta.usageEventId names.
	// aiModel and aiProvider are null on rows with no metered operation (grants, top-ups).
	aiModel: z.string().nullable(),
	aiProvider: z.string().nullable(),
	// Provider cost of the whole operation in USD micros, so the reserve row and the settle row show one figure.
	// Set only on consume rows. Order: for a V2 turn, the larger of its proxy row sum (gateway cost first) and its reconciled cost; else the reconciled cost,
	// the settle snapshot cost, then the estimate. A refunded event reads the evidence cost first.
	// A reconciled 0 of a settle with no known cost counts as unknown.
	aiCostUsdMicros: z.int().nullable(),
	// Where aiCostUsdMicros comes from (see adminAiCostProvenances). Null with aiCostUsdMicros.
	aiCostProvenance: adminAiCostProvenanceSchema.nullable(),
});

export type AdminCreditLedgerEntry = z.infer<
	typeof adminCreditLedgerEntrySchema
>;

/** Answer of GET adminRoutes.userCreditLedger: one page of the personal pool ledger of a user, newest first. */
export const adminUserCreditLedgerResponseSchema = paginatedResultSchema(
	adminCreditLedgerEntrySchema,
);

export type AdminUserCreditLedgerResponse = z.infer<
	typeof adminUserCreditLedgerResponseSchema
>;

// Team workspaces the user belongs to (teams-workspaces.md §10).
export const adminUserWorkspaceSchema = z.object({
	organizationId: z.string(),
	name: z.string(),
	slug: z.string(),
	// Comma-joined multi-role string as Better Auth stores it.
	role: z.string(),
	joinedAt: isoDateTimeSchema,
});

export type AdminUserWorkspace = z.infer<typeof adminUserWorkspaceSchema>;

// Provider cost of an owner pool (personal or team), summed over its ai_usage_events.
// It counts the pool that pays, not the user who acted. Each event uses the cost order of aiCostUsdMicros.
export const adminAiSpendSchema = z.object({
	// Sum of the provider cost in USD micros.
	totalCostUsdMicros: z.int(),
	// Number of usage events in the sum.
	meteredOperations: z.int(),
});

export type AdminAiSpend = z.infer<typeof adminAiSpendSchema>;

export const adminUserDetailSchema = adminUserSummarySchema.extend({
	updatedAt: isoDateTimeSchema,
	banReason: z.string().nullable(),
	// Stored support grant. Null means no row (and therefore default views), or
	// that the target is not a support account.
	adminViews: adminViewSchema.array().nullable(),
	subscription: adminUserSubscriptionSchema.nullable(),
	projects: z.array(adminUserProjectSchema),
	// The credit ledger is not here: the tab reads pages from adminRoutes.userCreditLedger.
	workspaces: z.array(adminUserWorkspaceSchema),
	aiSpend: adminAiSpendSchema,
});

export type AdminUserDetail = z.infer<typeof adminUserDetailSchema>;

export const adminUserPagesSorts = [
	"newest",
	"oldest",
	"recently_updated",
] as const;

export const adminUserPagesSortSchema = z.enum(adminUserPagesSorts);

export type AdminUserPagesSort = z.infer<typeof adminUserPagesSortSchema>;

export const adminUserPagesQuerySchema = paginationQuerySchema.extend({
	sort: adminUserPagesSortSchema.default("recently_updated"),
});

export type AdminUserPagesQuery = z.infer<typeof adminUserPagesQuerySchema>;

export const adminUserPageSchema = z.object({
	project: z.object({
		id: uuidSchema,
		name: z.string(),
		organizationId: z.string().nullable(),
		previewImageUrl: z.string().nullable(),
		createdAt: isoDateTimeSchema,
		updatedAt: isoDateTimeSchema,
	}),
	page: z.object({
		activeVersion: z
			.object({
				id: uuidSchema,
				number: z.int(),
				createdAt: isoDateTimeSchema,
			})
			.nullable(),
		latestGeneration: z
			.object({
				status: pageAttemptStatusSchema,
				createdAt: isoDateTimeSchema,
				completedAt: isoDateTimeSchema.nullable(),
			})
			.nullable(),
	}),
	deployment: z.object({
		published: z.boolean(),
		latestStatus: deploymentStatusSchema.nullable(),
		slug: z.string().nullable(),
		liveUrl: z.url().nullable(),
		publicUrl: z.url().nullable(),
		publishedAt: isoDateTimeSchema.nullable(),
	}),
	primaryDomain: z
		.object({
			name: z.string(),
			status: domainStatusSchema,
		})
		.nullable(),
});

export type AdminUserPage = z.infer<typeof adminUserPageSchema>;

export const adminUserPagesResponseSchema =
	paginatedResultSchema(adminUserPageSchema);

export type AdminUserPagesResponse = z.infer<
	typeof adminUserPagesResponseSchema
>;

// Platform-wide publish log. Every row is a deployment that actually went
// live at some point: "active" is live now, "superseded" was replaced by a
// newer publish, "unpublished" was taken down. Pending/failed attempts are
// excluded at the query level.
export const adminPublicationStatuses = [
	"active",
	"superseded",
	"unpublished",
] as const;

export const adminPublicationStatusSchema = z.enum(adminPublicationStatuses);

export type AdminPublicationStatus = z.infer<
	typeof adminPublicationStatusSchema
>;

/**
 * One row of the admin publish log, one row per deployment. The project
 * fields, `suspension` too, repeat on every row of the project.
 */
export const adminPublicationSchema = z.object({
	// Deployment id — stable key for the log row.
	id: uuidSchema,
	status: adminPublicationStatusSchema,
	// "page" is a V1 page, "app" a V2 app. Only an app can be suspended.
	kind: z.enum(["page", "app"]),
	slug: z.string(),
	// Live links resolve only while the row is still the active deployment
	// (an unpublished slug can be re-claimed by another project), so both are
	// null for historical rows.
	liveUrl: z.url().nullable(),
	publicUrl: z.url().nullable(),
	publishedAt: isoDateTimeSchema,
	// The take-down state of the project, so every row of one project shows
	// it. Null while the project is not suspended.
	suspension: appSuspensionSchema.nullable(),
	project: z.object({
		id: uuidSchema,
		name: z.string(),
		organizationId: z.string().nullable(),
	}),
	user: z.object({
		id: z.string(),
		name: z.string(),
		// Plain string on purpose: the column is unconstrained text, and one
		// legacy address failing z.email() must not brick the whole log page
		// (the admin client parses responses fail-closed).
		email: z.string(),
		image: z.string().nullable(),
	}),
});

export type AdminPublication = z.infer<typeof adminPublicationSchema>;

/**
 * Body of `POST /api/v1/admin/publications/:projectId/suspend` (WANDIT-181).
 * A second suspend overwrites the reason and the note.
 */
export const adminSuspendPublicationInputSchema = z.object({
	reasonCode: z.enum(suspendedReasonCodes),
	// Free text for support, at most 500 characters. The app owner never sees it.
	note: z.string().trim().max(500).optional(),
});

export type AdminSuspendPublicationInput = z.infer<
	typeof adminSuspendPublicationInputSchema
>;

/** Answer of the suspend and unsuspend routes. `suspension` is null after an unsuspend. */
export const adminPublicationSuspensionResponseSchema = z.object({
	projectId: uuidSchema,
	suspension: appSuspensionSchema.nullable(),
});

export type AdminPublicationSuspensionResponse = z.infer<
	typeof adminPublicationSuspensionResponseSchema
>;

export const adminListPublicationsQuerySchema = paginationQuerySchema;

export type AdminListPublicationsQuery = z.infer<
	typeof adminListPublicationsQuerySchema
>;

export const adminListPublicationsResponseSchema = paginatedResultSchema(
	adminPublicationSchema,
);

export type AdminListPublicationsResponse = z.infer<
	typeof adminListPublicationsResponseSchema
>;

export const adminProjectVersionHtmlResponseSchema = z.object({
	html: z.string(),
});

export type AdminProjectVersionHtmlResponse = z.infer<
	typeof adminProjectVersionHtmlResponseSchema
>;

export const adminProjectVersionsQuerySchema = paginationQuerySchema.extend({
	pageSize: z.coerce.number().int().min(1).max(24).default(8),
});

export type AdminProjectVersionsQuery = z.infer<
	typeof adminProjectVersionsQuerySchema
>;

export const adminProjectVersionListItemSchema =
	pageVersionListItemSchema.extend({
		isActive: z.boolean(),
	});

export type AdminProjectVersionListItem = z.infer<
	typeof adminProjectVersionListItemSchema
>;

export const adminProjectVersionsResponseSchema = paginatedResultSchema(
	adminProjectVersionListItemSchema,
);

export type AdminProjectVersionsResponse = z.infer<
	typeof adminProjectVersionsResponseSchema
>;

export const adminProjectMetadataSchema = z.object({
	id: uuidSchema,
	name: z.string(),
	createdAt: isoDateTimeSchema,
	updatedAt: isoDateTimeSchema,
});

export type AdminProjectMetadata = z.infer<typeof adminProjectMetadataSchema>;

export const adminProjectOwnerSchema = z.object({
	id: z.string(),
	name: z.string(),
	email: z.email(),
});

export type AdminProjectOwner = z.infer<typeof adminProjectOwnerSchema>;

export const adminProjectAssetKinds = ["image", "video", "build-file"] as const;

export const adminProjectAssetKindSchema = z.enum(adminProjectAssetKinds);

export type AdminProjectAssetKind = z.infer<typeof adminProjectAssetKindSchema>;

export const adminProjectAssetSchema = z.object({
	id: z.string().min(1),
	kind: adminProjectAssetKindSchema,
	name: z.string().min(1),
	url: z.url(),
	mediaType: z.string().min(1),
	source: projectAssetSourceSchema,
	createdAt: isoDateTimeSchema.nullable(),
});

export type AdminProjectAsset = z.infer<typeof adminProjectAssetSchema>;

export const adminProjectWebsiteSchema = z.object({
	activeVersionNumber: z.int().positive().nullable(),
	versionsCount: z.int().nonnegative(),
	latestAttemptStatus: pageAttemptStatusSchema.nullable(),
	currentDeployment: z.object({
		status: deploymentUiStateSchema,
		slug: deploymentSlugSchema.nullable(),
		liveUrl: z.url().nullable(),
	}),
	deploymentHistoryCount: z.int().nonnegative(),
});

export type AdminProjectWebsite = z.infer<typeof adminProjectWebsiteSchema>;

export const adminProjectMarketingAssetSchema = z.object({
	id: uuidSchema,
	name: z.string().min(1),
	type: marketingAssetTypeSchema,
	status: marketingAssetStatusSchema,
	createdAt: isoDateTimeSchema,
});

export type AdminProjectMarketingAsset = z.infer<
	typeof adminProjectMarketingAssetSchema
>;

export const adminProjectLeadsSchema = z.object({
	recent: z.array(leadSchema),
	total: z.int().nonnegative(),
});

export type AdminProjectLeads = z.infer<typeof adminProjectLeadsSchema>;

export const adminProjectLeadScrapeExportsSchema = z.object({
	recent: z.array(leadScrapeAttemptSchema),
	total: z.int().nonnegative(),
});

export type AdminProjectLeadScrapeExports = z.infer<
	typeof adminProjectLeadScrapeExportsSchema
>;

export const adminProjectDomainSchema = z.object({
	id: uuidSchema,
	name: z.string().min(1),
	status: domainStatusSchema,
	primary: z.boolean(),
});

export type AdminProjectDomain = z.infer<typeof adminProjectDomainSchema>;

export const adminProjectSheetsIntegrationSchema = z.object({
	connected: z.boolean(),
	spreadsheetUrl: z.url().nullable(),
	lastSyncAt: isoDateTimeSchema.nullable(),
});

export type AdminProjectSheetsIntegration = z.infer<
	typeof adminProjectSheetsIntegrationSchema
>;

export const adminProjectDetailSchema = z.object({
	project: adminProjectMetadataSchema,
	owner: adminProjectOwnerSchema,
	assets: z.array(adminProjectAssetSchema),
	website: adminProjectWebsiteSchema,
	marketingAssets: z.array(adminProjectMarketingAssetSchema),
	leads: adminProjectLeadsSchema,
	leadScrapeExports: adminProjectLeadScrapeExportsSchema,
	domains: z.array(adminProjectDomainSchema),
	integrations: z.object({
		sheets: adminProjectSheetsIntegrationSchema,
	}),
});

export type AdminProjectDetail = z.infer<typeof adminProjectDetailSchema>;

/**
 * Answer of GET adminRoutes.projectInfrastructure: the vendor resources of one project.
 * The admin compares them with the Supabase and Cloudflare dashboards. It holds no key and no secret id.
 */
export const adminProjectInfrastructureSchema = z.object({
	engine: projectEngineSchema,
	// The hidden Supabase backend of a V2 app, from `app_backends`. Null when the project has none.
	backend: z
		.object({
			// Matches the `app_backend_provider` DB enum.
			provider: z.enum(["supabase"]),
			// Supabase project ref. Null while provisioning runs.
			ref: z.string().nullable(),
			// Supabase region, for example "eu-west-3".
			region: z.string(),
			status: cloudBackendStatusSchema.exclude(["none"]),
			createdAt: isoDateTimeSchema,
			// When the idle pause or the sweep paused the project.
			pausedAt: isoDateTimeSchema.nullable(),
			// Last activity that the pause sweep reads.
			lastActiveAt: isoDateTimeSchema.nullable(),
			// When the teardown started.
			deletingAt: isoDateTimeSchema.nullable(),
			// Trigger.dev run id of the provision task.
			triggerRunId: z.string().nullable(),
		})
		.nullable(),
	// Cloudflare Workers for Platforms script name, appWorkerName(projectId). Null for a V1 page.
	workerScriptName: z.string().nullable(),
	// The newest publish builds from `app_builds`, newest first. Empty for a V1 page.
	builds: z.array(
		appBuildSchema
			.pick({
				id: true,
				status: true,
				commitSha: true,
				createdAt: true,
				completedAt: true,
			})
			.extend({
				// Total bytes of the build output. Null until the build writes it.
				bytes: z.int().nonnegative().nullable(),
				// Files in the build output. Null until the build writes it.
				fileCount: z.int().nonnegative().nullable(),
				// Trigger.dev run id of the `publish-app` task.
				triggerRunId: z.string().nullable(),
			}),
	),
});

export type AdminProjectInfrastructure = z.infer<
	typeof adminProjectInfrastructureSchema
>;

export const adminGrantCreditsInputSchema = z.object({
	// Decimal credits in 0.01 steps; the server multiplies x100 (Math.round)
	// exactly once before writing centi-credits to the ledger.
	amount: z.number().positive().multipleOf(0.01).max(1_000_000),
	reason: z.string().trim().min(1).max(500).optional(),
	// Client-minted per-submission id. Required, not optional: it becomes the
	// credit ledger idempotency key, so a retried or double-submitted grant
	// must not credit twice.
	requestId: uuidSchema,
});

export type AdminGrantCreditsInput = z.infer<
	typeof adminGrantCreditsInputSchema
>;

/**
 * One manual credit grant in the admin grant log.
 * Built from a `credit_ledger` row with `meta.reason = "admin_grant"`.
 */
export const adminCreditGrantSchema = z.object({
	/** Id of the `credit_ledger` row. */
	id: uuidSchema,
	createdAt: isoDateTimeSchema,
	/** Decimal credits added to the promo bucket, always above zero. The ledger stores centi-credits. */
	amount: z.number().positive(),
	/** The note the staff member typed in the grant dialog. */
	note: z.string().nullable(),
	/** The staff account from `meta.grantedBy`. Null when meta.grantedBy is missing or that user row is gone. */
	grantedBy: z
		.object({
			id: z.string(),
			name: z.string(),
			// Plain string: the column is unconstrained text (see the publications log).
			email: z.string(),
			/** Current role of the account, not the role at grant time. */
			role: adminUserRoleSchema,
		})
		.nullable(),
	/** The account that received the credits: a personal wallet or an org pool. */
	recipient: z.discriminatedUnion("kind", [
		z.object({
			kind: z.literal("user"),
			id: z.string(),
			name: z.string(),
			email: z.string(),
		}),
		z.object({
			kind: z.literal("organization"),
			id: z.string(),
			name: z.string(),
		}),
	]),
});

/** One row of the grant log. `recipient.kind` is "user" for a personal wallet and "organization" for an org pool. */
export type AdminCreditGrant = z.infer<typeof adminCreditGrantSchema>;

/** Page and page size for `GET /api/v1/admin/credit-grants`, newest grant first. */
export const adminListCreditGrantsQuerySchema = paginationQuerySchema;

/** Page is 1-based. Page size is 1 to 100, 20 when absent. */
export type AdminListCreditGrantsQuery = z.infer<
	typeof adminListCreditGrantsQuerySchema
>;

/** Response of GET /api/v1/admin/credit-grants. `total` counts every manual grant, not only this page. */
export const adminListCreditGrantsResponseSchema = paginatedResultSchema(
	adminCreditGrantSchema,
);

/** One page of the grant log, parsed by the admin app. */
export type AdminListCreditGrantsResponse = z.infer<
	typeof adminListCreditGrantsResponseSchema
>;

export const adminSetRoleInputSchema = z
	.object({
		role: adminUserRoleSchema,
		views: adminViewSchema.array().min(1).optional(),
	})
	.refine((input) => input.role === "support" || input.views === undefined, {
		message: "Admin views are only allowed for support accounts",
		path: ["views"],
	});

export type AdminSetRoleInput = z.infer<typeof adminSetRoleInputSchema>;

export const adminSetAdminViewsInputSchema = z.object({
	views: adminViewSchema.array().min(1),
});

export type AdminSetAdminViewsInput = z.infer<
	typeof adminSetAdminViewsInputSchema
>;

export const adminMyPermissionsResponseSchema = z.object({
	role: adminUserRoleSchema,
	views: adminViewSchema.array(),
	permissions: z.record(z.string(), z.array(z.string())),
});

export type AdminMyPermissionsResponse = z.infer<
	typeof adminMyPermissionsResponseSchema
>;

export const adminSetBannedInputSchema = z.object({
	banned: z.boolean(),
	reason: z.string().trim().min(1).max(500).optional(),
});

export type AdminSetBannedInput = z.infer<typeof adminSetBannedInputSchema>;

// --- Organizations (teams/workspaces, teams-workspaces.md §10) ---

// All workspace roles, also `viewer`. The server refuses `owner` for another member of a personal workspace.
export const adminWorkspaceRoles = workspaceRoleNames;

export const adminWorkspaceRoleSchema = z.enum(adminWorkspaceRoles);

export type AdminWorkspaceRole = z.infer<typeof adminWorkspaceRoleSchema>;

export const adminOrganizationSummarySchema = z.object({
	id: z.string(),
	name: z.string(),
	slug: z.string(),
	logo: z.string().nullable(),
	createdAt: isoDateTimeSchema,
	membersCount: z.int(),
	projectsCount: z.int(),
	plan: adminUserPlanSchema,
	// Decimal credits (server divides internal centi-credits by 100).
	creditsBalance: z.number(),
	// True for a user's personal workspace (`personal_owner_user_id` is set).
	// The list shows a "Personal" badge. Optional: an older API omits it.
	isPersonal: z.boolean().optional(),
});

export type AdminOrganizationSummary = z.infer<
	typeof adminOrganizationSummarySchema
>;

export const adminListOrganizationsSorts = [
	"newest",
	"oldest",
	"name",
] as const;

export const adminListOrganizationsQuerySchema = paginationQuerySchema.extend({
	q: z.string().trim().min(1).max(200).optional(),
	sort: z.enum(adminListOrganizationsSorts).default("newest"),
	// Team workspaces by default. Every user has a personal workspace, so
	// personal ones show only on demand.
	kind: workspaceKindSchema.default("team"),
});

export type AdminListOrganizationsQuery = z.infer<
	typeof adminListOrganizationsQuerySchema
>;

export const adminListOrganizationsResponseSchema = paginatedResultSchema(
	adminOrganizationSummarySchema,
);

export type AdminListOrganizationsResponse = z.infer<
	typeof adminListOrganizationsResponseSchema
>;

export const adminOrganizationMemberSchema = z.object({
	userId: z.string(),
	name: z.string(),
	email: z.email(),
	image: z.string().nullable(),
	// Comma-joined multi-role string as Better Auth stores it; check membership
	// with the role helpers, never string equality.
	role: z.string(),
	joinedAt: isoDateTimeSchema,
	// Whole credits (limits are configured whole; stored x100 internally).
	monthlyCreditLimit: z.int().nullable(),
	// Decimal credits — member consumption is fractional under pricing v4.
	spentThisMonth: z.number(),
});

export type AdminOrganizationMember = z.infer<
	typeof adminOrganizationMemberSchema
>;

export const adminOrganizationSubscriptionSchema =
	adminUserSubscriptionSchema.extend({
		tierCredits: z.int(),
		// Purchase provenance: the owner whose checkout created the subscription.
		purchasedByUserId: z.string().nullable(),
	});

export type AdminOrganizationSubscription = z.infer<
	typeof adminOrganizationSubscriptionSchema
>;

export const adminOrganizationLedgerEntrySchema =
	adminCreditLedgerEntrySchema.extend({
		// Acting member on consumption rows; null on pool-owned rows (grants,
		// plan holds) — the pool paid, no single member acted.
		actorUserId: z.string().nullable(),
		actorName: z.string().nullable(),
	});

export type AdminOrganizationLedgerEntry = z.infer<
	typeof adminOrganizationLedgerEntrySchema
>;

export const adminOrganizationDetailSchema =
	adminOrganizationSummarySchema.extend({
		members: z.array(adminOrganizationMemberSchema),
		pendingInvitationsCount: z.int(),
		subscription: adminOrganizationSubscriptionSchema.nullable(),
		balance: creditBalanceResponseSchema,
		creditLedger: z.array(adminOrganizationLedgerEntrySchema),
		aiSpend: adminAiSpendSchema,
		// Whole credits (configured whole; stored x100 internally).
		defaultMemberMonthlyCreditLimit: z.int().nullable(),
		// Affiliate policy snapshot from the org's Stripe customer; null until
		// the first checkout creates that customer.
		attributionUserId: z.string().nullable(),
		// The only user who may hold `owner` in a personal workspace; null for a team.
		// Staff can give `owner` back to this user. Optional: an older API omits it.
		personalOwnerUserId: z.string().nullable().optional(),
		// The pool that pays has a top-up or had a subscription (spec section 6).
		// A personal workspace reads the personal pool of its owner.
		isPaidOwner: z.boolean(),
		// Live Starter pass of the pool that pays. Null when it has none. Optional: an older API omits it.
		starterPass: adminStarterPassSchema.nullable().optional(),
	});

export type AdminOrganizationDetail = z.infer<
	typeof adminOrganizationDetailSchema
>;

// Direct member-row write — the zero-owner repair tool (§1.1/§10). Deliberately
// unguarded against demoting the last owner: repairing broken states needs the
// unrestricted write; the service logs a warning when an org ends up ownerless.
export const adminSetMemberRoleInputSchema = z.object({
	role: adminWorkspaceRoleSchema,
});

export type AdminSetMemberRoleInput = z.infer<
	typeof adminSetMemberRoleInputSchema
>;

export const adminSignupStatsRanges = ["7d", "30d", "90d"] as const;

export const adminSignupStatsQuerySchema = z.object({
	range: z.enum(adminSignupStatsRanges).default("30d"),
});

export type AdminSignupStatsQuery = z.infer<typeof adminSignupStatsQuerySchema>;

// One point per UTC day, zero-filled so empty days still chart.
export const adminSignupPointSchema = z.object({
	date: z.iso.date(),
	count: z.int(),
});

export type AdminSignupPoint = z.infer<typeof adminSignupPointSchema>;

export const adminSignupStatsSchema = z.object({
	range: z.enum(adminSignupStatsRanges),
	total: z.int(),
	totalUsers: z.int(),
	points: z.array(adminSignupPointSchema),
});

export type AdminSignupStats = z.infer<typeof adminSignupStatsSchema>;

// --- Dashboard overview ---

export const adminOverviewRanges = [
	"7d",
	"30d",
	"90d",
	"180d",
	"365d",
	"custom",
] as const;

export const adminOverviewRangeSchema = z.enum(adminOverviewRanges);

export type AdminOverviewRange = z.infer<typeof adminOverviewRangeSchema>;

const ADMIN_OVERVIEW_MAX_INCLUSIVE_DATES = 731;
const MILLISECONDS_PER_DAY = 86_400_000;

export const adminOverviewQuerySchema = z
	.object({
		range: adminOverviewRangeSchema.default("30d"),
		from: z.iso.date().optional(),
		to: z.iso.date().optional(),
	})
	.superRefine((query, context) => {
		// Presets can include dates left over from a prior custom selection. The
		// server ignores those dates and resolves the preset from the snapshot time.
		if (query.range !== "custom") return;

		if (!query.from) {
			context.addIssue({
				code: "custom",
				message: "from is required when range is custom",
				path: ["from"],
			});
		}

		if (!query.to) {
			context.addIssue({
				code: "custom",
				message: "to is required when range is custom",
				path: ["to"],
			});
		}

		if (!query.from || !query.to) return;

		if (query.from > query.to) {
			context.addIssue({
				code: "custom",
				message: "to must be on or after from",
				path: ["to"],
			});
			return;
		}

		const todayUtc = new Date().toISOString().slice(0, 10);
		if (query.to > todayUtc) {
			context.addIssue({
				code: "custom",
				message: "to must not be after today",
				path: ["to"],
			});
		}

		const inclusiveDates =
			(Date.parse(`${query.to}T00:00:00.000Z`) -
				Date.parse(`${query.from}T00:00:00.000Z`)) /
				MILLISECONDS_PER_DAY +
			1;

		if (inclusiveDates > ADMIN_OVERVIEW_MAX_INCLUSIVE_DATES) {
			context.addIssue({
				code: "custom",
				message: `custom range must not exceed ${ADMIN_OVERVIEW_MAX_INCLUSIVE_DATES} dates`,
				path: ["to"],
			});
		}
	});

export type AdminOverviewQuery = z.infer<typeof adminOverviewQuerySchema>;

export const adminOverviewRevenueSummarySchema = z.object({
	reportingCurrency: z.literal("USD"),
	totalUsdMinor: z.int().nonnegative(),
	changePercent: z.number(),
});

export type AdminOverviewRevenueSummary = z.infer<
	typeof adminOverviewRevenueSummarySchema
>;

export const adminOverviewTotalsSchema = z.object({
	tokensUsed: z.int().nonnegative(),
	tokensChangePercent: z.number(),
	tokenCostUsdMinor: z.int().nonnegative(),
	websitesGenerated: z.int().nonnegative(),
	websitesChangePercent: z.number(),
	assetsGenerated: z.int().nonnegative(),
	imagesGenerated: z.int().nonnegative(),
	imagesChangePercent: z.number(),
	totalUsers: z.int().nonnegative(),
	signups: z.int().nonnegative(),
	signupsChangePercent: z.number(),
	activeUsers: z.int().nonnegative(),
	activationPercent: z.number().min(0).max(100),
	// Starter passes bought in the range (source stripe or slickpay). Grants and the backfill do not count.
	// Optional: an older API omits it.
	starterPassesInRange: z.int().nonnegative().optional(),
});

export type AdminOverviewTotals = z.infer<typeof adminOverviewTotalsSchema>;

export const adminOverviewGenerationSummarySchema = z.object({
	attempts: z.int().nonnegative(),
	successful: z.int().nonnegative(),
	failed: z.int().nonnegative(),
	successRatePercent: z.number().min(0).max(100),
	successRateChangePoints: z.number(),
	averageLatencyMs: z.int().nonnegative(),
	latencyChangePercent: z.number(),
});

export type AdminOverviewGenerationSummary = z.infer<
	typeof adminOverviewGenerationSummarySchema
>;

export const adminOverviewRevenuePointSchema = z.object({
	date: z.iso.date(),
	label: z.string(),
	totalUsdMinor: z.int().nonnegative(),
});

export type AdminOverviewRevenuePoint = z.infer<
	typeof adminOverviewRevenuePointSchema
>;

export const adminOverviewGrowthPointSchema = z.object({
	date: z.iso.date(),
	label: z.string(),
	signups: z.int().nonnegative(),
	websitesGenerated: z.int().nonnegative(),
});

export type AdminOverviewGrowthPoint = z.infer<
	typeof adminOverviewGrowthPointSchema
>;

export const adminOverviewGenerationPointSchema = z.object({
	date: z.iso.date(),
	label: z.string(),
	successful: z.int().nonnegative(),
	failed: z.int().nonnegative(),
});

export type AdminOverviewGenerationPoint = z.infer<
	typeof adminOverviewGenerationPointSchema
>;

export const adminOverviewModelUsageSchema = z.object({
	modelId: z.string().min(1),
	modelName: z.string().min(1),
	provider: z.string().min(1),
	tokensUsed: z.int().nonnegative(),
	usageSharePercent: z.number().min(0).max(100),
	costUsdMinor: z.int().nonnegative(),
});

export type AdminOverviewModelUsage = z.infer<
	typeof adminOverviewModelUsageSchema
>;

export const adminOverviewSignalKindSchema = z.enum([
	"payment",
	"page_generation_succeeded",
	"page_generation_failed",
	"lead",
]);

export type AdminOverviewSignalKind = z.infer<
	typeof adminOverviewSignalKindSchema
>;

export const adminOverviewSignalSchema = z.object({
	id: z.string().min(1),
	kind: adminOverviewSignalKindSchema,
	title: z.string().min(1),
	detail: z.string().min(1),
	occurredAt: isoDateTimeSchema,
});

export type AdminOverviewSignal = z.infer<typeof adminOverviewSignalSchema>;

export const adminOverviewHealthyTrialsSchema = z.object({
	count: z.int().nonnegative(),
});

export type AdminOverviewHealthyTrials = z.infer<
	typeof adminOverviewHealthyTrialsSchema
>;

export const adminOverviewSnapshotSchema = z.object({
	range: adminOverviewRangeSchema,
	rangeLabel: z.string().min(1),
	generatedAt: isoDateTimeSchema,
	periodStart: z.iso.date(),
	periodEnd: z.iso.date(),
	mrrMinor: z.int().nonnegative(),
	healthyTrials: adminOverviewHealthyTrialsSchema,
	revenue: adminOverviewRevenueSummarySchema,
	totals: adminOverviewTotalsSchema,
	generation: adminOverviewGenerationSummarySchema,
	revenueSeries: z.array(adminOverviewRevenuePointSchema),
	growthSeries: z.array(adminOverviewGrowthPointSchema),
	generationSeries: z.array(adminOverviewGenerationPointSchema),
	modelUsage: z.array(adminOverviewModelUsageSchema),
	recentSignals: z.array(adminOverviewSignalSchema).max(5),
});

export type AdminOverviewSnapshot = z.infer<typeof adminOverviewSnapshotSchema>;

export const adminWebhookReplayResponseSchema = z.object({
	accepted: z.literal(true),
	eventId: z.string().min(1),
});

export type AdminWebhookReplayResponse = z.infer<
	typeof adminWebhookReplayResponseSchema
>;

/**
 * One Stripe webhook event that is not processed: failed, or received or processing for too long.
 * The admin Billing ops card lists it with a Replay button.
 */
export const adminUnsettledWebhookEventSchema = z.object({
	// Stripe event id (evt_...).
	id: z.string().min(1),
	// Stripe event type, for example "checkout.session.completed".
	type: z.string().min(1),
	// Matches the `billing_webhook_status` DB enum.
	status: z.enum(["received", "processing", "processed", "failed", "skipped"]),
	// Number of processing attempts so far.
	attemptCount: z.int().nonnegative(),
	// Error text of the last failed attempt. Null when no attempt failed.
	error: z.string().nullable(),
	// When the retry sweep stopped trying. Null while the sweep still retries.
	deadLetteredAt: isoDateTimeSchema.nullable(),
	createdAt: isoDateTimeSchema,
	// Stripe id of data.object, for example cs_, in_, ch_, or du_. Null when the payload has none.
	objectId: z.string().nullable(),
	// metadata.userId of data.object. Null when the object has none.
	userId: z.string().nullable(),
});

export type AdminUnsettledWebhookEvent = z.infer<
	typeof adminUnsettledWebhookEventSchema
>;

/** Answer of GET adminRoutes.unsettledWebhooks: the newest 50 unsettled events, newest first. */
export const adminUnsettledWebhookEventsResponseSchema = z.object({
	events: z.array(adminUnsettledWebhookEventSchema).max(50),
});

export type AdminUnsettledWebhookEventsResponse = z.infer<
	typeof adminUnsettledWebhookEventsResponseSchema
>;

// ---------------------------------------------------------------------------
// Offline / manual billing (admin side).
//
// Requests arrive from the web top-up dialog ("pay by cash / transfer"). The
// admin calls the contact, then either rejects the request or records a
// top-up (which writes a receipt and approves the request). Manual
// subscriptions from before pricing v8 stay readable for history.
// ---------------------------------------------------------------------------

export const adminManualBillingUserSchema = z.object({
	id: z.string(),
	name: z.string(),
	email: z.string(),
	image: z.string().nullable(),
});

export type AdminManualBillingUser = z.infer<
	typeof adminManualBillingUserSchema
>;

export const adminManualBillingOrganizationSchema = z.object({
	id: z.string(),
	name: z.string(),
	slug: z.string(),
});

export type AdminManualBillingOrganization = z.infer<
	typeof adminManualBillingOrganizationSchema
>;

/** The owner's live subscription at read time (any provider), for context. */
export const adminManualCurrentSubscriptionSchema = z.object({
	id: uuidSchema,
	provider: z.string(),
	plan: billingPlanIdSchema,
	status: z.string(),
	tierCredits: z.int().positive(),
	interval: billingIntervalSchema,
	currentPeriodEnd: isoDateTimeSchema,
	cancelAtPeriodEnd: z.boolean(),
});

export type AdminManualCurrentSubscription = z.infer<
	typeof adminManualCurrentSubscriptionSchema
>;

export const adminManualRequestSchema = manualSubscriptionRequestSchema.extend({
	user: adminManualBillingUserSchema,
	organization: adminManualBillingOrganizationSchema.nullable(),
	adminNotes: z.string().nullable(),
	handledBy: adminManualBillingUserSchema.nullable(),
	currentSubscription: adminManualCurrentSubscriptionSchema.nullable(),
});

export type AdminManualRequest = z.infer<typeof adminManualRequestSchema>;

export const adminManualRequestStatusFilters = [
	"open",
	"all",
	...manualSubscriptionRequestStatusSchema.options,
] as const;

export const adminManualRequestStatusFilterSchema = z.enum(
	adminManualRequestStatusFilters,
);

export type AdminManualRequestStatusFilter = z.infer<
	typeof adminManualRequestStatusFilterSchema
>;

export const adminListManualRequestsQuerySchema = paginationQuerySchema.extend({
	status: adminManualRequestStatusFilterSchema.default("open"),
	// Matches name, email, phone, company.
	q: z.string().trim().max(200).optional(),
});

export type AdminListManualRequestsQuery = z.infer<
	typeof adminListManualRequestsQuerySchema
>;

export const adminListManualRequestsResponseSchema = paginatedResultSchema(
	adminManualRequestSchema,
);

export type AdminListManualRequestsResponse = z.infer<
	typeof adminListManualRequestsResponseSchema
>;

// PATCH accepts OPEN statuses, rejection, cancellation, and note edits.
// Approval goes through "Record top-up" (adminRoutes.topupReceipts) with a requestId.
export const adminUpdateManualRequestBodySchema = z
	.object({
		status: z
			.enum([...OPEN_MANUAL_REQUEST_STATUSES, "rejected", "canceled"])
			.optional(),
		adminNotes: z.string().trim().max(2000).nullable().optional(),
	})
	.refine(
		(body) => body.status !== undefined || body.adminNotes !== undefined,
		{ message: "At least one field must be provided" },
	);

export type AdminUpdateManualRequestBody = z.infer<
	typeof adminUpdateManualRequestBodySchema
>;

export const adminManualPaymentSchema = z.object({
	id: uuidSchema,
	kind: z.enum(["initial", "renewal"]),
	method: manualPaymentMethodSchema,
	amountMinor: z.int(),
	currency: z.string(),
	reference: z.string().nullable(),
	note: z.string().nullable(),
	periodStart: isoDateTimeSchema,
	periodEnd: isoDateTimeSchema,
	recordedBy: adminManualBillingUserSchema.nullable(),
	createdAt: isoDateTimeSchema,
});

export type AdminManualPayment = z.infer<typeof adminManualPaymentSchema>;

export const adminManualSubscriptionSchema = z.object({
	id: uuidSchema,
	provider: z.string(),
	status: z.string(),
	// True while the status is entitled, including the collection window.
	entitled: z.boolean(),
	inGrace: z.boolean(),
	plan: billingPlanIdSchema,
	tierCredits: z.int().positive(),
	interval: billingIntervalSchema,
	priceLookupKey: z.string(),
	currentPeriodStart: isoDateTimeSchema,
	currentPeriodEnd: isoDateTimeSchema,
	// Effective end: currentPeriodEnd + grace days.
	accessEndsAt: isoDateTimeSchema,
	cancelAtPeriodEnd: z.boolean(),
	user: adminManualBillingUserSchema,
	organization: adminManualBillingOrganizationSchema.nullable(),
	paymentsCount: z.int().min(0),
	lastPaymentAt: isoDateTimeSchema.nullable(),
	createdAt: isoDateTimeSchema,
	updatedAt: isoDateTimeSchema,
});

export type AdminManualSubscription = z.infer<
	typeof adminManualSubscriptionSchema
>;

export const adminManualSubscriptionDetailSchema =
	adminManualSubscriptionSchema.extend({
		payments: z.array(adminManualPaymentSchema),
		request: manualSubscriptionRequestSchema.nullable(),
	});

export type AdminManualSubscriptionDetail = z.infer<
	typeof adminManualSubscriptionDetailSchema
>;

export const adminManualSubscriptionStatusFilters = [
	"active",
	"ended",
	"all",
] as const;

export const adminManualSubscriptionStatusFilterSchema = z.enum(
	adminManualSubscriptionStatusFilters,
);

export type AdminManualSubscriptionStatusFilter = z.infer<
	typeof adminManualSubscriptionStatusFilterSchema
>;

export const adminListManualSubscriptionsQuerySchema =
	paginationQuerySchema.extend({
		status: adminManualSubscriptionStatusFilterSchema.default("active"),
		q: z.string().trim().max(200).optional(),
	});

export type AdminListManualSubscriptionsQuery = z.infer<
	typeof adminListManualSubscriptionsQuerySchema
>;

export const adminListManualSubscriptionsResponseSchema = paginatedResultSchema(
	adminManualSubscriptionSchema,
);

export type AdminListManualSubscriptionsResponse = z.infer<
	typeof adminListManualSubscriptionsResponseSchema
>;

/**
 * Body of the admin action "Record top-up": money an admin collected offline, with or without a request.
 * The API grants top-up credits and writes one `offline:{idempotencyKey}` receipt in one transaction.
 */
export const adminRecordTopupInputSchema = z.object({
	// Contact user. The pool is this user, or `organizationId` when it is set.
	userId: z.string().min(1),
	organizationId: z.string().min(1).nullable().optional(),
	// The offline request this money funds. Without it, the API uses the open request of the owner, if any.
	requestId: uuidSchema.optional(),
	// Minor units of `currency` (DZD centimes, USD cents). Every top-up receives money.
	amountMinor: z.int().positive().max(1_000_000_000),
	// Receipts store the currency in lower case, the same as Stripe receipts.
	// The offline stats group money by this code, so only 3 letters pass.
	currency: z
		.string()
		.trim()
		.regex(/^[A-Za-z]{3}$/, "Use a 3-letter ISO 4217 code")
		.transform((value) => value.toLowerCase()),
	// SlickPay has its own checkout and receipts, so an admin cannot record it here.
	method: preferredPaymentMethodSchema,
	reference: z.string().trim().min(1).max(120).optional(),
	note: z.string().trim().min(1).max(1000).optional(),
	// Decimal display credits that replace the computed credits. The maximum keeps centi-credits inside a Postgres integer.
	credits: z.number().min(0.01).max(1_000_000).optional(),
	// Client-minted per-submission id. It keys the receipt and the ledger row, so a retried submit grants once.
	idempotencyKey: uuidSchema,
});

export type AdminRecordTopupInput = z.infer<typeof adminRecordTopupInputSchema>;

/**
 * Body of the admin action "Reverse top-up". Only a SlickPay or offline receipt can be reversed.
 * The API revokes the receipt credits from bucket `topup`. The balance can go below zero.
 */
export const adminReverseTopupInputSchema = z.object({
	// Id of the row in `billing_topup_receipts`.
	receiptId: uuidSchema,
});

export type AdminReverseTopupInput = z.infer<
	typeof adminReverseTopupInputSchema
>;

/** One wallet receipt in the admin app, any provider. The answer of "Record top-up" and "Reverse top-up". */
export const adminTopupReceiptSchema = z.object({
	// Id of the row in `billing_topup_receipts`.
	id: uuidSchema,
	provider: topupReceiptProviderSchema,
	// Stripe session id, `slickpay:{paymentId}`, or `offline:{idempotencyKey}`. Unique.
	providerReference: z.string(),
	// The buyer. For a team receipt this is the acting billing manager.
	user: adminManualBillingUserSchema,
	organization: adminManualBillingOrganizationSchema.nullable(),
	method: manualPaymentMethodSchema.nullable(),
	// Minor units of `currency`. `currency` is lower case.
	amountMinor: z.int().min(0),
	currency: z.string(),
	// USD value that set the credits, in cents. Null for a receipt from before pricing v8.
	amountUsdCents: z.int().positive().nullable(),
	// Decimal display credits granted. Null for a receipt from before pricing v8.
	credits: z.number().positive().nullable(),
	reference: z.string().nullable(),
	note: z.string().nullable(),
	// The offline request this receipt approved.
	requestId: uuidSchema.nullable(),
	// The admin who recorded an offline receipt. Null for Stripe and SlickPay.
	recordedBy: adminManualBillingUserSchema.nullable(),
	paidAt: isoDateTimeSchema,
	reversedAt: isoDateTimeSchema.nullable(),
	reversedBy: adminManualBillingUserSchema.nullable(),
	createdAt: isoDateTimeSchema,
});

export type AdminTopupReceipt = z.infer<typeof adminTopupReceiptSchema>;

/** Query of the admin receipt list. The offline billing page reads it to reverse a receipt. */
export const adminListTopupReceiptsQuerySchema = paginationQuerySchema.extend({
	provider: topupReceiptProviderSchema.optional(),
});

export type AdminListTopupReceiptsQuery = z.infer<
	typeof adminListTopupReceiptsQuerySchema
>;

/** Answer of the admin receipt list. One page of receipts. Without `provider` in the query, it holds SlickPay and offline receipts. */
export const adminListTopupReceiptsResponseSchema = paginatedResultSchema(
	adminTopupReceiptSchema,
);

export type AdminListTopupReceiptsResponse = z.infer<
	typeof adminListTopupReceiptsResponseSchema
>;

/** One collected-money line of the offline stats, per currency. */
export const adminManualBillingCollectedSchema = z.object({
	currency: z.string(),
	// Minor units of `currency` (DZD centimes, TND millimes…).
	amountMinor: z.int().min(0),
	payments: z.int().min(0),
});

export type AdminManualBillingCollected = z.infer<
	typeof adminManualBillingCollectedSchema
>;

/**
 * Aggregates for the Offline billing page header. Offline money never joins
 * the USD MRR analytics — these totals come from the real recorded payments.
 */
export const adminManualBillingStatsSchema = z.object({
	activeSubscriptions: z.int().min(0),
	openRequests: z.int().min(0),
	// Active manual subscriptions whose effective access ends within 7 days.
	expiringWithin7Days: z.int().min(0),
	// Entitled manual subscriptions whose paid period has already ended.
	inGrace: z.int().min(0),
	// Current and previous UTC calendar month, grouped by currency.
	collectedThisMonth: z.array(adminManualBillingCollectedSchema),
	collectedPreviousMonth: z.array(adminManualBillingCollectedSchema),
});

export type AdminManualBillingStats = z.infer<
	typeof adminManualBillingStatsSchema
>;

/** Settings needed to render offline billing receipts. */
export const adminManualBillingReceiptConfigSchema = z.object({
	dzdPerUsdRate: dzdPerUsdRateSchema,
});

export type AdminManualBillingReceiptConfig = z.infer<
	typeof adminManualBillingReceiptConfigSchema
>;

// --- User refunds (the "Refund last plan payment" action in the users table) ---

/**
 * The last paid Stripe plan payment of a user. The amounts come live from the Stripe charge.
 * Only personal Stripe subscriptions count. Top-ups, domain orders, and team plans do not.
 */
export const adminUserRefundPaymentSchema = z.object({
	stripeInvoiceId: z.string(),
	// Minor units of `currency` (cents for usd). Stripe captured this amount.
	amountPaidMinor: z.int().min(0),
	// Minor units of `currency`. Stripe refunded this part already.
	amountRefundedMinor: z.int().min(0),
	// Lowercase ISO 4217 code, as Stripe sends it ("usd").
	currency: z.string().length(3),
	// When Stripe collected the payment. Null on invoice rows written before this column existed.
	paidAt: isoDateTimeSchema.nullable(),
	plan: billingPlanIdSchema,
	interval: billingIntervalSchema,
	// True when Stripe shows the subscription as ended already.
	subscriptionCanceled: z.boolean(),
});

export type AdminUserRefundPayment = z.infer<
	typeof adminUserRefundPaymentSchema
>;

/** GET body of the refund route. The admin refund dialog reads it before the admin confirms. */
export const adminUserRefundPreviewSchema = z.object({
	// Null when the user has no paid personal Stripe plan payment, or when `paidOffline` is true.
	payment: adminUserRefundPaymentSchema.nullable(),
	// True when the personal pool has a SlickPay or offline top-up receipt (not reversed)
	// newer than the last paid Stripe plan invoice. These payments have no refund API.
	paidOffline: z.boolean(),
	// Net credits that the personal pool used since the payment, in decimal credits.
	// Null when `payment` is null. A late refund of older usage can make it negative.
	creditsSpentSincePayment: z.number().nullable(),
});

export type AdminUserRefundPreview = z.infer<
	typeof adminUserRefundPreviewSchema
>;

/** POST body of the refund route: the invoice that the preview showed. Stripe invoice ids start with "in_". */
export const adminUserRefundInputSchema = z.object({
	stripeInvoiceId: z.string().min(4).max(255).startsWith("in_"),
});

export type AdminUserRefundInput = z.infer<typeof adminUserRefundInputSchema>;

/** POST answer of the refund route. The charge.refunded webhook later revokes the credits of that charge. */
export const adminUserRefundResultSchema = z.object({
	// Null when Stripe had refunded the full charge already, so no new refund was made.
	refund: z
		.object({
			id: z.string(),
			// Stripe refund status: "pending", "succeeded", "failed", "requires_action", or "canceled".
			status: z.string().nullable(),
			// Minor units of `currency`.
			amountMinor: z.int().min(0),
			currency: z.string(),
		})
		.nullable(),
	// The route always ends the Stripe subscription in the same call.
	subscriptionCanceled: z.literal(true),
});

export type AdminUserRefundResult = z.infer<typeof adminUserRefundResultSchema>;

export const ADMIN_PERMISSION_REQUIRED_ERROR_CODE = "ADMIN_PERMISSION_REQUIRED";

/** The API paths that the admin app calls. The admin controllers serve them. */
export const adminRoutes = {
	myPermissions: "/api/v1/admin/me/permissions",
	feedback: "/api/v1/admin/feedback",
	feedbackStats: "/api/v1/admin/feedback/stats",
	feedbackItem: (feedbackId: string) => `/api/v1/admin/feedback/${feedbackId}`,
	users: "/api/v1/admin/users",
	user: (userId: string) => `/api/v1/admin/users/${userId}`,
	userAdminViews: (userId: string) =>
		`/api/v1/admin/users/${userId}/admin-views`,
	userProjects: (userId: string) => `/api/v1/admin/users/${userId}/projects`,
	userPages: (userId: string) => `/api/v1/admin/users/${userId}/pages`,
	/** GET the stored trophies of a user. Answer adminUserTrophiesResponseSchema. Needs users:read. */
	userTrophies: (userId: string) => `/api/v1/admin/users/${userId}/trophies`,
	/** GET one page of the personal pool ledger. Answer adminUserCreditLedgerResponseSchema. Needs users:read. */
	userCreditLedger: (userId: string) =>
		`/api/v1/admin/users/${userId}/credit-ledger`,
	/** GET one page of the usage events of the personal pool of a user. Needs users:read and costs:read. */
	userUsage: (userId: string) => `/api/v1/admin/users/${userId}/usage`,
	/** GET the cost check of the personal pool, per UTC day and operation. Needs users:read and costs:read. */
	userCostCheck: (userId: string) => `/api/v1/admin/users/${userId}/cost-check`,
	userChats: (userId: string) => `/api/v1/admin/users/${userId}/chats`,
	organizations: "/api/v1/admin/organizations",
	organization: (organizationId: string) =>
		`/api/v1/admin/organizations/${organizationId}`,
	/** GET one page of the usage events of the team pool. Needs organizations:read and costs:read. */
	organizationUsage: (organizationId: string) =>
		`/api/v1/admin/organizations/${organizationId}/usage`,
	/** GET the cost check of the team pool, per UTC day and operation. Needs organizations:read and costs:read. */
	organizationCostCheck: (organizationId: string) =>
		`/api/v1/admin/organizations/${organizationId}/cost-check`,
	organizationGrantCredits: (organizationId: string) =>
		`/api/v1/admin/organizations/${organizationId}/credits`,
	/** POST grants the Starter pass to the team pool. Body adminStarterPassBodySchema. Same permission as the credit grant. */
	organizationGrantStarterPass: (organizationId: string) =>
		`/api/v1/admin/organizations/${organizationId}/starter-pass`,
	/** POST revokes the live Starter pass of the team pool. Body adminStarterPassBodySchema. */
	organizationRevokeStarterPass: (organizationId: string) =>
		`/api/v1/admin/organizations/${organizationId}/starter-pass/revoke`,
	organizationSetMemberRole: (organizationId: string, userId: string) =>
		`/api/v1/admin/organizations/${organizationId}/members/${userId}/role`,
	publications: "/api/v1/admin/publications",
	/** POST takes a V2 app down on every host. Needs publications:suspend. */
	suspendPublication: (projectId: string) =>
		`/api/v1/admin/publications/${projectId}/suspend`,
	/** POST brings a suspended V2 app back. Needs publications:suspend. */
	unsuspendPublication: (projectId: string) =>
		`/api/v1/admin/publications/${projectId}/unsuspend`,
	/** Manual credit grant log. Needs credits:read. */
	creditGrants: "/api/v1/admin/credit-grants",
	project: (projectId: string) => `/api/v1/admin/projects/${projectId}`,
	/** GET one page of the usage events of one project. Needs users:read and costs:read. */
	projectUsage: (projectId: string) =>
		`/api/v1/admin/projects/${projectId}/usage`,
	/** GET the cost check of one project, per UTC day and operation. Needs users:read and costs:read. */
	projectCostCheck: (projectId: string) =>
		`/api/v1/admin/projects/${projectId}/cost-check`,
	/** GET the vendor resources of one project. Answer adminProjectInfrastructureSchema. Needs users:read and costs:read. */
	projectInfrastructure: (projectId: string) =>
		`/api/v1/admin/projects/${projectId}/infrastructure`,
	projectChats: (projectId: string) =>
		`/api/v1/admin/projects/${projectId}/chats`,
	projectVersions: (projectId: string) =>
		`/api/v1/admin/projects/${projectId}/versions`,
	projectVersionHtml: (projectId: string, versionId: string) =>
		`/api/v1/admin/projects/${projectId}/versions/${versionId}/html`,
	projectVersionPreview: (projectId: string, versionId: string) =>
		`/api/v1/admin/projects/${projectId}/versions/${versionId}/preview`,
	chat: (chatId: string) => `/api/v1/admin/chats/${chatId}`,
	chatMessages: (chatId: string) => `/api/v1/admin/chats/${chatId}/messages`,
	chatCalls: (chatId: string) => `/api/v1/admin/chats/${chatId}/calls`,
	/** GET the LLM proxy requests of one V2 builder turn. Needs conversations:read and costs:read. */
	turnRequests: (turnId: string) => `/api/v1/admin/turns/${turnId}/requests`,
	aiFailures: "/api/v1/admin/ai-failures",
	generationAttempt: (surface: string, attemptId: string) =>
		`/api/v1/admin/generations/${surface}/${attemptId}`,
	grantCredits: (userId: string) => `/api/v1/admin/users/${userId}/credits`,
	/** POST grants the Starter pass to the personal pool. Body adminStarterPassBodySchema. Same permission as the credit grant. */
	grantStarterPass: (userId: string) =>
		`/api/v1/admin/users/${userId}/starter-pass`,
	/** POST revokes the live Starter pass of the personal pool. Body adminStarterPassBodySchema. */
	revokeStarterPass: (userId: string) =>
		`/api/v1/admin/users/${userId}/starter-pass/revoke`,
	setRole: (userId: string) => `/api/v1/admin/users/${userId}/role`,
	setBanned: (userId: string) => `/api/v1/admin/users/${userId}/banned`,
	/** GET reads the refund preview. POST refunds the last Stripe plan payment and cancels the plan. Needs billing:manage. */
	userRefund: (userId: string) => `/api/v1/admin/users/${userId}/refund`,
	overviewStats: "/api/v1/admin/stats/overview",
	signupStats: "/api/v1/admin/stats/signups",
	webhookReplay: (eventId: string) =>
		`/api/v1/admin/webhooks/${encodeURIComponent(eventId)}/replay`,
	/** GET lists the Stripe webhook events that are not processed. Needs billing:manage. */
	unsettledWebhooks: "/api/v1/admin/webhooks/unsettled",
	manualBillingReceiptConfig: "/api/v1/admin/manual-billing/receipt-config",
	manualBillingStats: "/api/v1/admin/manual-billing/stats",
	manualRequests: "/api/v1/admin/manual-requests",
	manualRequest: (requestId: string) =>
		`/api/v1/admin/manual-requests/${requestId}`,
	manualSubscriptions: "/api/v1/admin/manual-subscriptions",
	manualSubscription: (subscriptionId: string) =>
		`/api/v1/admin/manual-subscriptions/${subscriptionId}`,
	/** GET lists receipts (billing:read). POST is "Record top-up" (billing:manage), body adminRecordTopupInputSchema. */
	topupReceipts: "/api/v1/admin/topup-receipts",
	/** POST is "Reverse top-up" (billing:manage), body adminReverseTopupInputSchema. SlickPay and offline receipts only. */
	topupReceiptReverse: "/api/v1/admin/topup-receipts/reverse",
} as const;
