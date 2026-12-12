/**
 * Maps admin user rows of the repositories to the admin API contract.
 * AdminUsersService calls it, also for the paged credit ledger. AdminOrganizationsService calls `mapAdminStarterPass`.
 * Ledger sums go from centi-credits to decimal credits here.
 */
import {
	type AdminAiSpend,
	type AdminCreditLedgerEntry,
	type AdminStarterPass,
	type AdminUserDetail,
	type AdminUserPlan,
	type AdminUserProject,
	type AdminUserSubscription,
	type AdminUserSummary,
	type AdminUserWorkspace,
	billingPlanIdSchema,
	billingPlanIds,
	centiCreditsToCredits,
	countryIsoCodePattern,
	normalizeStoredRole,
} from "@wandit/contracts";
import type {
	AdminAiSpendRow,
	AdminCreditLedgerRow,
	AdminProjectRow,
	AdminStarterPassRow,
	AdminSubscriptionRow,
	AdminUserDetailRow,
	AdminUserSummaryRow,
} from "../persistence/admin.repository";
import type { AdminUserMembershipRow } from "../persistence/admin-organizations.repository";
import { normalizeCostProvenance } from "./ai-cost-provenance.mapper";

export function mapAdminUserSummary(
	row: AdminUserSummaryRow,
): AdminUserSummary {
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		phone: normalizePhone(row.phone),
		countryCode: normalizeCountryCode(row.countryCode),
		emailVerified: row.emailVerified,
		image: row.image,
		role: normalizeStoredRole(row.role),
		banned: row.banned ?? false,
		createdAt: toIso(row.createdAt),
		lastSeenAt: row.lastSeenAt === null ? null : toIso(row.lastSeenAt),
		plan: normalizePlan(row.plan),
		isPaidOwner: row.isPaidOwner,
		starterPass:
			row.starterPass === null ? null : mapAdminStarterPass(row.starterPass),
		// Ledger sums are integer centi-credits; the API carries decimal credits.
		creditsBalance: centiCreditsToCredits(Number(row.creditsBalance)),
		creditsConsumed: centiCreditsToCredits(Number(row.creditsConsumed)),
		projectsCount: Number(row.projectsCount),
	};
}

/**
 * Maps a live Starter pass to the API shape. The user summary and the user and organization routes call it.
 * The JSON subquery gives `createdAt` as a Postgres timestamp text, so it goes through `toIso`.
 */
export function mapAdminStarterPass(
	row: AdminStarterPassRow,
): AdminStarterPass {
	return {
		source: row.source,
		createdAt: toIso(row.createdAt),
		grantedByUserId: row.grantedByUserId,
		note: row.note,
	};
}

/** Builds the user detail answer from the reads of one read transaction in AdminUsersService.getUserDetail. */
export function mapAdminUserDetail(
	row: AdminUserDetailRow,
	subscription: AdminSubscriptionRow | null,
	projects: AdminProjectRow[],
	memberships: AdminUserMembershipRow[],
	aiSpend: AdminAiSpendRow,
	adminViews: AdminUserDetail["adminViews"],
): AdminUserDetail {
	return {
		...mapAdminUserSummary(row),
		adminViews,
		updatedAt: toIso(row.updatedAt),
		banReason: row.banReason,
		subscription: subscription ? mapAdminUserSubscription(subscription) : null,
		projects: projects.map(mapAdminUserProject),
		workspaces: memberships.map(mapAdminUserWorkspace),
		aiSpend: mapAdminAiSpend(aiSpend),
	};
}

function mapAdminAiSpend(row: AdminAiSpendRow): AdminAiSpend {
	return {
		totalCostUsdMicros: Number(row.totalCostUsdMicros),
		meteredOperations: Number(row.meteredOperations),
	};
}

function mapAdminUserWorkspace(
	row: AdminUserMembershipRow,
): AdminUserWorkspace {
	return {
		organizationId: row.organizationId,
		name: row.name,
		slug: row.slug,
		role: row.role,
		joinedAt: toIso(row.joinedAt),
	};
}

function mapAdminUserSubscription(
	row: AdminSubscriptionRow,
): AdminUserSubscription {
	return {
		id: row.id,
		provider: row.provider,
		plan: billingPlanIdSchema.parse(row.plan),
		status: row.status,
		interval: row.interval,
		tierCredits: Number(row.tierCredits),
		pendingTierCredits:
			row.pendingTierCredits === null ? null : Number(row.pendingTierCredits),
		currentPeriodEnd: row.currentPeriodEnd ? toIso(row.currentPeriodEnd) : null,
		cancelAtPeriodEnd: row.cancelAtPeriodEnd,
	};
}

export function mapAdminUserProject(row: AdminProjectRow): AdminUserProject {
	return {
		id: row.id,
		name: row.name,
		createdAt: toIso(row.createdAt),
	};
}

/** Maps one personal ledger row. Delta goes from centi-credits to decimal credits. AdminUsersService.listUserCreditLedger calls it. */
export function mapAdminCreditLedgerEntry(
	row: AdminCreditLedgerRow,
): AdminCreditLedgerEntry {
	return {
		id: row.id,
		delta: centiCreditsToCredits(row.delta),
		kind: row.kind,
		bucket: row.bucket,
		meta: isRecord(row.meta) ? row.meta : null,
		createdAt: toIso(row.createdAt),
		aiModel: row.aiModel,
		aiProvider: row.aiProvider,
		aiCostUsdMicros:
			row.aiCostUsdMicros === null ? null : Number(row.aiCostUsdMicros),
		aiCostProvenance:
			row.aiCostUsdMicros === null
				? null
				: normalizeCostProvenance(row.aiCostProvenance),
	};
}

// "free" is derived: no entitled subscription row means the free plan.
function normalizePlan(plan: string | null): AdminUserPlan {
	if (plan !== null && (billingPlanIds as readonly string[]).includes(plan)) {
		return plan as AdminUserPlan;
	}

	return "free";
}

function normalizePhone(phone: string | null): string | null {
	const normalized = phone?.trim();

	return normalized ? normalized : null;
}

function normalizeCountryCode(countryCode: string | null): string | null {
	const normalized = countryCode?.trim().toUpperCase();

	return normalized && countryIsoCodePattern.test(normalized)
		? normalized
		: null;
}

// Raw SQL expressions can surface as Date or string depending on pg parsers.
function toIso(value: Date | string): string {
	return value instanceof Date
		? value.toISOString()
		: new Date(value).toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
