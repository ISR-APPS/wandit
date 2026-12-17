import { BadRequestException } from "@nestjs/common";
import {
	type AdminSetAdminViewsInput,
	type AdminSetRoleInput,
	type AdminUserDetail,
	type AdminUserPagesQuery,
	type AdminUserProjectsQuery,
	adminUserPagesResponseSchema,
	adminUserProjectsResponseSchema,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { describe, expect, it, vi } from "vitest";
import type { StarterPassesRepository } from "../../../billing/infrastructure/persistence/starter-passes.repository";
import type { CreditsService } from "../../../credits/application/services/credits.service";
import { mapAdminUserDetail } from "../../infrastructure/mappers/admin-user.mapper";
import type {
	AdminProjectRow,
	AdminRepository,
	AdminUserDetailRow,
	AdminUserPageRow,
} from "../../infrastructure/persistence/admin.repository";
import type { AdminOrganizationsRepository } from "../../infrastructure/persistence/admin-organizations.repository";
import type { AdminViewGrantsRepository } from "../../infrastructure/persistence/admin-view-grants.repository";
import { AdminUsersService } from "./admin-users.service";

const QUERY = {
	page: 1,
	pageSize: 10,
	sort: "recently_updated",
} satisfies AdminUserPagesQuery;

const PROJECT_CREATED_AT = new Date("2026-07-01T10:00:00.000Z");
const PROJECT_UPDATED_AT = new Date("2026-08-07T12:00:00.000Z");
const VERSION_CREATED_AT = new Date("2026-08-07T11:00:00.000Z");
const GENERATION_CREATED_AT = new Date("2026-08-07T10:55:00.000Z");
const GENERATION_COMPLETED_AT = new Date("2026-08-07T11:00:00.000Z");
const PUBLISHED_AT = new Date("2026-08-07T11:30:00.000Z");

function pageRow(overrides: Partial<AdminUserPageRow> = {}): AdminUserPageRow {
	return {
		projectId: "11111111-1111-4111-8111-111111111111",
		projectName: "Launch page",
		organizationId: null,
		previewImageUrl: "https://assets.example/preview.png",
		projectCreatedAt: PROJECT_CREATED_AT,
		projectUpdatedAt: PROJECT_UPDATED_AT,
		activeVersionId: "22222222-2222-4222-8222-222222222222",
		activeVersionNumber: 3,
		activeVersionCreatedAt: VERSION_CREATED_AT,
		latestGenerationStatus: "succeeded",
		latestGenerationCreatedAt: GENERATION_CREATED_AT,
		latestGenerationCompletedAt: GENERATION_COMPLETED_AT,
		activeDeploymentSlug: "launch",
		activeDeploymentUpdatedAt: PUBLISHED_AT,
		latestDeploymentStatus: "active",
		primaryDomainName: "launch.example",
		primaryDomainStatus: "active",
		...overrides,
	};
}

function setup(row: AdminUserPageRow) {
	const adminRepository = {
		listUserPages: vi.fn().mockResolvedValue({
			items: [row],
			page: QUERY.page,
			pageSize: QUERY.pageSize,
			total: 1,
		}),
	};
	const service = new AdminUsersService(
		adminRepository as unknown as AdminRepository,
		{} as AdminOrganizationsRepository,
		{} as CreditsService,
		{} as AdminViewGrantsRepository,
		// SAFETY: these cases never read or write a Starter pass.
		{} as StarterPassesRepository,
		{ dispatchIfFunded: async () => undefined },
	);

	return { adminRepository, service };
}

function setupProjects() {
	const row: AdminProjectRow = {
		id: "project-1",
		name: "Launch page",
		createdAt: PROJECT_CREATED_AT,
	};
	const adminRepository = {
		listUserProjects: vi.fn().mockResolvedValue([row]),
		countUserProjects: vi.fn().mockResolvedValue(243),
	};
	const service = new AdminUsersService(
		adminRepository as unknown as AdminRepository,
		{} as AdminOrganizationsRepository,
		{} as CreditsService,
		{} as AdminViewGrantsRepository,
		// SAFETY: these cases never read or write a Starter pass.
		{} as StarterPassesRepository,
		{ dispatchIfFunded: async () => undefined },
	);

	return { adminRepository, service };
}

describe("AdminUsersService.listUserProjects", () => {
	it("maps newest pagination to a descending repository window", async () => {
		const query = {
			page: 3,
			pageSize: 10,
			sort: "newest",
		} satisfies AdminUserProjectsQuery;
		const { adminRepository, service } = setupProjects();

		const result = await service.listUserProjects("user-1", query);

		expect(adminRepository.listUserProjects).toHaveBeenCalledWith("user-1", {
			limit: 10,
			offset: 20,
			order: "desc",
		});
		expect(adminRepository.countUserProjects).toHaveBeenCalledWith("user-1");
		expect(result).toEqual({
			items: [
				{
					id: "project-1",
					name: "Launch page",
					createdAt: PROJECT_CREATED_AT.toISOString(),
				},
			],
			page: 3,
			pageSize: 10,
			total: 243,
		});
		expect(() => adminUserProjectsResponseSchema.parse(result)).not.toThrow();
	});

	it("maps oldest pagination to an ascending repository window", async () => {
		const query = {
			page: 2,
			pageSize: 25,
			sort: "oldest",
		} satisfies AdminUserProjectsQuery;
		const { adminRepository, service } = setupProjects();

		await service.listUserProjects("user-1", query);

		expect(adminRepository.listUserProjects).toHaveBeenCalledWith("user-1", {
			limit: 25,
			offset: 25,
			order: "asc",
		});
	});
});

describe("AdminUsersService.listUserPages", () => {
	it("derives the canonical live URL and prefers the www custom domain for a published page", async () => {
		const { adminRepository, service } = setup(pageRow());

		const result = await service.listUserPages("user-1", QUERY);

		expect(adminRepository.listUserPages).toHaveBeenCalledWith("user-1", QUERY);
		expect(result.items[0]).toMatchObject({
			project: {
				updatedAt: PROJECT_UPDATED_AT.toISOString(),
			},
			deployment: {
				published: true,
				latestStatus: "active",
				slug: "launch",
				liveUrl: `https://launch.${env.SITES_DOMAIN}`,
				publicUrl: "https://www.launch.example",
				publishedAt: PUBLISHED_AT.toISOString(),
			},
			primaryDomain: {
				name: "launch.example",
				status: "active",
			},
		});
		expect(() => adminUserPagesResponseSchema.parse(result)).not.toThrow();
	});

	it("normalizes a string activity timestamp returned for the raw SQL expression", async () => {
		const { service } = setup(
			pageRow({ projectUpdatedAt: "2026-08-07 12:00:00+00" }),
		);

		const result = await service.listUserPages("user-1", QUERY);

		expect(result.items[0]?.project.updatedAt).toBe(
			PROJECT_UPDATED_AT.toISOString(),
		);
		expect(() => adminUserPagesResponseSchema.parse(result)).not.toThrow();
	});

	it("returns null publication fields and published=false when no active deployment exists", async () => {
		const { service } = setup(
			pageRow({
				activeDeploymentSlug: null,
				activeDeploymentUpdatedAt: null,
				latestDeploymentStatus: null,
				primaryDomainName: null,
				primaryDomainStatus: null,
			}),
		);

		const result = await service.listUserPages("user-1", QUERY);

		expect(result.items[0]?.deployment).toEqual({
			published: false,
			latestStatus: null,
			slug: null,
			liveUrl: null,
			publicUrl: null,
			publishedAt: null,
		});
		expect(result.items[0]?.primaryDomain).toBeNull();
		expect(() => adminUserPagesResponseSchema.parse(result)).not.toThrow();
	});

	it("surfaces a failed newest deployment without treating the page as published", async () => {
		const { service } = setup(
			pageRow({
				activeDeploymentSlug: null,
				activeDeploymentUpdatedAt: null,
				latestDeploymentStatus: "failed",
				primaryDomainName: null,
				primaryDomainStatus: null,
			}),
		);

		const result = await service.listUserPages("user-1", QUERY);

		expect(result.items[0]?.deployment).toMatchObject({
			published: false,
			latestStatus: "failed",
			liveUrl: null,
			publicUrl: null,
		});
		expect(() => adminUserPagesResponseSchema.parse(result)).not.toThrow();
	});
});

describe("AdminUsersService.getUserDetail", () => {
	const USER_ID = "user_1";
	const TX = { kind: "repeatable-read-tx" };

	function setupDetail(
		detailRow: AdminUserDetailRow | null,
		storedViews: string[] | null = null,
	) {
		const adminRepository = {
			findLatestSubscription: vi.fn().mockResolvedValue(null),
			findUserDetail: vi.fn().mockResolvedValue(detailRow),
			listRecentProjects: vi.fn().mockResolvedValue([]),
			readTransaction: vi.fn(async (fn: (tx: typeof TX) => Promise<unknown>) =>
				fn(TX),
			),
			sumAiSpendForUser: vi
				.fn()
				.mockResolvedValue({ meteredOperations: 0, totalCostUsdMicros: 0 }),
		};
		const adminOrganizationsRepository = {
			listUserMemberships: vi.fn().mockResolvedValue([]),
		};
		const adminViewGrantsRepository = {
			findViews: vi.fn().mockResolvedValue(storedViews),
		};
		const service = new AdminUsersService(
			adminRepository as unknown as AdminRepository,
			adminOrganizationsRepository as unknown as AdminOrganizationsRepository,
			{} as CreditsService,
			adminViewGrantsRepository as unknown as AdminViewGrantsRepository,
			// SAFETY: these cases never read or write a Starter pass.
			{} as StarterPassesRepository,
			{ dispatchIfFunded: async () => undefined },
		);

		return {
			adminOrganizationsRepository,
			adminRepository,
			adminViewGrantsRepository,
			service,
		};
	}

	it("runs every read inside ONE read transaction and hands each the tx client", async () => {
		const {
			adminOrganizationsRepository,
			adminRepository,
			adminViewGrantsRepository,
			service,
		} = setupDetail({
			banReason: null,
			banned: false,
			createdAt: PROJECT_CREATED_AT,
			creditsBalance: 1_250,
			creditsConsumed: 300,
			countryCode: null,
			email: "zack@example.com",
			emailVerified: true,
			id: USER_ID,
			image: null,
			isPaidOwner: false,
			starterPass: null,
			lastSeenAt: null,
			name: "Zack",
			phone: null,
			plan: null,
			projectsCount: 2,
			role: "user",
			updatedAt: PROJECT_UPDATED_AT,
		});

		const detail = await service.getUserDetail(USER_ID);

		expect(detail).toMatchObject({ creditsBalance: 12.5, id: USER_ID });
		expect(adminRepository.readTransaction).toHaveBeenCalledTimes(1);
		expect(adminRepository.findUserDetail).toHaveBeenCalledWith(USER_ID, TX);
		expect(adminRepository.findLatestSubscription).toHaveBeenCalledWith(
			USER_ID,
			TX,
		);
		expect(adminRepository.listRecentProjects).toHaveBeenCalledWith(
			USER_ID,
			expect.any(Number),
			TX,
		);
		expect(adminRepository.sumAiSpendForUser).toHaveBeenCalledWith(USER_ID, TX);
		expect(
			adminOrganizationsRepository.listUserMemberships,
		).toHaveBeenCalledWith(USER_ID, TX);
		expect(adminViewGrantsRepository.findViews).not.toHaveBeenCalled();
	});

	it("includes filtered stored views for support users", async () => {
		const { adminViewGrantsRepository, service } = setupDetail(
			{
				banReason: null,
				banned: false,
				createdAt: PROJECT_CREATED_AT,
				creditsBalance: 1_250,
				creditsConsumed: 300,
				countryCode: null,
				email: "support@example.com",
				emailVerified: true,
				id: USER_ID,
				image: null,
				isPaidOwner: false,
				starterPass: null,
				lastSeenAt: null,
				name: "Support",
				phone: null,
				plan: null,
				projectsCount: 2,
				role: "user,support",
				updatedAt: PROJECT_UPDATED_AT,
			},
			["users", "removed-view"],
		);

		const detail = await service.getUserDetail(USER_ID);

		expect(detail.adminViews).toEqual(["users"]);
		expect(adminViewGrantsRepository.findViews).toHaveBeenCalledWith(
			USER_ID,
			TX,
		);
	});

	it("404s inside the transaction before the dependent reads run", async () => {
		const { adminRepository, service } = setupDetail(null);

		await expect(service.getUserDetail(USER_ID)).rejects.toMatchObject({
			status: 404,
		});
		expect(adminRepository.findLatestSubscription).not.toHaveBeenCalled();
	});
});

const ROLE_TX = { kind: "admin-role-write-tx" };

function setupRoleMutation(targetRole = "user") {
	const adminRepository = {
		findUserAccess: vi
			.fn()
			.mockResolvedValue({ id: "target-1", role: targetRole }),
		updateUserRole: vi.fn().mockResolvedValue(undefined),
		withUserTransaction: vi.fn(
			async (_userId: string, fn: (tx: typeof ROLE_TX) => Promise<unknown>) =>
				fn(ROLE_TX),
		),
	};
	const adminViewGrantsRepository = {
		deleteViews: vi.fn().mockResolvedValue(undefined),
		upsertViews: vi.fn().mockResolvedValue(undefined),
	};
	const service = new AdminUsersService(
		adminRepository as unknown as AdminRepository,
		{} as AdminOrganizationsRepository,
		{} as CreditsService,
		adminViewGrantsRepository as unknown as AdminViewGrantsRepository,
		// SAFETY: these cases never read or write a Starter pass.
		{} as StarterPassesRepository,
		{ dispatchIfFunded: async () => undefined },
	);
	vi.spyOn(service, "getUserDetail").mockResolvedValue({
		id: "target-1",
	} as AdminUserDetail);

	return { adminRepository, adminViewGrantsRepository, service };
}

describe("AdminUsersService.setRole", () => {
	it("upserts the selected views when assigning support", async () => {
		const { adminRepository, adminViewGrantsRepository, service } =
			setupRoleMutation();

		await service.setRole("admin-1", "target-1", {
			role: "support",
			views: ["overview", "users"],
		});

		expect(adminRepository.updateUserRole).toHaveBeenCalledWith(
			"target-1",
			"support",
			ROLE_TX,
		);
		expect(adminViewGrantsRepository.upsertViews).toHaveBeenCalledWith(
			"target-1",
			["overview", "users"],
			"admin-1",
			ROLE_TX,
		);
		expect(adminRepository.withUserTransaction).toHaveBeenCalledWith(
			"target-1",
			expect.any(Function),
		);
		expect(adminRepository.findUserAccess).toHaveBeenCalledWith(
			"target-1",
			ROLE_TX,
		);
		expect(adminViewGrantsRepository.deleteViews).not.toHaveBeenCalled();
	});

	it("de-duplicates and filters unknown support views before writing", async () => {
		const { adminViewGrantsRepository, service } = setupRoleMutation();
		const views = [
			"users",
			"removed-view",
			"users",
			"academy",
		] as unknown as NonNullable<AdminSetRoleInput["views"]>;

		await service.setRole("admin-1", "target-1", {
			role: "support",
			views,
		});

		expect(adminViewGrantsRepository.upsertViews).toHaveBeenCalledWith(
			"target-1",
			["users", "academy"],
			"admin-1",
			ROLE_TX,
		);
	});

	it("deletes stale grants when changing away from support", async () => {
		const { adminViewGrantsRepository, service } = setupRoleMutation("support");

		await service.setRole("admin-1", "target-1", { role: "user" });

		expect(adminViewGrantsRepository.deleteViews).toHaveBeenCalledWith(
			"target-1",
			ROLE_TX,
		);
		expect(adminViewGrantsRepository.upsertViews).not.toHaveBeenCalled();
	});

	it("keeps the self-role-change rejection ahead of writes", async () => {
		const { adminRepository, adminViewGrantsRepository, service } =
			setupRoleMutation("admin");

		await expect(
			service.setRole("admin-1", "admin-1", { role: "support" }),
		).rejects.toThrow("Admins cannot change their own role");
		expect(adminRepository.findUserAccess).not.toHaveBeenCalled();
		expect(adminRepository.updateUserRole).not.toHaveBeenCalled();
		expect(adminViewGrantsRepository.upsertViews).not.toHaveBeenCalled();
		expect(adminViewGrantsRepository.deleteViews).not.toHaveBeenCalled();
	});
});

describe("AdminUsersService.setAdminViews", () => {
	it("upserts views only for a support target", async () => {
		const { adminRepository, adminViewGrantsRepository, service } =
			setupRoleMutation("user,support");

		await service.setAdminViews("admin-1", "target-1", {
			views: ["feedback", "conversations"],
		});

		expect(adminViewGrantsRepository.upsertViews).toHaveBeenCalledWith(
			"target-1",
			["feedback", "conversations"],
			"admin-1",
			ROLE_TX,
		);
		expect(adminRepository.withUserTransaction).toHaveBeenCalledWith(
			"target-1",
			expect.any(Function),
		);
		expect(adminRepository.findUserAccess).toHaveBeenCalledWith(
			"target-1",
			ROLE_TX,
		);
	});

	it("de-duplicates and filters unknown view updates before writing", async () => {
		const { adminViewGrantsRepository, service } = setupRoleMutation("support");
		const views = [
			"feedback",
			"removed-view",
			"feedback",
			"conversations",
		] as unknown as AdminSetAdminViewsInput["views"];

		await service.setAdminViews("admin-1", "target-1", { views });

		expect(adminViewGrantsRepository.upsertViews).toHaveBeenCalledWith(
			"target-1",
			["feedback", "conversations"],
			"admin-1",
			ROLE_TX,
		);
	});

	it.each([
		"user",
		"admin",
		"support,admin",
	])("rejects a non-support target stored as %s", async (role) => {
		const { adminViewGrantsRepository, service } = setupRoleMutation(role);

		await expect(
			service.setAdminViews("admin-1", "target-1", {
				views: ["overview"],
			}),
		).rejects.toThrow("Only support accounts have admin views");
		expect(adminViewGrantsRepository.upsertViews).not.toHaveBeenCalled();
	});
});

describe("AdminUsersService.grantCredits", () => {
	const TARGET_ID = "target-1";
	const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
	const DETAIL = mapAdminUserDetail(
		{
			banReason: null,
			banned: false,
			countryCode: null,
			createdAt: PROJECT_CREATED_AT,
			creditsBalance: 0,
			creditsConsumed: 0,
			email: "target@example.com",
			emailVerified: true,
			id: TARGET_ID,
			image: null,
			isPaidOwner: false,
			starterPass: null,
			lastSeenAt: null,
			name: "Target",
			phone: null,
			plan: null,
			projectsCount: 0,
			role: "user",
			updatedAt: PROJECT_UPDATED_AT,
		},
		null,
		[],
		[],
		{ meteredOperations: 0, totalCostUsdMicros: 0 },
		null,
	);

	// getUserDetail has its own specs above. Here it only returns a fixed detail.
	class GrantOnlyAdminUsersService extends AdminUsersService {
		override async getUserDetail(): Promise<AdminUserDetail> {
			return DETAIL;
		}
	}

	function setupGrant(targetId: string) {
		const findUserAccess = vi
			.fn<AdminRepository["findUserAccess"]>()
			.mockResolvedValue({ id: targetId, role: "user" });
		const grant = vi.fn<CreditsService["grant"]>();
		const adminRepository: Pick<AdminRepository, "findUserAccess"> = {
			findUserAccess,
		};
		const creditsService: Pick<CreditsService, "grant"> = { grant };
		const grantIfAbsent = vi.fn<StarterPassesRepository["grantIfAbsent"]>();
		const starterPasses: Pick<
			StarterPassesRepository,
			"findLive" | "grantIfAbsent" | "revokeLive"
		> = {
			findLive: vi.fn<StarterPassesRepository["findLive"]>(),
			grantIfAbsent,
			revokeLive: vi.fn<StarterPassesRepository["revokeLive"]>(),
		};
		const service = new GrantOnlyAdminUsersService(
			// SAFETY: grantCredits and a rejected grantStarterPass read only findUserAccess here.
			adminRepository as AdminRepository,
			// SAFETY: grantCredits never reads organizations.
			{} as AdminOrganizationsRepository,
			// SAFETY: grantCredits calls only grant on the credits service.
			creditsService as CreditsService,
			// SAFETY: grantCredits never reads view grants.
			{} as AdminViewGrantsRepository,
			starterPasses,
			{ dispatchIfFunded: async () => undefined },
		);

		return { grant, grantIfAbsent, service };
	}

	it.each([
		"support",
		"user,support",
	])("rejects a self-grant by a %s account before the credit write", async (role) => {
		const { grant, service } = setupGrant(TARGET_ID);

		await expect(
			service.grantCredits({ id: TARGET_ID, role }, TARGET_ID, {
				amount: 10,
				requestId: REQUEST_ID,
			}),
		).rejects.toBeInstanceOf(BadRequestException);
		expect(grant).not.toHaveBeenCalled();
	});

	it.each([
		"support",
		"user,support",
	])("rejects a Starter pass self-grant by a %s account before the pass write", async (role) => {
		const { grantIfAbsent, service } = setupGrant(TARGET_ID);

		await expect(
			service.grantStarterPass({ id: TARGET_ID, role }, TARGET_ID, {
				note: "My own pass",
			}),
		).rejects.toBeInstanceOf(BadRequestException);
		expect(grantIfAbsent).not.toHaveBeenCalled();
	});

	it("lets support grant to another user and records the granter", async () => {
		const { grant, service } = setupGrant(TARGET_ID);

		await expect(
			service.grantCredits({ id: "support-1", role: "support" }, TARGET_ID, {
				amount: 2.5,
				reason: "Refund for a failed build",
				requestId: REQUEST_ID,
			}),
		).resolves.toBe(DETAIL);
		// 2.5 decimal credits reach the ledger as 250 centi-credits.
		expect(grant).toHaveBeenCalledWith(
			{ type: "user", userId: TARGET_ID },
			250,
			{
				bucket: "promo",
				idempotencyKey: `admin-grant:${TARGET_ID}:${REQUEST_ID}`,
				meta: {
					grantedBy: "support-1",
					note: "Refund for a failed build",
					reason: "admin_grant",
				},
			},
		);
	});

	it("lets an admin grant to the admin's own account", async () => {
		const { grant, service } = setupGrant("admin-1");

		await service.grantCredits(
			{ id: "admin-1", role: "user,admin" },
			"admin-1",
			{
				amount: 10,
				requestId: REQUEST_ID,
			},
		);

		expect(grant).toHaveBeenCalledOnce();
	});
});

describe("AdminUsersService.setBanned", () => {
	it.each([
		"support",
		"user,support",
		"admin",
	])("refuses to ban a staff account stored as %s", async (role) => {
		const adminRepository = {
			deleteUserSessions: vi.fn(),
			findUserAccess: vi.fn().mockResolvedValue({ id: "target-1", role }),
			setUserBanned: vi.fn(),
		};
		const service = new AdminUsersService(
			adminRepository as unknown as AdminRepository,
			{} as AdminOrganizationsRepository,
			{} as CreditsService,
			{} as AdminViewGrantsRepository,
			// SAFETY: these cases never read or write a Starter pass.
			{} as StarterPassesRepository,
			{ dispatchIfFunded: async () => undefined },
		);

		await expect(
			service.setBanned("admin-1", "target-1", { banned: true }),
		).rejects.toThrow("Staff accounts cannot be banned");
		expect(adminRepository.setUserBanned).not.toHaveBeenCalled();
		expect(adminRepository.deleteUserSessions).not.toHaveBeenCalled();
	});

	// After a ban, an unban must not give an agent that a thief connected its access back.
	it.each([
		{ banned: true, expectedCalls: [["target-1"]] },
		{ banned: false, expectedCalls: [] },
	])("banned $banned deletes the OAuth grants $expectedCalls", async ({
		banned,
		expectedCalls,
	}) => {
		const deleteUserOAuthGrants =
			vi.fn<AdminRepository["deleteUserOAuthGrants"]>();
		const adminRepository: Pick<
			AdminRepository,
			| "deleteUserOAuthGrants"
			| "deleteUserSessions"
			| "findUserAccess"
			| "readTransaction"
			| "setUserBanned"
		> = {
			deleteUserOAuthGrants,
			deleteUserSessions: vi.fn(),
			findUserAccess: vi
				.fn<AdminRepository["findUserAccess"]>()
				.mockResolvedValue({ id: "target-1", role: "user" }),
			// The detail read after the change has its own specs. This fake skips it.
			readTransaction: vi.fn(),
			setUserBanned: vi.fn(),
		};
		const service = new AdminUsersService(
			// SAFETY: setBanned calls only these five methods. The fake readTransaction runs no detail read.
			adminRepository as AdminRepository,
			// SAFETY: setBanned never reads organizations.
			{} as AdminOrganizationsRepository,
			// SAFETY: setBanned never reads credits.
			{} as CreditsService,
			// SAFETY: only the skipped detail read uses view grants.
			{} as AdminViewGrantsRepository,
			// SAFETY: these cases never read or write a Starter pass.
			{} as StarterPassesRepository,
			{ dispatchIfFunded: async () => undefined },
		);

		await service.setBanned("admin-1", "target-1", { banned });

		expect(deleteUserOAuthGrants.mock.calls).toEqual(expectedCalls);
	});
});
