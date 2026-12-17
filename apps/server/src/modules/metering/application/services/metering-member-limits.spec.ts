import { describe, expect, it, vi } from "vitest";
import type { CreditsService } from "../../../credits/application/services/credits.service";
import { InsufficientCreditsError } from "../../../credits/domain/errors/insufficient-credits.error";
import { MemberCreditLimitError } from "../../../credits/domain/errors/member-credit-limit.error";
import type { LifecycleEventsService } from "../../../lifecycle-events/application/services/lifecycle-events.service";
import type { OrganizationLimitsRepository } from "../../../workspaces/infrastructure/persistence/organization-limits.repository";
import {
	type AiUsageEvent,
	type MeteringGateway,
	ProjectSpendCapError,
} from "../../domain/metering";
import { OPERATION_REGISTRY } from "../../domain/operation-registry";
import type { MeteringRepository } from "../../infrastructure/persistence/metering.repository";
import { MeteringService } from "./metering.service";
import type { ModelPricingService } from "./model-pricing.service";

const ORG_ID = "org_1";
const ACTOR = "user_member";
const OWNER = "user_owner";

type LimitsSetup = {
	/** The row that `findEventById` returns: a parent event, or a hold that is not reserved any more. */
	eventById?: Partial<AiUsageEvent> | null;
	limitCredits?: number | null;
	/** The row that `reportLiveSpend` returns. Undefined means the hold is not reserved. */
	liveSpendEvent?: Partial<AiUsageEvent>;
	/** Id of the owner's personal workspace. Its limit rows bind the pool members. */
	personalOrganizationId?: string;
	/** The project spend of the operation that `operationSpendCredits` returns, in cc. */
	projectSpent?: number;
	spent?: number;
	/** The spendable balance and the build admission balance of the pool before any reserve, in cc. A fake reserve debit lowers it. */
	spendable?: number;
	/** The row that the idempotency-key lookup returns. */
	storedEvent?: Partial<AiUsageEvent>;
};

function buildService(setup: LimitsSetup) {
	const insertedEvents: Record<string, unknown>[] = [];
	const consumeCalls: unknown[][] = [];

	const repository = {
		acquireOperationLock: vi.fn(async () => undefined),
		findEventById: vi.fn(async () => setup.eventById ?? null),
		findEventByIdempotencyKey: vi.fn(async () => setup.storedEvent ?? null),
		insertEvent: vi.fn(async (input: Record<string, unknown>) => {
			insertedEvents.push(input);
			return { ...input, createdAt: new Date() };
		}),
		operationSpendCredits: vi.fn(async () => setup.projectSpent ?? 0),
		reportLiveSpend: vi.fn(async () => setup.liveSpendEvent ?? null),
		transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({ tx: true }),
		),
	} as unknown as MeteringRepository;

	let spendable = setup.spendable ?? 0;
	const credits = {
		consume: vi.fn(async (...args: Parameters<CreditsService["consume"]>) => {
			consumeCalls.push(args);
			spendable -= args[1];
			return [];
		}),
		getBuildAdmissionBalance: vi.fn(async () => spendable),
		getSpendableBalance: vi.fn(async () => spendable),
	} as unknown as CreditsService;

	const limits = {
		findPersonalOrganizationId: vi.fn(
			async () => setup.personalOrganizationId ?? null,
		),
		resolveMemberLimit: vi.fn(
			async (_org: string, _user: string, exempt: boolean) =>
				setup.limitCredits === undefined || setup.limitCredits === null
					? { limitCredits: null, source: "none" as const }
					: exempt
						? { limitCredits: null, source: "none" as const }
						: {
								limitCredits: setup.limitCredits,
								source: "org-default" as const,
							},
		),
		sumMemberSpendThisMonth: vi.fn(async () => setup.spent ?? 0),
		sumPersonalPoolMemberSpendThisMonth: vi.fn(async () => setup.spent ?? 0),
	} as unknown as OrganizationLimitsRepository;

	const service = new MeteringService(
		repository,
		credits,
		{} as ModelPricingService,
		{} as MeteringGateway,
		limits,
		{ enqueueCreditThresholds: vi.fn() } as unknown as LifecycleEventsService,
		{ dispatchIfOutOfCredits: async () => undefined },
	);

	return { consumeCalls, credits, insertedEvents, limits, service };
}

function estimate(credits = 500) {
	return {
		credits,
		idempotencyKey: `k-${credits}`,
	};
}

describe("metering member limits + org subjects", () => {
	it("reserves under the org payer, stamping actor and organization", async () => {
		const { consumeCalls, insertedEvents, service } = buildService({});

		const outcome = await service.reserveWithReplay(
			"chat",
			{ actorUserId: ACTOR, organizationId: ORG_ID },
			estimate(),
		);

		expect(outcome.replayed).toBe(false);
		expect(consumeCalls[0]?.[0]).toEqual({
			organizationId: ORG_ID,
			type: "org",
		});
		expect(consumeCalls[0]?.[2]).toMatchObject({ actorUserId: ACTOR });
		expect(insertedEvents[0]).toMatchObject({
			organizationId: ORG_ID,
			userId: ACTOR,
		});
	});

	it("keeps personal reserves byte-identical: user payer, org NULL", async () => {
		const { consumeCalls, insertedEvents, limits, service } = buildService({});

		await service.reserveWithReplay("chat", { actorUserId: ACTOR }, estimate());

		expect(consumeCalls[0]?.[0]).toEqual({ type: "user", userId: ACTOR });
		expect(insertedEvents[0]).toMatchObject({
			organizationId: null,
			payerUserId: null,
			userId: ACTOR,
		});
		// Personal scope never consults org limits.
		expect(limits.resolveMemberLimit).not.toHaveBeenCalled();
	});

	it("rejects a reserve that would exceed the member's monthly limit", async () => {
		const { insertedEvents, service } = buildService({
			limitCredits: 1000,
			spent: 700,
		});

		await expect(
			service.reserveWithReplay(
				"chat",
				{ actorUserId: ACTOR, organizationId: ORG_ID },
				estimate(500),
			),
		).rejects.toBeInstanceOf(MemberCreditLimitError);
		// The event insert never happens; the debit rolls back with the tx.
		expect(insertedEvents).toHaveLength(0);
	});

	it("allows a reserve that exactly reaches the limit", async () => {
		const { service } = buildService({ limitCredits: 1200, spent: 700 });

		const outcome = await service.reserveWithReplay(
			"chat",
			{ actorUserId: ACTOR, organizationId: ORG_ID },
			estimate(500),
		);

		expect(outcome.replayed).toBe(false);
	});

	it("carries limit details for the UI on the error", async () => {
		const { service } = buildService({ limitCredits: 1000, spent: 900 });

		const failure = await service
			.reserveWithReplay(
				"chat",
				{ actorUserId: ACTOR, organizationId: ORG_ID },
				estimate(500),
			)
			.then(
				() => null,
				(error: unknown) => error,
			);

		expect(failure).toBeInstanceOf(MemberCreditLimitError);
		const response = (failure as MemberCreditLimitError).getResponse();
		expect(response).toMatchObject({
			code: "MEMBER_CREDIT_LIMIT_REACHED",
			// The error converts centi-credit inputs to decimal display credits.
			details: {
				limitCredits: 10,
				payer: { isActor: false, kind: "org", organizationId: ORG_ID },
				requiredCredits: 5,
				spentCredits: 9,
			},
		});
	});

	it("exempt actors skip the org default limit", async () => {
		const { limits, service } = buildService({
			limitCredits: 100,
			spent: 10_000,
		});

		const outcome = await service.reserveWithReplay(
			"chat",
			{
				actorIsLimitExempt: true,
				actorUserId: ACTOR,
				organizationId: ORG_ID,
			},
			estimate(500),
		);

		expect(outcome.replayed).toBe(false);
		expect(limits.resolveMemberLimit).toHaveBeenCalledWith(
			ORG_ID,
			ACTOR,
			true,
			expect.anything(),
		);
	});

	it("rejects a cross-payer parent (org child of a personal parent)", async () => {
		const { service } = buildService({
			eventById: {
				id: "parent-1",
				operation: "chat",
				organizationId: null,
				status: "reserved",
				userId: ACTOR,
			},
		});

		await expect(
			service.reserveWithReplay(
				"image",
				{ actorUserId: ACTOR, organizationId: ORG_ID },
				{
					credits: OPERATION_REGISTRY.image.reserveFloorCredits,
					idempotencyKey: "child-key",
					parentEventId: "parent-1",
				},
			),
		).rejects.toThrow(/another owner/i);
	});

	it("accepts a same-org parent even when a different member continues", async () => {
		const { service } = buildService({
			eventById: {
				id: "parent-1",
				operation: "chat",
				organizationId: ORG_ID,
				status: "reserved",
				userId: "user_other_member",
			},
		});

		const outcome = await service.reserveWithReplay(
			"image",
			{ actorUserId: ACTOR, organizationId: ORG_ID },
			{
				credits: OPERATION_REGISTRY.image.reserveFloorCredits,
				idempotencyKey: "child-key-2",
				parentEventId: "parent-1",
			},
		);

		expect(outcome.replayed).toBe(false);
	});
	it("debits the owner's pool when a member reserves in a shared personal workspace", async () => {
		const { consumeCalls, insertedEvents, service } = buildService({});

		await service.reserveWithReplay(
			"chat",
			{ actorUserId: ACTOR, payerUserId: OWNER },
			estimate(),
		);

		expect(consumeCalls[0]?.[0]).toEqual({ type: "user", userId: OWNER });
		expect(consumeCalls[0]?.[2]).toMatchObject({ actorUserId: ACTOR });
		// The row keeps the member as actor and names the owner as payer.
		expect(insertedEvents[0]).toMatchObject({
			organizationId: null,
			payerUserId: OWNER,
			userId: ACTOR,
		});
	});

	it("applies the owner's personal workspace limit to a member of the personal pool", async () => {
		const { insertedEvents, limits, service } = buildService({
			limitCredits: 1000,
			personalOrganizationId: "org_personal",
			spent: 900,
		});

		const failure = await service
			.reserveWithReplay(
				"chat",
				{ actorUserId: ACTOR, payerUserId: OWNER },
				estimate(500),
			)
			.then(
				() => null,
				(error: unknown) => error,
			);

		if (!(failure instanceof MemberCreditLimitError)) {
			throw new Error("Expected a MemberCreditLimitError");
		}
		expect(failure.getResponse()).toMatchObject({
			details: {
				payer: { isActor: false, kind: "user", organizationId: null },
			},
		});
		expect(limits.resolveMemberLimit).toHaveBeenCalledWith(
			"org_personal",
			ACTOR,
			false,
			expect.anything(),
		);
		expect(limits.sumPersonalPoolMemberSpendThisMonth).toHaveBeenCalledWith(
			OWNER,
			ACTOR,
			expect.any(Date),
			expect.anything(),
		);
		expect(insertedEvents).toHaveLength(0);
	});

	it("never limits the owner in the own personal pool", async () => {
		const { insertedEvents, limits, service } = buildService({
			limitCredits: 100,
			personalOrganizationId: "org_personal",
			spent: 10_000,
		});

		const outcome = await service.reserveWithReplay(
			"chat",
			{ actorUserId: OWNER, payerUserId: OWNER },
			estimate(500),
		);

		expect(outcome.replayed).toBe(false);
		expect(limits.findPersonalOrganizationId).not.toHaveBeenCalled();
		// Payer = actor keeps the pre-sharing row shape.
		expect(insertedEvents[0]).toMatchObject({
			payerUserId: null,
			userId: OWNER,
		});
	});

	it.each([
		{ matches: true, subject: { actorUserId: OWNER } },
		{ matches: false, subject: { actorUserId: ACTOR } },
	])("matches a member's event to the owner's pool, not the member's (subject actor $subject.actorUserId)", async ({
		matches,
		subject,
	}) => {
		const storedEvent = {
			organizationId: null,
			payerUserId: OWNER,
			userId: ACTOR,
		};
		const { service } = buildService({ storedEvent });

		const lookup = service.findByIdempotencyKey("k-1", subject);

		if (matches) {
			await expect(lookup).resolves.toEqual(storedEvent);
		} else {
			await expect(lookup).rejects.toThrow(/another payer/);
		}
	});
});

describe("project spend cap", () => {
	const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
	const capEstimate = {
		credits: 1_000,
		idempotencyKey: "app-ai:call-1",
		projectId: PROJECT_ID,
		projectSpendCap: {
			capCredits: 10_000,
			sinceUtc: new Date("2026-11-01T00:00:00.000Z"),
		},
	};
	// The first reserve of the same key, stored before the project reached the cap.
	const firstEvent = {
		attemptRef: null,
		chatId: null,
		estimatedCostUsdMicros: null,
		id: "event-first",
		idempotencyKey: capEstimate.idempotencyKey,
		messageId: null,
		model: null,
		operation: "app_ai_gateway" as const,
		organizationId: null,
		parentEventId: null,
		payerUserId: null,
		projectId: PROJECT_ID,
		provider: null,
		reservedCredits: 1_000,
		status: "reserved" as const,
		userId: ACTOR,
	};

	it.each([
		{ outcome: "reserves", projectSpent: 9_000, storedEvent: undefined },
		{ outcome: "refuses", projectSpent: 9_001, storedEvent: undefined },
		{ outcome: "replays", projectSpent: 10_000, storedEvent: firstEvent },
	])("$outcome a 1_000 cc hold when the project spent $projectSpent of 10_000 cc", async ({
		outcome,
		projectSpent,
		storedEvent,
	}) => {
		const { consumeCalls, insertedEvents, service } = buildService({
			projectSpent,
			storedEvent,
		});

		const reserve = service.reserveWithReplay(
			"app_ai_gateway",
			{ actorUserId: ACTOR },
			capEstimate,
		);

		if (outcome === "refuses") {
			await expect(reserve).rejects.toEqual(
				new ProjectSpendCapError(PROJECT_ID, 10_000, 9_001, "month"),
			);
			// The throw rolls the debit back with the transaction; no event exists.
			expect(insertedEvents).toHaveLength(0);
		} else if (outcome === "replays") {
			await expect(reserve).resolves.toMatchObject({
				event: { id: "event-first" },
				replayed: true,
			});
			expect(consumeCalls).toHaveLength(0);
		} else {
			await expect(reserve).resolves.toMatchObject({ replayed: false });
			expect(insertedEvents).toHaveLength(1);
		}
	});

	it("refuses with window 'day' when daily spend plus hold exceeds the daily cap", async () => {
		const { insertedEvents, service } = buildService({ projectSpent: 1_500 });

		const reserve = service.reserveWithReplay(
			"app_ai_gateway",
			{ actorUserId: ACTOR },
			{
				...capEstimate,
				credits: 600,
				projectDailySpendCap: {
					capCredits: 2_000,
					sinceUtc: new Date("2026-11-12T00:00:00.000Z"),
				},
			},
		);

		await expect(reserve).rejects.toEqual(
			new ProjectSpendCapError(PROJECT_ID, 2_000, 1_500, "day"),
		);
		expect(insertedEvents).toHaveLength(0);
	});
});

describe("live spend budget", () => {
	const openOrgHold = {
		createdAt: new Date(),
		id: "event-turn",
		liveSpendCredits: 600,
		organizationId: ORG_ID,
		payerUserId: null,
		reservedCredits: 1_400,
		status: "reserved" as const,
		userId: ACTOR,
	};

	it.each([
		{
			budget: { memberCredits: 4_400, poolCredits: 2_000 },
			name: "adds the unspent part of an open org hold back to the member budget",
			setup: { liveSpendEvent: openOrgHold, spent: 1_400 },
		},
		{
			budget: { memberCredits: null, poolCredits: 2_000 },
			name: "gives the personal owner no member budget",
			setup: {
				liveSpendEvent: { ...openOrgHold, organizationId: null, userId: OWNER },
				spent: 1_400,
			},
		},
		{
			budget: { memberCredits: 3_600, poolCredits: 2_000 },
			name: "adds nothing back for an open hold of an earlier month",
			setup: {
				liveSpendEvent: {
					...openOrgHold,
					createdAt: new Date("2000-01-31T23:59:00.000Z"),
				},
				spent: 1_400,
			},
		},
		{
			budget: { memberCredits: 4_000, poolCredits: 2_000 },
			name: "adds nothing back for a settled hold",
			setup: {
				eventById: { ...openOrgHold, finalCredits: 1_000, status: "settled" },
				spent: 1_000,
			},
		},
	] satisfies {
		budget: { memberCredits: number | null; poolCredits: number };
		name: string;
		setup: LimitsSetup;
	}[])("$name", async ({ budget, setup }) => {
		const { service } = buildService({
			...setup,
			limitCredits: 5_000,
			spendable: 2_000,
		});

		await expect(service.reportLiveSpend("event-turn", 600)).resolves.toEqual(
			budget,
		);
	});
});

describe("fixed build reserve", () => {
	it.each([
		{ outcome: "refuses", spendable: 2_000 },
		{ outcome: "reserves", spendable: 2_500 },
	])("$outcome a 2_500 cc desktop_build hold when the pool can spend $spendable cc", async ({
		outcome,
		spendable,
	}) => {
		const { insertedEvents, service } = buildService({ spendable });

		const reserve = service.reserveWithReplay(
			"desktop_build",
			{ actorUserId: ACTOR },
			{ credits: 2_500, idempotencyKey: "desktop-build:request-1" },
		);

		if (outcome === "refuses") {
			await expect(reserve).rejects.toBeInstanceOf(InsufficientCreditsError);
			// The throw rolls the debit back with the transaction; no event exists.
			expect(insertedEvents).toHaveLength(0);
		} else {
			await expect(reserve).resolves.toMatchObject({ replayed: false });
			expect(insertedEvents).toHaveLength(1);
		}
	});
});
