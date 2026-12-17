import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { MembershipReduction } from "@wandit/auth";
import type { CreditBucket } from "@wandit/contracts";
import { describe, expect, it } from "vitest";

import type {
	StarterPassGrant,
	StarterPassRevocation,
	StarterPassRow,
} from "../../../billing/infrastructure/persistence/starter-passes.repository";
import type { CreditsService } from "../../../credits/application/services/credits.service";
import type { CreditOwner } from "../../../credits/domain/credit-owner";
import type { AdminTransaction } from "../../infrastructure/persistence/admin.repository";
import type {
	AdminOrganizationMemberRow,
	AdminOrganizationSummaryRow,
	AdminOrganizationsRepository,
	AdminOrgLedgerRow,
	AdminOrgSubscriptionRow,
} from "../../infrastructure/persistence/admin-organizations.repository";
import { AdminOrganizationsService } from "./admin-organizations.service";

type Grant = {
	amount: number;
	bucket: CreditBucket;
	grantedBy: string | undefined;
	idempotencyKey: string | undefined;
	owner: CreditOwner;
};

const ADMIN = { id: "admin_1", role: "admin" };
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";

const ORG_ID = "org_1";

function summaryRow(
	overrides: Partial<AdminOrganizationSummaryRow> = {},
): AdminOrganizationSummaryRow {
	return {
		id: ORG_ID,
		name: "Acme",
		slug: "acme-ab12",
		logo: null,
		createdAt: new Date("2026-07-01T00:00:00.000Z"),
		membersCount: 2,
		projectsCount: 3,
		plan: "business",
		// Repository rows carry integer centi-credits (75_000 = 750 credits).
		creditsBalance: 75_000,
		personalOwnerUserId: null,
		...overrides,
	};
}

function memberRow(userId: string, role: string): AdminOrganizationMemberRow {
	return {
		userId,
		name: `name-${userId}`,
		email: `${userId}@example.com`,
		image: null,
		role,
		joinedAt: new Date("2026-07-02T00:00:00.000Z"),
	};
}

class InMemoryOrgsRepository {
	summaries = new Map<string, AdminOrganizationSummaryRow>([
		[ORG_ID, summaryRow()],
	]);
	members = new Map<string, AdminOrganizationMemberRow[]>([
		[ORG_ID, [memberRow("user_owner", "owner"), memberRow("user_b", "member")]],
	]);
	subscription: AdminOrgSubscriptionRow | null = {
		id: "11111111-1111-4111-8111-111111111111",
		provider: "stripe",
		plan: "business",
		status: "active",
		interval: "month",
		currentPeriodEnd: new Date("2026-09-01T00:00:00.000Z"),
		cancelAtPeriodEnd: false,
		tierCredits: 500,
		pendingTierCredits: null,
		purchasedByUserId: "user_owner",
	};
	ledger: AdminOrgLedgerRow[] = [];
	// Stored limits and spend sums are centi-credits (10_000 = 100 credits).
	memberLimits = new Map<string, number>([["user_b", 10_000]]);
	spentByUser = new Map<string, number>([["user_b", 4_000]]);
	roleWrites: Array<{ organizationId: string; userId: string; role: string }> =
		[];

	async listOrganizations() {
		return {
			items: [...this.summaries.values()],
			page: 1,
			pageSize: 20,
			total: this.summaries.size,
		};
	}

	async findOrganizationSummary(organizationId: string) {
		return this.summaries.get(organizationId) ?? null;
	}

	async listMembersWithUsers(organizationId: string) {
		return this.members.get(organizationId) ?? [];
	}

	async findMember(organizationId: string, userId: string) {
		const row = (this.members.get(organizationId) ?? []).find(
			(entry) => entry.userId === userId,
		);

		return row ? { id: `member-${userId}`, role: row.role } : null;
	}

	async updateMemberRole(organizationId: string, userId: string, role: string) {
		this.roleWrites.push({ organizationId, role, userId });
		const row = (this.members.get(organizationId) ?? []).find(
			(entry) => entry.userId === userId,
		);

		if (row) {
			row.role = role;
		}
	}

	async findLatestSubscription() {
		return this.subscription;
	}

	async listRecentLedger() {
		return this.ledger;
	}

	async countPendingInvitations() {
		return 1;
	}

	async findDefaultMemberLimit() {
		// Centi-credits: 25_000 = 250 credits.
		return 25_000;
	}

	async listMemberLimits() {
		return this.memberLimits;
	}

	async sumMemberSpendThisMonth() {
		return this.spentByUser;
	}

	async findAttributionUserId() {
		return "user_owner";
	}

	async sumAiSpend() {
		return { meteredOperations: 4, totalCostUsdMicros: 123_000 };
	}
}

class FakeCreditsService {
	grants: Grant[] = [];

	async getBalance() {
		// CreditsService returns internal centi-credit balances.
		return { plan: 50_000, promo: 25_000, topup: 0, balance: 75_000 };
	}

	async getSettledBalance() {
		// Reserved add-back: 500 centi-credits still held by running work.
		return {
			...(await this.getBalance()),
			settledBalance: 75_500,
			settledPlan: 50_500,
			settledPromo: 25_000,
			settledTopup: 0,
		};
	}

	async grant(
		owner: CreditOwner,
		amount: number,
		options: {
			bucket: CreditBucket;
			idempotencyKey?: string;
			meta?: { grantedBy?: string };
		},
	) {
		this.grants.push({
			amount,
			bucket: options.bucket,
			grantedBy: options.meta?.grantedBy,
			idempotencyKey: options.idempotencyKey,
			owner,
		});

		return {} as never;
	}
}

// The membership cleanup of a change to viewer. `fails` makes it throw like a failed turn cancel.
class FakeMembershipCleanup {
	reductions: MembershipReduction[] = [];
	fails = false;

	async handleMembershipReduced(reduction: MembershipReduction) {
		this.reductions.push(reduction);
		if (this.fails) {
			throw new Error("turn cancel failed");
		}
	}
}

// Team passes in memory. Like the partial unique index, a pool keeps at most one live pass.
class InMemoryStarterPasses {
	rows: StarterPassRow[] = [];

	async findLive(owner: CreditOwner) {
		return this.rows.find((row) => this.isLiveOf(row, owner)) ?? null;
	}

	async grantIfAbsent(owner: CreditOwner, grant: StarterPassGrant) {
		if (this.rows.some((row) => this.isLiveOf(row, owner))) {
			return null;
		}

		const row: StarterPassRow = {
			id: `pass_${this.rows.length + 1}`,
			userId: owner.type === "user" ? owner.userId : null,
			organizationId: owner.type === "org" ? owner.organizationId : null,
			source: grant.source,
			receiptId: grant.receiptId ?? null,
			grantedByUserId: grant.grantedByUserId ?? null,
			note: grant.note ?? null,
			createdAt: new Date("2026-11-20T10:00:00.000Z"),
			revokedAt: null,
			revokedByUserId: null,
			revokedReason: null,
		};
		this.rows.push(row);

		return row;
	}

	async revokeLive(owner: CreditOwner, revocation: StarterPassRevocation) {
		const row = this.rows.find((entry) => this.isLiveOf(entry, owner));

		if (!row) {
			return null;
		}

		row.revokedAt = new Date("2026-11-21T10:00:00.000Z");
		row.revokedByUserId = revocation.revokedByUserId ?? null;
		row.revokedReason = revocation.reason;

		return row;
	}

	private isLiveOf(row: StarterPassRow, owner: CreditOwner) {
		return (
			row.revokedAt === null &&
			owner.type === "org" &&
			row.organizationId === owner.organizationId
		);
	}
}

function build() {
	const repository = new InMemoryOrgsRepository();
	const credits = new FakeCreditsService();
	const cleanup = new FakeMembershipCleanup();
	const starterPasses = new InMemoryStarterPasses();
	const service = new AdminOrganizationsService(
		repository as unknown as AdminOrganizationsRepository,
		credits as unknown as CreditsService,
		cleanup,
		{ isPaidOwner: async () => true },
		starterPasses,
		{
			withCreditOwnerLock: (_owner, fn) =>
				// SAFETY: the in-memory starter passes ignore the transaction client.
				fn({} as AdminTransaction),
		},
		{ dispatchIfFunded: async () => undefined },
	);

	return { cleanup, credits, repository, service, starterPasses };
}

describe("AdminOrganizationsService", () => {
	it("maps the detail with per-member limits, spend, and the org balance", async () => {
		const { service } = build();

		const detail = await service.getOrganizationDetail(ORG_ID);

		expect(detail.id).toBe(ORG_ID);
		expect(detail.plan).toBe("business");
		expect(detail.balance).toEqual({
			plan: 500,
			promo: 250,
			topup: 0,
			balance: 750,
			settledBalance: 755,
			settledPlan: 505,
			settledPromo: 250,
			settledTopup: 0,
		});
		expect(detail.pendingInvitationsCount).toBe(1);
		expect(detail.defaultMemberMonthlyCreditLimit).toBe(250);
		expect(detail.attributionUserId).toBe("user_owner");
		expect(detail.aiSpend).toEqual({
			meteredOperations: 4,
			totalCostUsdMicros: 123_000,
		});
		expect(detail.subscription).toMatchObject({
			plan: "business",
			tierCredits: 500,
			purchasedByUserId: "user_owner",
		});

		const memberB = detail.members.find((entry) => entry.userId === "user_b");
		expect(memberB).toMatchObject({
			monthlyCreditLimit: 100,
			spentThisMonth: 40,
		});
		const owner = detail.members.find((entry) => entry.userId === "user_owner");
		expect(owner).toMatchObject({
			monthlyCreditLimit: null,
			spentThisMonth: 0,
		});
	});

	it("404s a detail request for an unknown organization", async () => {
		const { service } = build();

		await expect(
			service.getOrganizationDetail("org_missing"),
		).rejects.toBeInstanceOf(NotFoundException);
	});

	it("returns the live pass on a second grant and writes no second row", async () => {
		const { service, starterPasses } = build();

		const first = await service.grantStarterPass(ADMIN, ORG_ID, {
			note: "Paid by bank transfer",
		});
		const second = await service.grantStarterPass(ADMIN, ORG_ID, {
			note: "Double click",
		});

		expect(first.starterPass).toEqual({
			source: "admin",
			createdAt: "2026-11-20T10:00:00.000Z",
			grantedByUserId: "admin_1",
			note: "Paid by bank transfer",
		});
		expect(second).toEqual(first);
		expect(starterPasses.rows).toHaveLength(1);
	});

	it("grants promo credits to the ORG pool under a namespaced idempotency key", async () => {
		const { credits, service } = build();

		await service.grantCredits(ADMIN, ORG_ID, {
			amount: 300,
			requestId: REQUEST_ID,
		});

		// The API amount (300 decimal credits) reaches the ledger x100.
		expect(credits.grants).toEqual([
			{
				amount: 30_000,
				bucket: "promo",
				grantedBy: "admin_1",
				idempotencyKey: `admin-grant:org:${ORG_ID}:${REQUEST_ID}`,
				owner: { organizationId: ORG_ID, type: "org" },
			},
		]);
	});

	it("rejects a support grant to an org the support account belongs to", async () => {
		const { credits, service } = build();

		await expect(
			service.grantCredits({ id: "user_b", role: "user,support" }, ORG_ID, {
				amount: 300,
				requestId: REQUEST_ID,
			}),
		).rejects.toBeInstanceOf(BadRequestException);
		expect(credits.grants).toEqual([]);
	});

	it.each([
		"support",
		"user,support",
	])("rejects a Starter pass grant by a %s account that belongs to the org", async (role) => {
		const { service, starterPasses } = build();

		await expect(
			service.grantStarterPass({ id: "user_b", role }, ORG_ID, {
				note: "Free pass for my team",
			}),
		).rejects.toBeInstanceOf(BadRequestException);
		expect(starterPasses.rows).toEqual([]);
	});

	it("lets support grant to an org it does not belong to", async () => {
		const { credits, service } = build();

		await service.grantCredits({ id: "support_1", role: "support" }, ORG_ID, {
			amount: 5,
			requestId: REQUEST_ID,
		});

		expect(credits.grants).toMatchObject([
			{ amount: 500, grantedBy: "support_1" },
		]);
	});

	it("lets an admin grant to an org the admin belongs to", async () => {
		const { credits, service } = build();

		await service.grantCredits({ id: "user_owner", role: "admin" }, ORG_ID, {
			amount: 5,
			requestId: REQUEST_ID,
		});

		expect(credits.grants).toMatchObject([{ grantedBy: "user_owner" }]);
	});

	it("404s a grant for an unknown organization without touching credits", async () => {
		const { credits, service } = build();

		await expect(
			service.grantCredits(ADMIN, "org_missing", {
				amount: 300,
				requestId: REQUEST_ID,
			}),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(credits.grants).toEqual([]);
	});

	it("writes the member role directly and returns the refreshed detail", async () => {
		const { repository, service } = build();

		const detail = await service.setMemberRole("admin_1", ORG_ID, "user_b", {
			role: "admin",
		});

		expect(repository.roleWrites).toEqual([
			{ organizationId: ORG_ID, role: "admin", userId: "user_b" },
		]);
		expect(
			detail.members.find((entry) => entry.userId === "user_b")?.role,
		).toBe("admin");
	});

	it("runs the viewer cleanup and writes the old role back when it fails", async () => {
		const { cleanup, repository, service } = build();
		cleanup.fails = true;

		await expect(
			service.setMemberRole("admin_1", ORG_ID, "user_b", { role: "viewer" }),
		).rejects.toThrow("turn cancel failed");

		expect(cleanup.reductions).toEqual([
			{
				change: "viewer",
				ipAddress: null,
				organizationId: ORG_ID,
				userId: "user_b",
			},
		]);
		expect(repository.roleWrites).toEqual([
			{ organizationId: ORG_ID, role: "viewer", userId: "user_b" },
			{ organizationId: ORG_ID, role: "member", userId: "user_b" },
		]);
	});

	it("allows demoting the last owner (repair tool semantics)", async () => {
		const { repository, service } = build();

		const detail = await service.setMemberRole(
			"admin_1",
			ORG_ID,
			"user_owner",
			{ role: "member" },
		);

		expect(repository.roleWrites).toEqual([
			{ organizationId: ORG_ID, role: "member", userId: "user_owner" },
		]);
		expect(
			detail.members.every((entry) => !entry.role.split(",").includes("owner")),
		).toBe(true);
	});

	it("refuses an org credit grant to a personal workspace", async () => {
		const { credits, repository, service } = build();
		repository.summaries.set(
			ORG_ID,
			summaryRow({ personalOwnerUserId: "user_owner" }),
		);

		await expect(
			service.grantCredits(ADMIN, ORG_ID, {
				amount: 300,
				requestId: REQUEST_ID,
			}),
		).rejects.toBeInstanceOf(BadRequestException);
		expect(credits.grants).toEqual([]);
	});

	it.each([
		{ name: "owner for another member", role: "owner", userId: "user_b" },
		{
			name: "member for the personal owner",
			role: "member",
			userId: "user_owner",
		},
	] as const)("refuses $name of a personal workspace", async ({
		role,
		userId,
	}) => {
		const { repository, service } = build();
		repository.summaries.set(
			ORG_ID,
			summaryRow({ personalOwnerUserId: "user_owner" }),
		);

		await expect(
			service.setMemberRole("admin_1", ORG_ID, userId, { role }),
		).rejects.toBeInstanceOf(BadRequestException);
		expect(repository.roleWrites).toEqual([]);
	});

	it("404s a role write for a non-member", async () => {
		const { repository, service } = build();

		await expect(
			service.setMemberRole("admin_1", ORG_ID, "user_stranger", {
				role: "admin",
			}),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(repository.roleWrites).toEqual([]);
	});
});
