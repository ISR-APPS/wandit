import { creditsToCentiCredits } from "@wandit/contracts";
import { describe, expect, it, vi } from "vitest";

import type { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import type {
	StarterPassesRepository,
	StarterPassRow,
} from "../../../billing/infrastructure/persistence/starter-passes.repository";
import type {
	CreditsService,
	SettledCreditBalance,
} from "../../../credits/application/services/credits.service";
import { BackendLimitReachedError } from "../../domain/errors/backend-limit-reached.error";
import type { ProvisionBackendTaskStarter } from "../../domain/ports/provision-backend-task-starter";
import type { V2EnvSource } from "../../infrastructure/env/v2-env";
import type {
	AppBackendRow,
	AppBackendsRepository,
} from "../../infrastructure/persistence/app-backends.repository";
import type { TurnProjectRepository } from "../../infrastructure/persistence/turn-project.repository";
import { BackendsService } from "./backends.service";

const INPUT = {
	countryCode: "DE",
	organizationId: null,
	userId: "user-1",
} as const;

function backendRow(overrides: Partial<AppBackendRow> = {}): AppBackendRow {
	return {
		anonKey: null,
		dbHost: null,
		failureCode: null,
		id: "backend-1",
		orgId: null,
		organizationId: null,
		projectId: "project-1",
		ref: null,
		region: "eu-west-3",
		requestKey: "request-1",
		status: "creating",
		triggerRunId: null,
		userId: "user-1",
		...overrides,
	};
}

function starterPassRow(): StarterPassRow {
	return {
		createdAt: new Date("2026-10-01T00:00:00.000Z"),
		grantedByUserId: null,
		id: "pass-1",
		note: null,
		organizationId: null,
		receiptId: "receipt-1",
		revokedAt: null,
		revokedByUserId: null,
		revokedReason: null,
		source: "stripe",
		userId: "user-1",
	};
}

function settledBalanceSnapshot(settledBalance: number): SettledCreditBalance {
	return {
		balance: settledBalance,
		plan: 0,
		promo: 0,
		settledBalance,
		settledPlan: 0,
		settledPromo: 0,
		settledTopup: settledBalance,
		starterPassRequired: false,
		topup: settledBalance,
	};
}

function setup(
	envOverrides: Partial<V2EnvSource> = {},
	/** `projects.framework` of the project; a desktop app gets no backend. */
	framework = "web-app",
) {
	// The payer's owned backends the locked write counts; a spec sets it.
	const owned = { count: 0 };
	// The stored row. The locked write reads and writes it one call at a
	// time, like the per-payer lock of the repository.
	const store: { row: AppBackendRow | null } = { row: null };
	const backends = {
		findByProjectId: vi.fn<AppBackendsRepository["findByProjectId"]>(
			async () => store.row,
		),
		// Like the repository: a row that is not `error` answers `exists`;
		// else the plan rule runs on the count, then the insert or the retry.
		writeCreatingWithinLimit: vi.fn<
			AppBackendsRepository["writeCreatingWithinLimit"]
		>(async (input, _owner, check) => {
			const existing = store.row;
			if (existing !== null && existing.status !== "error") {
				return { kind: "exists", row: existing };
			}
			const entitlement = check(owned.count);
			if (!entitlement.allowed) {
				return { kind: "refused", refusal: entitlement };
			}
			const row = backendRow({
				...existing,
				...input,
				failureCode: null,
				status: "creating",
			});
			store.row = row;
			return { kind: existing === null ? "inserted" : "retried", row };
		}),
		markError: vi.fn<AppBackendsRepository["markError"]>(async () => undefined),
		setTriggerRunId: vi.fn<AppBackendsRepository["setTriggerRunId"]>(
			async () => undefined,
		),
	};
	const starter = {
		start: vi.fn<ProvisionBackendTaskStarter["start"]>(async () => ({
			runId: "run-1",
		})),
	};
	const v2Env: V2EnvSource = {
		SUPABASE_PLATFORM_ORG_ID: "org-slug",
		SUPABASE_PLATFORM_TOKEN: "token",
		V2_HARNESS: "claude-code",
		...envOverrides,
	};

	// Default: a paid payer with 100 settled credits (10 backend slots).
	const paidOwners = {
		isPaidOwner: vi.fn<PaidOwnerRepository["isPaidOwner"]>(async () => true),
	};
	const starterPasses = {
		findLive: vi.fn<StarterPassesRepository["findLive"]>(async () => null),
	};
	const credits = {
		getSettledBalance: vi.fn<CreditsService["getSettledBalance"]>(async () =>
			settledBalanceSnapshot(creditsToCentiCredits(100)),
		),
	};

	const projects = {
		findForTurn: vi.fn<TurnProjectRepository["findForTurn"]>(async () => ({
			engine: "v2_app",
			framework,
			languages: ["en"],
			networkAllowedHosts: [],
			organizationId: null,
			starterTemplateId: null,
			suspendedReasonCode: null,
			templateVersion: "1.0.0",
			userId: "user-1",
		})),
	};

	const service = new BackendsService(
		backends,
		starter,
		v2Env,
		paidOwners,
		projects,
		starterPasses,
		credits,
	);

	return {
		backends,
		credits,
		owned,
		paidOwners,
		service,
		starter,
		starterPasses,
		store,
	};
}

describe("BackendsService.provisionBackend", () => {
	it.each([
		{ unset: "SUPABASE_PLATFORM_TOKEN" },
		{ unset: "SUPABASE_PLATFORM_ORG_ID" },
	] as const)("answers null and writes nothing when $unset is unset", async ({
		unset,
	}) => {
		const { backends, service, starter } = setup({ [unset]: undefined });

		const row = await service.provisionBackend("project-1", INPUT);

		expect(row).toBeNull();
		expect(backends.findByProjectId).not.toHaveBeenCalled();
		expect(backends.writeCreatingWithinLimit).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("answers null and writes nothing for a desktop project", async () => {
		const { backends, service, starter } = setup({}, "desktop-app");

		const row = await service.provisionBackend("project-1", INPUT);

		expect(row).toBeNull();
		expect(backends.writeCreatingWithinLimit).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("answers the existing row and starts nothing on a second call", async () => {
		const { backends, service, starter, store } = setup();
		const existing = backendRow({ status: "active" });
		store.row = existing;

		const row = await service.provisionBackend("project-1", INPUT);

		expect(row).toBe(existing);
		expect(backends.writeCreatingWithinLimit).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("moves an error row to creating once and starts one run with the new key", async () => {
		const { service, starter, store } = setup();
		store.row = backendRow({
			failureCode: "backend_provision_timeout",
			ref: "abcdefghijklmnopqrst",
			status: "error",
		});

		const row = await service.provisionBackend("project-1", INPUT);

		expect(row).toMatchObject({
			failureCode: null,
			ref: "abcdefghijklmnopqrst",
			status: "creating",
		});
		expect(row?.requestKey).not.toBe("request-1");
		expect(starter.start).toHaveBeenCalledTimes(1);
		expect(starter.start).toHaveBeenCalledWith({
			projectId: "project-1",
			requestKey: row?.requestKey,
		});
	});

	it("provisions when the owner is under the plan limit", async () => {
		const { backends, service, starter } = setup();

		await service.provisionBackend("project-1", INPUT);

		expect(backends.writeCreatingWithinLimit).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "project-1" }),
			{ type: "user", userId: "user-1" },
			expect.any(Function),
		);
		expect(starter.start).toHaveBeenCalledTimes(1);
	});

	it.each([
		{
			expectedLimit: 10,
			expectedPlan: "pro",
			hasStarterPass: false,
			isPaidOwner: true,
			name: "paid personal payer with 100 credits ($10) allows 10 backends",
			settledCredits: 100,
		},
		{
			expectedLimit: 50,
			expectedPlan: "pro",
			hasStarterPass: false,
			isPaidOwner: true,
			name: "paid personal payer with 500 credits allows 50 backends",
			settledCredits: 500,
		},
		{
			expectedLimit: 50,
			expectedPlan: "pro",
			hasStarterPass: false,
			isPaidOwner: true,
			name: "paid personal payer with 1,000 credits caps at 50 backends",
			settledCredits: 1_000,
		},
		{
			expectedLimit: 1,
			expectedPlan: "pro",
			hasStarterPass: false,
			isPaidOwner: true,
			name: "paid personal payer with 5 credits keeps the 1-backend minimum",
			settledCredits: 5,
		},
		{
			expectedLimit: 1,
			expectedPlan: "pro",
			hasStarterPass: true,
			isPaidOwner: false,
			name: "Starter pass holder gets 1 backend slot",
			settledCredits: 20,
		},
	])("$name", async ({
		expectedLimit,
		expectedPlan,
		hasStarterPass,
		isPaidOwner,
		settledCredits,
	}) => {
		const { credits, owned, paidOwners, service, starter, starterPasses } =
			setup();
		paidOwners.isPaidOwner.mockResolvedValue(isPaidOwner);
		starterPasses.findLive.mockResolvedValue(
			hasStarterPass ? starterPassRow() : null,
		);
		credits.getSettledBalance.mockResolvedValue(
			settledBalanceSnapshot(creditsToCentiCredits(settledCredits)),
		);

		// One slot below the limit provisions cleanly.
		owned.count = expectedLimit - 1;
		await service.provisionBackend("project-1", INPUT);
		expect(starter.start).toHaveBeenCalledTimes(1);

		// At the limit, a second project refuses with BACKEND_LIMIT_REACHED.
		const atLimit = setup();
		atLimit.paidOwners.isPaidOwner.mockResolvedValue(isPaidOwner);
		atLimit.starterPasses.findLive.mockResolvedValue(
			hasStarterPass ? starterPassRow() : null,
		);
		atLimit.credits.getSettledBalance.mockResolvedValue(
			settledBalanceSnapshot(creditsToCentiCredits(settledCredits)),
		);
		atLimit.owned.count = expectedLimit;

		const failure = await atLimit.service
			.provisionBackend("project-2", INPUT)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BackendLimitReachedError);
		// SAFETY: toBeInstanceOf above proves the type.
		const refusal = failure as BackendLimitReachedError;
		expect(refusal.getStatus()).toBe(403);
		expect(refusal.getResponse()).toEqual({
			code: "BACKEND_LIMIT_REACHED",
			details: { limit: expectedLimit, plan: expectedPlan },
			message: `Backend limit reached: this workspace allows ${expectedLimit}`,
		});
		expect(atLimit.starter.start).not.toHaveBeenCalled();

		// Only the branch needed for the payer runs its secondary lookup.
		if (isPaidOwner) {
			expect(atLimit.credits.getSettledBalance).toHaveBeenCalledTimes(1);
			expect(atLimit.starterPasses.findLive).not.toHaveBeenCalled();
		} else {
			expect(atLimit.starterPasses.findLive).toHaveBeenCalledTimes(1);
			expect(atLimit.credits.getSettledBalance).not.toHaveBeenCalled();
		}
	});

	it("refuses the first backend of a free payer without a Starter pass", async () => {
		const { credits, paidOwners, service, starter, starterPasses } = setup();
		paidOwners.isPaidOwner.mockResolvedValue(false);
		starterPasses.findLive.mockResolvedValue(null);

		const failure = await service
			.provisionBackend("project-1", INPUT)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BackendLimitReachedError);
		// SAFETY: toBeInstanceOf above proves the type.
		const refusal = failure as BackendLimitReachedError;
		expect(refusal.getResponse()).toEqual({
			code: "BACKEND_LIMIT_REACHED",
			details: { limit: 0, plan: "starter" },
			message: "Backend limit reached: this workspace allows 0",
		});
		expect(starter.start).not.toHaveBeenCalled();
		expect(credits.getSettledBalance).not.toHaveBeenCalled();
	});

	it("provisions a free payer when BACKEND_LIMIT_OFF is on", async () => {
		const { paidOwners, service, starter } = setup({
			BACKEND_LIMIT_OFF: true,
		});
		paidOwners.isPaidOwner.mockResolvedValue(false);

		await service.provisionBackend("project-1", INPUT);

		expect(starter.start).toHaveBeenCalledTimes(1);
	});

	it("counts and reads the paid-owner rule of the org for an org project", async () => {
		const { backends, paidOwners, service } = setup();

		await service.provisionBackend("project-1", {
			...INPUT,
			organizationId: "org-1",
		});

		expect(backends.writeCreatingWithinLimit.mock.calls[0]?.[1]).toEqual({
			organizationId: "org-1",
			type: "org",
		});
		expect(paidOwners.isPaidOwner).toHaveBeenCalledWith({
			organizationId: "org-1",
			type: "org",
		});
	});

	it("inserts eu-central-1 for a German user and starts the task", async () => {
		const { backends, service, starter } = setup();

		const row = await service.provisionBackend("project-1", INPUT);

		const inserted = backends.writeCreatingWithinLimit.mock.calls[0]?.[0];
		if (!inserted) {
			throw new Error("writeCreatingWithinLimit was not called");
		}
		expect(inserted).toMatchObject({
			organizationId: null,
			projectId: "project-1",
			region: "eu-central-1",
			userId: "user-1",
		});
		expect(inserted.requestKey).toMatch(/^[0-9a-f-]{36}$/u);
		expect(starter.start).toHaveBeenCalledWith({
			projectId: "project-1",
			requestKey: inserted.requestKey,
		});
		expect(backends.setTriggerRunId).toHaveBeenCalledWith("project-1", "run-1");
		expect(row).toMatchObject({ requestKey: inserted.requestKey });
	});

	it("lets SUPABASE_PLATFORM_REGION override the picked region", async () => {
		const { backends, service } = setup({
			SUPABASE_PLATFORM_REGION: "eu-west-1",
		});

		await service.provisionBackend("project-1", INPUT);

		expect(backends.writeCreatingWithinLimit.mock.calls[0]?.[0]).toMatchObject({
			region: "eu-west-1",
		});
	});

	it("inserts the picked region when the override is invalid", async () => {
		const { backends, service } = setup({
			SUPABASE_PLATFORM_REGION: "moon-1",
		});

		await service.provisionBackend("project-1", INPUT);

		expect(backends.writeCreatingWithinLimit.mock.calls[0]?.[0]).toMatchObject({
			region: "eu-central-1",
		});
	});

	it("answers the winner's row and starts nothing when a concurrent create won", async () => {
		const { backends, service, starter } = setup();
		const winner = backendRow({ requestKey: "other-key" });
		backends.writeCreatingWithinLimit.mockResolvedValue({
			kind: "exists",
			row: winner,
		});

		const row = await service.provisionBackend("project-1", INPUT);

		expect(row).toBe(winner);
		expect(starter.start).not.toHaveBeenCalled();
		expect(backends.setTriggerRunId).not.toHaveBeenCalled();
	});

	it("throws and starts nothing when the insert throws", async () => {
		const { backends, service, starter } = setup();
		backends.writeCreatingWithinLimit.mockRejectedValue(
			new Error("app_backends insert returned no row for project project-1"),
		);

		await expect(service.provisionBackend("project-1", INPUT)).rejects.toThrow(
			"app_backends insert returned no row for project project-1",
		);
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("marks the row backend_provision_start_failed and answers it when the start throws", async () => {
		const { backends, service, starter } = setup();
		const failed = backendRow({
			failureCode: "backend_provision_start_failed",
			status: "error",
		});
		backends.findByProjectId
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(failed);
		starter.start.mockRejectedValue(new Error("trigger down"));

		const row = await service.provisionBackend("project-1", INPUT);

		expect(row).toBe(failed);
		const requestKey =
			backends.writeCreatingWithinLimit.mock.calls[0]?.[0].requestKey;
		expect(backends.markError).toHaveBeenCalledWith("project-1", requestKey, {
			error: "trigger down",
			failureCode: "backend_provision_start_failed",
			failureKind: "internal",
			failureProvider: null,
			failureProviderMessage: null,
			failureRequestId: null,
			failureSource: "task",
			sentryEventId: null,
		});
		expect(backends.setTriggerRunId).not.toHaveBeenCalled();
	});

	it("keeps the queued backend creating when the run id write fails", async () => {
		const { backends, service } = setup();
		backends.setTriggerRunId.mockRejectedValue(new Error("pool timeout"));

		const row = await service.provisionBackend("project-1", INPUT);

		// Trigger accepted the run, so an error row would make that run skip.
		expect(backends.markError).not.toHaveBeenCalled();
		expect(row).toMatchObject({ status: "creating" });
	});
});
