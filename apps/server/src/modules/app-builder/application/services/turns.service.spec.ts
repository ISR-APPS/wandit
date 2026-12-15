import { randomUUID } from "node:crypto";
import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	HttpException,
	HttpStatus,
	Logger,
	NotFoundException,
	ServiceUnavailableException,
} from "@nestjs/common";
import { env } from "@wandit/env/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import type { CreditsService } from "../../../credits/application/services/credits.service";
import type { ChatsRepository } from "../../../generation/infrastructure/persistence/chats.repository";
import type { MeteringService } from "../../../metering/application/services/metering.service";
import type { AiUsageEvent } from "../../../metering/domain/metering";
import { DEFAULT_USD_MICROS_PER_CREDIT } from "../../../metering/domain/model-pricing";
import {
	type ProjectScope,
	projectScopeFrom,
} from "../../../projects/domain/project-scope";
import type {
	ProjectQueryRow,
	ProjectsRepository,
} from "../../../projects/infrastructure/persistence/projects.repository";
import { BuilderTurnActiveError } from "../../domain/errors/builder-turn-active.error";
import type {
	TurnRunHandle,
	TurnTaskStartInput,
} from "../../domain/ports/turn-task-starter";
import type { V2EnvSource } from "../../infrastructure/env/v2-env";
import type { BuilderSessionsRepository } from "../../infrastructure/persistence/builder-sessions.repository";
import type {
	BuilderTurnRow,
	BuilderTurnsRepository,
} from "../../infrastructure/persistence/builder-turns.repository";
import type {
	LlmProxyRequestsRepository,
	LlmProxyTurnSum,
} from "../../infrastructure/persistence/llm-proxy-requests.repository";
import type { ProjectCostCapsRepository } from "../../infrastructure/persistence/project-cost-caps.repository";
import { FakeLlmSpendCounters } from "../../infrastructure/redis/fake-llm-spend-counters";
import { FakeTurnLock } from "../../infrastructure/redis/fake-turn-lock";
import { FakeTurnEventStream } from "../../infrastructure/trigger/fake-turn-events";
import type { AuditEventsService } from "./audit-events.service";
import type { BackendsService } from "./backends.service";
import { TurnsService } from "./turns.service";

const SCOPE: ProjectScope = projectScopeFrom(undefined, "user-1");
// A TEST-NET-3 address (RFC 5737): it never names a real client.
const IP = "203.0.113.7";
// A real price-table id: the estimate math prices the model, so a made-up
// id would throw inside `estimateTurn`.
const DEFAULT_MODEL = "anthropic/claude-sonnet-5";
const INITIAL_R2_PUBLIC_BASE_URL = env.R2_PUBLIC_BASE_URL;
const INITIAL_GENERATION_BILLING_MODE = env.GENERATION_BILLING_MODE;

afterEach(() => {
	// The env object can be process.env; restore so the storage URL and the
	// billing mode do not leak into other spec files on the same worker.
	if (INITIAL_R2_PUBLIC_BASE_URL === undefined) {
		Reflect.deleteProperty(env, "R2_PUBLIC_BASE_URL");
	} else {
		// SAFETY: restores the value the process had before the suite ran.
		(env as { R2_PUBLIC_BASE_URL?: string }).R2_PUBLIC_BASE_URL =
			INITIAL_R2_PUBLIC_BASE_URL;
	}
	// SAFETY: restores the value the process had before the suite ran.
	(
		env as typeof env & { GENERATION_BILLING_MODE: "enforce" | "off" }
	).GENERATION_BILLING_MODE = INITIAL_GENERATION_BILLING_MODE;
});

function turnRow(overrides: Partial<BuilderTurnRow> = {}): BuilderTurnRow {
	return {
		cacheReadTokens: null,
		cacheWriteTokens: null,
		chatId: "chat-1",
		completedAt: null,
		computeUsdMicros: null,
		createdAt: new Date(0),
		credits: null,
		error: null,
		failureCode: null,
		failureKind: null,
		failureProvider: null,
		failureProviderMessage: null,
		failureRequestId: null,
		failureSource: null,
		harness: "claude_code",
		id: "turn-1",
		inputCommitSha: null,
		inputTokens: null,
		messageId: "message-1",
		model: null,
		organizationId: null,
		outputCommitSha: null,
		outputTokens: null,
		projectId: "project-1",
		requestKey: "turn-1",
		sentryEventId: null,
		sessionId: "session-1",
		spec: { attachments: [], composer: null, message: "hi" },
		startedAt: null,
		status: "queued",
		triggerRunId: null,
		runner: "trigger",
		turnNumber: 1,
		userId: "user-1",
		...overrides,
	};
}

function usageEvent(overrides: Partial<AiUsageEvent> = {}): AiUsageEvent {
	return {
		attemptRef: null,
		cacheReadTokens: null,
		cacheWriteTokens: null,
		chatId: null,
		createdAt: new Date(0),
		estimatedCostUsdMicros: null,
		executionLeaseExpiresAt: null,
		executionLeaseToken: null,
		finalCredits: null,
		id: "event-1",
		idempotencyKey: "builder-turn:turn-1",
		inputTokens: null,
		liveSpendCredits: null,
		messageId: null,
		model: null,
		nextReconcileAttemptAt: null,
		operation: "agent_session",
		organizationId: null,
		outputTokens: null,
		parentEventId: null,
		payerUserId: null,
		pricingSnapshot: null,
		projectId: "project-1",
		provider: null,
		rawUsage: null,
		reconcileAttempts: 0,
		reconciledAt: null,
		reconciledCostUsdMicros: null,
		reservedCredits: 1_400,
		settledAt: null,
		status: "reserved",
		userId: "user-1",
		...overrides,
	};
}

function setup(
	v2Env: V2EnvSource = {
		V2_DEFAULT_MODEL: DEFAULT_MODEL,
		V2_HARNESS: "claude-code",
	},
	// `product_settings.v2DisabledModels`: the models ops turned off.
	v2DisabledModels: string[] = [],
) {
	const turns = {
		create: vi.fn(
			async (input: Parameters<BuilderTurnsRepository["create"]>[0]) => ({
				replayed: false,
				turn: turnRow({
					id: input.id,
					requestKey: input.id,
					status: input.status,
				}),
			}),
		),
		fail: vi.fn(async () => true),
		findActiveForChat: vi.fn<BuilderTurnsRepository["findActiveForChat"]>(
			async () => [],
		),
		findActiveForProject: vi.fn<BuilderTurnsRepository["findActiveForProject"]>(
			async () => null,
		),
		findBusyChatId: vi.fn<BuilderTurnsRepository["findBusyChatId"]>(
			async () => null,
		),
		findById: vi.fn<BuilderTurnsRepository["findById"]>(async () => null),
		findLockedModelByChat: vi.fn<
			BuilderTurnsRepository["findLockedModelByChat"]
		>(async () => null),
		findByRequestKey: vi.fn<BuilderTurnsRepository["findByRequestKey"]>(
			async () => null,
		),
		findOldestWaiting: vi.fn<BuilderTurnsRepository["findOldestWaiting"]>(
			async () => null,
		),
		findWaitingForUser: vi.fn<BuilderTurnsRepository["findWaitingForUser"]>(
			async () => null,
		),
		promoteOldestWaiting: vi.fn<BuilderTurnsRepository["promoteOldestWaiting"]>(
			async () => null,
		),
		recordUsage: vi.fn<BuilderTurnsRepository["recordUsage"]>(
			async () => undefined,
		),
		setTriggerRunId: vi.fn(async () => undefined),
		transition: vi.fn<BuilderTurnsRepository["transition"]>(async () => true),
	};
	const sessions = {
		clearResumeState: vi.fn(async () => null),
		create: vi.fn(async () => ({ id: "session-1" })),
		findByChatId: vi.fn(
			async (): Promise<{ id: string } | null> => ({ id: "session-1" }),
		),
	};
	const chats = {
		attachTurnToMessage: vi.fn(async () => undefined),
		findAccessibleChatById: vi.fn(async () => ({
			id: "chat-1",
			projectId: "project-1",
			userId: "user-1",
		})),
		insertTurnUserMessage: vi.fn(
			async (
				_input: Parameters<ChatsRepository["insertTurnUserMessage"]>[0],
			) => ({ id: "message-1" }),
		),
	};
	const projects = {
		// Only the clone tag check reads the project row, and only its framework.
		findByIdForScope: vi.fn(
			async (): Promise<Pick<ProjectQueryRow, "framework"> | null> => ({
				framework: "web-app",
			}),
		),
		findEngineByIdForScope: vi.fn<ProjectsRepository["findEngineByIdForScope"]>(
			async () => "v2_app",
		),
	};
	const metering = {
		countReservedByActor: vi.fn<MeteringService["countReservedByActor"]>(
			async () => 0,
		),
		findByIdempotencyKey: vi.fn<MeteringService["findByIdempotencyKey"]>(
			async () => null,
		),
		medianSettledCredits: vi.fn<MeteringService["medianSettledCredits"]>(
			async () => null,
		),
		monthlySpendCredits: vi.fn<MeteringService["monthlySpendCredits"]>(
			async () => 0,
		),
		reconciliationUsdMicrosPerCredit: vi.fn<
			MeteringService["reconciliationUsdMicrosPerCredit"]
		>(() => DEFAULT_USD_MICROS_PER_CREDIT),
		refund: vi.fn(async () => undefined),
		reserveWithReplay: vi.fn(async () => ({
			event: { id: "event-1", status: "reserved" },
			replay: "none" as const,
			replayed: false as const,
		})),
		settle: vi.fn(async () => undefined),
	};
	const caps = {
		findByProjectId: vi.fn<ProjectCostCapsRepository["findByProjectId"]>(
			async () => null,
		),
	};
	const lock = new FakeTurnLock();
	const starter = {
		cancel: vi.fn(async () => undefined),
		start: vi.fn(
			async (_input: TurnTaskStartInput): Promise<TurnRunHandle> => ({
				runId: "run-1",
				runner: "trigger",
			}),
		),
	};
	const turnEvents = new FakeTurnEventStream();
	const counters = new FakeLlmSpendCounters();
	const audit = {
		record: vi.fn<AuditEventsService["record"]>(async () => undefined),
	};
	const backends = {
		provisionBackend: vi.fn<BackendsService["provisionBackend"]>(
			async () => null,
		),
	};
	const credits = {
		getSettledBalance: vi.fn<CreditsService["getSettledBalance"]>(async () => ({
			balance: 5_000,
			plan: 5_000,
			promo: 0,
			settledBalance: 5_000,
			settledPlan: 5_000,
			settledPromo: 0,
			settledTopup: 0,
			starterPassRequired: false,
			topup: 0,
		})),
	};
	const paidOwners = {
		isPaidOwner: vi.fn<PaidOwnerRepository["isPaidOwner"]>(async () => true),
	};
	const proxyRows = {
		sumByTurn: vi.fn<LlmProxyRequestsRepository["sumByTurn"]>(
			async (): Promise<LlmProxyTurnSum> => ({
				byModel: [],
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				inputTokens: 0,
				outputTokens: 0,
				unpricedGatewayRows: 0,
				usdMicros: 0,
			}),
		),
	};

	const service = new TurnsService(
		turns as unknown as BuilderTurnsRepository,
		sessions as unknown as BuilderSessionsRepository,
		chats as unknown as ChatsRepository,
		projects as unknown as ProjectsRepository,
		metering as unknown as MeteringService,
		lock,
		starter,
		turnEvents,
		v2Env,
		counters,
		caps,
		audit,
		backends,
		credits,
		{ findBranch: vi.fn(async () => null) },
		{ get: async () => ({ v2DisabledModels }) },
		paidOwners,
		proxyRows,
	);

	return {
		audit,
		backends,
		caps,
		chats,
		counters,
		lock,
		metering,
		paidOwners,
		projects,
		proxyRows,
		service,
		sessions,
		starter,
		turnEvents,
		turns,
	};
}

const BODY = { chatId: randomUUID(), message: "build me a page" };

describe("TurnsService.create", () => {
	it("rejects a project that is not a v2_app before any credit moves", async () => {
		const { metering, projects, service, turns } = setup();
		projects.findEngineByIdForScope.mockResolvedValue("v1_page");

		await expect(service.create(SCOPE, "project-1", BODY)).rejects.toThrow(
			NotFoundException,
		);
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("rejects a clone tag on a project that is not a web app, before the hold", async () => {
		const { metering, projects, service, turns } = setup();
		projects.findByIdForScope.mockResolvedValue({ framework: "mobile-app" });

		await expect(
			service.create(SCOPE, "project-1", {
				...BODY,
				action: { kind: "clone_site", url: "https://example.com/" },
			}),
		).rejects.toThrow(BadRequestException);
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("rejects a chat that belongs to another project", async () => {
		const { chats, service } = setup();
		chats.findAccessibleChatById.mockResolvedValue({
			id: "chat-9",
			projectId: "other-project",
			userId: "user-1",
		});

		await expect(service.create(SCOPE, "project-1", BODY)).rejects.toThrow(
			NotFoundException,
		);
	});

	it("rejects attachments the user did not upload through Wandit", async () => {
		(env as { R2_PUBLIC_BASE_URL?: string }).R2_PUBLIC_BASE_URL =
			"https://assets.example.com/public";
		const { metering, service } = setup();

		await expect(
			service.create(SCOPE, "project-1", {
				...BODY,
				attachments: [
					{
						mediaType: "image/webp",
						url: "https://assets.example.com/public/uploads/other-user/u/a.webp",
					},
				],
			}),
		).rejects.toThrow(BadRequestException);
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
	});

	it("rejects answer files the user did not upload through Wandit", async () => {
		// SAFETY: env is a mutable object at runtime; the afterEach hook at the
		// top of the file restores this value.
		(env as { R2_PUBLIC_BASE_URL?: string }).R2_PUBLIC_BASE_URL =
			"https://assets.example.com/public";
		const { metering, service, turns } = setup();

		await expect(
			service.create(SCOPE, "project-1", {
				...BODY,
				answers: [
					{
						action: "answered",
						files: [
							{
								mediaType: "image/png",
								url: "https://assets.example.com/public/uploads/other-user/u/logo.png",
							},
						],
						optionIds: [],
						questionId: "question-0",
						text: "",
						toolCallId: "call-7",
					},
				],
			}),
		).rejects.toThrow(BadRequestException);
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("reserves the agent_session hold, locks, queues, and starts the task", async () => {
		const { chats, lock, metering, service, starter, turns } = setup();

		const result = await service.create(SCOPE, "project-1", BODY);

		// No settled turns yet: the fixed 14-credit default hold applies.
		expect(metering.reserveWithReplay).toHaveBeenCalledWith(
			"agent_session",
			{ actorIsLimitExempt: true, actorUserId: "user-1" },
			expect.objectContaining({
				credits: 1_400,
				idempotencyKey: expect.stringMatching(/^builder-turn:/),
				model: DEFAULT_MODEL,
				projectId: "project-1",
			}),
		);
		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ model: DEFAULT_MODEL, status: "queued" }),
		);
		expect(chats.insertTurnUserMessage).toHaveBeenCalled();
		expect(starter.start).toHaveBeenCalledTimes(1);
		expect(turns.setTriggerRunId).toHaveBeenCalledWith(
			expect.any(String),
			"run-1",
		);
		expect(await lock.holder("project-1")).toBe(result.turnId);
		expect(result).toMatchObject({
			estimate: {
				basis: "fixed",
				credits: 14,
				modelId: DEFAULT_MODEL,
				multiplier: 1,
			},
			runId: "run-1",
			status: "queued",
			streamUrl: "/api/v2/projects/project-1/turns/active/stream",
		});
		expect(result).not.toHaveProperty("queued");
	});

	it("stores no Trigger run id when the host runs the turn", async () => {
		const { service, starter, turns } = setup();
		starter.start.mockResolvedValue({ runner: "host" });

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(turns.setTriggerRunId).not.toHaveBeenCalled();
		expect(result.runId).toBeNull();
	});

	it("passes the API create time to the task in whole ms", async () => {
		const { service, starter } = setup();

		// Fastify reports the request age with decimals.
		await service.create(SCOPE, "project-1", BODY, {
			requestStartedAt: Date.now() - 12.6,
		});

		const startInput = starter.start.mock.calls[0]?.[0];
		expect(Number.isInteger(startInput?.apiCreateMs)).toBe(true);
		expect(startInput?.apiCreateMs).toBeGreaterThanOrEqual(13);
	});

	it("sizes the hold from the settled-turn median when history exists", async () => {
		const { metering, service } = setup();
		metering.medianSettledCredits.mockResolvedValue(2_300);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(metering.medianSettledCredits).toHaveBeenCalledWith(
			"project-1",
			"agent_session",
			10,
		);
		expect(metering.reserveWithReplay).toHaveBeenCalledWith(
			"agent_session",
			{ actorIsLimitExempt: true, actorUserId: "user-1" },
			expect.objectContaining({ credits: 2_300 }),
		);
		expect(result.estimate).toEqual({
			basis: "history",
			credits: 23,
			modelId: DEFAULT_MODEL,
			multiplier: 1,
		});
	});

	it("clamps a tiny median up to the agent_session reserve floor", async () => {
		const { metering, service } = setup();
		metering.medianSettledCredits.mockResolvedValue(100);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(metering.reserveWithReplay).toHaveBeenCalledWith(
			"agent_session",
			{ actorIsLimitExempt: true, actorUserId: "user-1" },
			expect.objectContaining({ credits: 500 }),
		);
		expect(result.estimate).toEqual({
			basis: "history",
			credits: 5,
			modelId: DEFAULT_MODEL,
			multiplier: 1,
		});
	});

	it("clamps the hold to the project per-turn cap", async () => {
		const { caps, metering, service } = setup();
		caps.findByProjectId.mockResolvedValue({
			monthlyCapCredits: null,
			perTurnCapCredits: 5_000,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: null,
		});
		metering.medianSettledCredits.mockResolvedValue(9_000);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(metering.reserveWithReplay).toHaveBeenCalledWith(
			"agent_session",
			{ actorIsLimitExempt: true, actorUserId: "user-1" },
			expect.objectContaining({ credits: 5_000 }),
		);
		expect(result.estimate).toEqual({
			basis: "history",
			credits: 50,
			modelId: DEFAULT_MODEL,
			multiplier: 1,
		});
	});

	it("denies a picked model with no price row before the hold", async () => {
		const { metering, service, turns } = setup();

		const failure = await service
			.create(SCOPE, "project-1", {
				...BODY,
				model: "x/unpriced",
			})
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BadRequestException);
		// SAFETY: toBeInstanceOf above proves the error type; getResponse
		// carries the { code, message } body passed to the constructor.
		expect((failure as BadRequestException).getResponse()).toMatchObject({
			code: "V2_MODEL_DENIED",
		});
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it.each([
		{
			case: "a locked chat refuses another model",
			locked: "anthropic/claude-opus-5",
			picked: DEFAULT_MODEL,
			refusal: "V2_MODEL_LOCKED",
			runsOn: null,
		},
		{
			case: "a locked chat runs a send with no model on its lock",
			locked: "anthropic/claude-opus-5",
			picked: undefined,
			refusal: null,
			runsOn: "anthropic/claude-opus-5",
		},
		{
			case: "a locked model with no price row refuses",
			locked: "x/retired",
			picked: undefined,
			refusal: "V2_MODEL_RETIRED",
			runsOn: null,
		},
		{
			case: "a locked chat refuses another tier from its Fast row",
			locked: "anthropic/claude-opus-5.5-fast",
			picked: DEFAULT_MODEL,
			refusal: "V2_MODEL_LOCKED",
			runsOn: null,
		},
		{
			case: "a locked tier model switches to its Fast row",
			locked: "anthropic/claude-opus-5.5",
			picked: "anthropic/claude-opus-5.5-fast",
			refusal: null,
			runsOn: "anthropic/claude-opus-5.5-fast",
		},
		{
			case: "a locked Fast row switches back to its tier model",
			locked: "anthropic/claude-opus-5.5-fast",
			picked: "anthropic/claude-opus-5.5",
			refusal: null,
			runsOn: "anthropic/claude-opus-5.5",
		},
		{
			case: "a locked Fast row runs a send with no model on Fast",
			locked: "anthropic/claude-opus-5.5-fast",
			picked: undefined,
			refusal: null,
			runsOn: "anthropic/claude-opus-5.5-fast",
		},
		{
			case: "a locked chat refuses an unpriced Fast row of its tier",
			locked: DEFAULT_MODEL,
			picked: `${DEFAULT_MODEL}-fast`,
			refusal: "V2_MODEL_DENIED",
			runsOn: null,
		},
		{
			case: "a Fast change while a question card waits refuses",
			locked: "anthropic/claude-opus-5.5-fast",
			picked: "anthropic/claude-opus-5.5",
			refusal: "V2_MODEL_LOCKED",
			runsOn: null,
			cardWaits: true,
		},
	])("model lock: $case", async ({
		locked,
		picked,
		refusal,
		runsOn,
		cardWaits,
	}) => {
		const { metering, service, turns } = setup();
		turns.findLockedModelByChat.mockResolvedValue(locked);
		if (cardWaits === true) {
			turns.findWaitingForUser.mockResolvedValue(
				turnRow({ status: "waiting_for_answer" }),
			);
		}

		const result = await service
			.create(SCOPE, "project-1", {
				...BODY,
				...(picked === undefined ? {} : { model: picked }),
			})
			.catch((error: unknown) => error);

		if (refusal !== null) {
			expect(result).toBeInstanceOf(HttpException);
			// SAFETY: toBeInstanceOf above proves the error type; getResponse
			// carries the { code, message } body passed to the constructor.
			expect((result as HttpException).getResponse()).toMatchObject({
				code: refusal,
			});
			expect(metering.reserveWithReplay).not.toHaveBeenCalled();
			expect(turns.create).not.toHaveBeenCalled();
		} else {
			expect(turns.create).toHaveBeenCalledWith(
				expect.objectContaining({ model: runsOn }),
			);
		}
	});

	// Product rule (founder, 2026-11-22): a payer that is not a paid owner runs only the standard models.
	// The deploy default DEFAULT_MODEL is a premium model.
	it.each([
		{
			case: "a premium pick refuses",
			locked: null,
			picked: "anthropic/claude-opus-5.5",
			refusal: "V2_MODEL_NEEDS_TOPUP",
			runsOn: null,
		},
		{
			case: "a send with no model runs the standard model, not the premium default",
			locked: null,
			picked: undefined,
			refusal: null,
			runsOn: "deepseek/deepseek-v4.1-flash-1017",
		},
		{
			case: "the Fast row of the standard model runs",
			locked: null,
			picked: "deepseek/deepseek-v4.1-flash-1017-fast",
			refusal: null,
			runsOn: "deepseek/deepseek-v4.1-flash-1017-fast",
		},
		{
			case: "a chat locked on a premium model refuses a send with no model",
			locked: "anthropic/claude-opus-5.5",
			picked: undefined,
			refusal: "V2_MODEL_NEEDS_TOPUP",
			runsOn: null,
		},
	])("standard models only: $case", async ({
		locked,
		picked,
		refusal,
		runsOn,
	}) => {
		const { metering, paidOwners, service, turns } = setup();
		paidOwners.isPaidOwner.mockResolvedValue(false);
		turns.findLockedModelByChat.mockResolvedValue(locked);

		const result = await service
			.create(SCOPE, "project-1", {
				...BODY,
				...(picked === undefined ? {} : { model: picked }),
			})
			.catch((error: unknown) => error);

		if (refusal !== null) {
			expect(result).toBeInstanceOf(ForbiddenException);
			// SAFETY: toBeInstanceOf above proves the error type; getResponse
			// carries the { code, message } body passed to the constructor.
			expect((result as ForbiddenException).getResponse()).toMatchObject({
				code: refusal,
			});
			expect(metering.reserveWithReplay).not.toHaveBeenCalled();
			expect(turns.create).not.toHaveBeenCalled();
		} else {
			expect(metering.reserveWithReplay).toHaveBeenCalledWith(
				"agent_session",
				expect.anything(),
				expect.objectContaining({ model: runsOn }),
			);
			expect(turns.create).toHaveBeenCalledWith(
				expect.objectContaining({ model: runsOn }),
			);
		}
	});

	it.each([
		["a picked model", "anthropic/claude-opus-5", null],
		["the deploy default", undefined, null],
		["the chat lock", undefined, "anthropic/claude-opus-5"],
	])("denies %s that ops turned off before the hold", async (_label, model, locked) => {
		const disabled = model ?? locked ?? DEFAULT_MODEL;
		const { metering, service, turns } = setup(undefined, [disabled]);
		turns.findLockedModelByChat.mockResolvedValue(locked);

		const failure = await service
			.create(SCOPE, "project-1", { ...BODY, model })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BadRequestException);
		// SAFETY: toBeInstanceOf above proves the error type; getResponse
		// carries the { code, message } body passed to the constructor.
		expect((failure as BadRequestException).getResponse()).toMatchObject({
			code: "V2_MODEL_DENIED",
		});
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("runs a priced model outside the plan list and stores it on the row", async () => {
		// Only the business plan list holds Opus 5. This actor has no plan.
		const { metering, service, turns } = setup();

		const result = await service.create(SCOPE, "project-1", {
			...BODY,
			model: "anthropic/claude-opus-5",
		});

		expect(metering.reserveWithReplay).toHaveBeenCalledWith(
			"agent_session",
			{ actorIsLimitExempt: true, actorUserId: "user-1" },
			expect.objectContaining({ model: "anthropic/claude-opus-5" }),
		);
		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ model: "anthropic/claude-opus-5" }),
		);
		// Opus 5 outputs $25/MTok over Sonnet 5's $10/MTok: multiplier 2.5.
		expect(result.estimate).toEqual({
			basis: "fixed",
			credits: 14,
			modelId: "anthropic/claude-opus-5",
			multiplier: 2.5,
		});
	});

	it("answers 503 V2_MODEL_UNPRICED when the deploy default has no price row", async () => {
		const { metering, service, turns } = setup({
			V2_DEFAULT_MODEL: "x/unpriced",
			V2_HARNESS: "claude-code",
		});

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ServiceUnavailableException);
		// SAFETY: toBeInstanceOf above proves the error type; getStatus and
		// getResponse read what the constructor stored.
		const exception = failure as ServiceUnavailableException;
		expect(exception.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
		expect(exception.getResponse()).toMatchObject({
			code: "V2_MODEL_UNPRICED",
		});
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("answers 403 PROJECT_CREDIT_CAP_REACHED when the monthly cap is spent", async () => {
		const { caps, metering, service, turns } = setup();
		caps.findByProjectId.mockResolvedValue({
			monthlyCapCredits: 4_000,
			perTurnCapCredits: null,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: null,
		});
		metering.monthlySpendCredits.mockResolvedValue(4_500);

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ForbiddenException);
		// SAFETY: toBeInstanceOf above proves the error type; getResponse
		// carries the { code, details, message } body passed to the constructor.
		expect((failure as ForbiddenException).getResponse()).toMatchObject({
			code: "PROJECT_CREDIT_CAP_REACHED",
			details: { cap: "monthly" },
		});
		expect(metering.monthlySpendCredits).toHaveBeenCalledWith(
			"project-1",
			expect.any(Date),
		);
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("answers 429 TOO_MANY_ACTIVE_TURNS when the actor holds three sessions", async () => {
		const { metering, service, turns } = setup();
		metering.countReservedByActor.mockResolvedValue(3);

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(HttpException);
		// SAFETY: toBeInstanceOf above proves the error type; getStatus and
		// getResponse read what the constructor stored.
		const exception = failure as HttpException;
		expect(exception.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
		expect(exception.getResponse()).toMatchObject({
			code: "TOO_MANY_ACTIVE_TURNS",
		});
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("skips the hold under GENERATION_BILLING_MODE=off and still answers the estimate", async () => {
		// SAFETY: the env schema already types this field as "enforce" | "off".
		(
			env as typeof env & { GENERATION_BILLING_MODE: "enforce" | "off" }
		).GENERATION_BILLING_MODE = "off";
		const { metering, service } = setup();

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(result.estimate).toEqual({
			basis: "fixed",
			credits: 14,
			modelId: DEFAULT_MODEL,
			multiplier: 1,
		});
	});

	it("does not refund when a billing-off create fails after the row", async () => {
		// SAFETY: the env schema already types this field as "enforce" | "off".
		(
			env as typeof env & { GENERATION_BILLING_MODE: "enforce" | "off" }
		).GENERATION_BILLING_MODE = "off";
		const { metering, service, starter, turns } = setup();
		starter.start.mockRejectedValue(new Error("trigger down"));

		await expect(service.create(SCOPE, "project-1", BODY)).rejects.toThrow(
			"trigger down",
		);

		expect(turns.transition).toHaveBeenCalledWith(
			expect.any(String),
			["queued", "waiting"],
			"failed",
			expect.objectContaining({ failureCode: "create_failed" }),
		);
		expect(metering.refund).not.toHaveBeenCalled();
	});

	// Product rule: one conversation at a time uses the project. A message of
	// another conversation must not park. The approval row proves the order:
	// the refusal comes before the approval gate, which answers another code.
	it.each([
		{ find: "findActiveForProject", status: "running" },
		{ find: "findWaitingForUser", status: "waiting_for_approval" },
	] as const)("refuses another conversation while a $status turn holds the project, with no hold", async ({
		find,
		status,
	}) => {
		const { metering, service, turns } = setup();
		turns.findBusyChatId.mockResolvedValue("chat-a");
		turns[find].mockResolvedValue(turnRow({ chatId: "chat-a", status }));

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the error type.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "BUILDER_OTHER_CHAT_BUSY",
			details: { chatId: "chat-a" },
		});
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("refuses the loser of two conversations that submit together and refunds its hold", async () => {
		const { lock, metering, service, turns } = setup();
		// The first check saw a free project. Then the other conversation wrote its row.
		turns.findActiveForProject.mockResolvedValue(
			turnRow({ chatId: "chat-a", status: "queued" }),
		);

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the error type.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "BUILDER_OTHER_CHAT_BUSY",
			details: { chatId: "chat-a" },
		});
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_create_failed",
		);
		expect(turns.create).not.toHaveBeenCalled();
		expect(await lock.holder("project-1")).toBeNull();
	});

	it("parks a turn of the same conversation as waiting behind its active one", async () => {
		const { service, starter, turns } = setup();
		turns.findBusyChatId.mockResolvedValue(BODY.chatId);
		turns.findActiveForProject.mockResolvedValue(
			turnRow({ chatId: BODY.chatId }),
		);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ status: "waiting" }),
		);
		expect(starter.start).not.toHaveBeenCalled();
		expect(result).toMatchObject({ queued: true, runId: null });
	});

	it("parks behind a stranded waiting row and kicks the promote", async () => {
		const { lock, service, starter, turns } = setup();
		// The slot is free but an earlier promote left a row parked: the new
		// submit must queue behind it, and the promote unwedges that row.
		turns.findOldestWaiting.mockResolvedValue(
			turnRow({ chatId: BODY.chatId, status: "waiting" }),
		);
		turns.promoteOldestWaiting.mockResolvedValue(
			turnRow({ id: "turn-0", status: "queued" }),
		);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ status: "waiting" }),
		);
		expect(turns.promoteOldestWaiting).toHaveBeenCalledWith("project-1");
		// The stranded row took the lock and started; the new row waits.
		expect(starter.start).toHaveBeenCalledWith(
			expect.objectContaining({ turnId: "turn-0" }),
		);
		expect(await lock.holder("project-1")).toBe("turn-0");
		expect(result).toMatchObject({ queued: true, runId: null });
	});

	it("parks the turn as waiting when the project lock is busy", async () => {
		const { lock, service, starter, turns } = setup();
		await lock.acquire("project-1", "other-turn", 60_000);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ status: "waiting" }),
		);
		expect(starter.start).not.toHaveBeenCalled();
		expect(result).toMatchObject({ queued: true });
		// The busy lock is untouched: the other turn still holds it.
		expect(await lock.holder("project-1")).toBe("other-turn");
	});

	// Neither a restore nor a sandbox wake promotes a waiting turn, so a
	// parked row would strand until the next submit.
	it.each([
		"restore:abc-123",
		"wake:abc-123",
	])("answers 409 BUILDER_TURN_ACTIVE when %s holds the lock", async (holder) => {
		const { lock, metering, service, turns } = setup();
		await lock.acquire("project-1", holder, 60_000);

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the error type; getResponse
		// carries the { code, message } body passed to the constructor.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "BUILDER_TURN_ACTIVE",
		});
		expect(turns.create).not.toHaveBeenCalled();
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_create_failed",
		);
		// No row parked, no task started; the holder keeps its lock.
		expect(await lock.holder("project-1")).toBe(holder);
		expect(turns.promoteOldestWaiting).not.toHaveBeenCalled();
	});

	it("adopts the replayed row and refunds the fresh hold", async () => {
		const { metering, service, turns } = setup();
		const existing = turnRow({
			id: "turn-old",
			spec: { attachments: [], composer: null, message: BODY.message },
			status: "running",
		});
		turns.create.mockResolvedValue({ replayed: true, turn: existing });

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(result.turnId).toBe("turn-old");
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_create_replayed",
		);
	});

	it("answers the first turn when an MCP send_prompt retry repeats its key after the turn paused", async () => {
		const { metering, service, turns } = setup();
		// The rows of builder_turns by their unique (chat_id, request_key) pair.
		const rowsByKey = new Map<string, BuilderTurnRow>();
		turns.create.mockImplementation(async (input) => {
			const turn = turnRow({
				chatId: input.chatId,
				id: input.id,
				requestKey: input.requestKey,
				spec: input.spec,
				status: input.status,
			});
			rowsByKey.set(`${input.chatId}:${input.requestKey}`, turn);
			return { replayed: false, turn };
		});
		turns.findByRequestKey.mockImplementation(
			async (chatId, requestKey) =>
				rowsByKey.get(`${chatId}:${requestKey}`) ?? null,
		);
		const options = { ip: IP, requestKey: "mcp:client-1:user-1:key-1" };

		const first = await service.create(SCOPE, "project-1", BODY, options);
		// The first turn pauses on an approval card: a new submit without `approval` gets 409.
		turns.findWaitingForUser.mockResolvedValue(
			turnRow({ id: first.turnId, status: "waiting_for_approval" }),
		);
		const retry = await service.create(SCOPE, "project-1", BODY, options);

		expect(retry.turnId).toBe(first.turnId);
		// The replay takes no second credit hold.
		expect(metering.reserveWithReplay).toHaveBeenCalledTimes(1);
	});

	// An MCP agent writes its own requestKey. A reused key must not drop the new prompt silently.
	it.each([
		["the early replay", "early"],
		["the late replay of two parallel submits", "late"],
	] as const)("answers REQUEST_KEY_REUSED when %s holds another message", async (_label, replayPath) => {
		const { service, turns } = setup();
		const replayed = turnRow({
			id: "turn-old",
			spec: { attachments: [], composer: null, message: "another prompt" },
			status: "running",
		});
		if (replayPath === "early") {
			turns.findByRequestKey.mockResolvedValue(replayed);
		} else {
			turns.create.mockResolvedValue({ replayed: true, turn: replayed });
		}

		await expect(
			service.create(SCOPE, "project-1", BODY, {
				ip: IP,
				requestKey: "mcp:client-1:user-1:key-1",
			}),
		).rejects.toMatchObject({ response: { code: "REQUEST_KEY_REUSED" } });
		// This call made no row, so the refusal marks no row failed.
		expect(turns.transition).not.toHaveBeenCalled();
	});

	it("marks the row failed via narrow CAS, frees the lock, and refunds when start fails", async () => {
		const { lock, metering, service, starter, turns } = setup();
		starter.start.mockRejectedValue(new Error("trigger down"));

		await expect(service.create(SCOPE, "project-1", BODY)).rejects.toThrow(
			"trigger down",
		);

		expect(turns.transition).toHaveBeenCalledWith(
			expect.any(String),
			["queued", "waiting"],
			"failed",
			expect.objectContaining({ failureCode: "create_failed" }),
		);
		expect(await lock.holder("project-1")).toBeNull();
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_create_failed",
		);
	});

	it("refuses to overwrite a running turn, free its lock, or refund its hold when create fails after dispatch", async () => {
		const { lock, metering, service, turns } = setup();
		// Worker already claimed the row into `running` before `setTriggerRunId` threw.
		turns.setTriggerRunId.mockRejectedValue(new Error("db timeout"));
		turns.transition.mockResolvedValue(false);

		await expect(service.create(SCOPE, "project-1", BODY)).rejects.toThrow(
			"db timeout",
		);

		expect(turns.transition).toHaveBeenCalledWith(
			expect.any(String),
			["queued", "waiting"],
			"failed",
			expect.objectContaining({ failureCode: "create_failed" }),
		);
		expect(await lock.holder("project-1")).not.toBeNull();
		expect(metering.refund).not.toHaveBeenCalled();
		expect(turns.promoteOldestWaiting).not.toHaveBeenCalled();
	});

	it("lets a BuilderTurnActiveError from the unique index pass through", async () => {
		const { metering, service, turns } = setup();
		turns.create.mockRejectedValue(new BuilderTurnActiveError());

		await expect(service.create(SCOPE, "project-1", BODY)).rejects.toThrow(
			BuilderTurnActiveError,
		);
		// No row landed: only the refund runs, nothing is marked failed.
		expect(turns.transition).not.toHaveBeenCalled();
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_create_failed",
		);
	});

	it("adopts the raced session row when sessions.create hits 23505", async () => {
		const { service, sessions, turns } = setup();
		// First read finds nothing; a concurrent create wins the chat unique
		// index; the re-read then sees the winner's row.
		sessions.findByChatId
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ id: "session-raced" });
		sessions.create.mockRejectedValue(
			Object.assign(new Error("dup"), { code: "23505" }),
		);

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(sessions.findByChatId).toHaveBeenCalledTimes(2);
		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "session-raced" }),
		);
		expect(result.status).toBe("queued");
	});

	it("answers 409 BUILDER_APPROVAL_PENDING while an approval card waits", async () => {
		const { metering, service, turns } = setup();
		turns.findWaitingForUser.mockResolvedValue(
			turnRow({ status: "waiting_for_approval" }),
		);

		const failure = await service
			.create(SCOPE, "project-1", BODY)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the error type; getResponse
		// carries the { code, message } body passed to the constructor.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "BUILDER_APPROVAL_PENDING",
		});
		expect(metering.reserveWithReplay).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("stores the approval answer in the turn spec", async () => {
		const { service, turns } = setup();
		turns.findWaitingForUser.mockResolvedValue(
			turnRow({ status: "waiting_for_approval" }),
		);

		await service.create(SCOPE, "project-1", {
			...BODY,
			approval: { approvalId: "appr-1", approved: true },
		});

		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({
				spec: expect.objectContaining({
					approval: { approvalId: "appr-1", approved: true },
				}),
			}),
		);
	});

	it("keeps an approval turn in build mode when the body asks for plan mode", async () => {
		const { service, turns } = setup();
		turns.findWaitingForUser.mockResolvedValue(
			turnRow({ status: "waiting_for_approval" }),
		);

		await service.create(SCOPE, "project-1", {
			...BODY,
			approval: { approvalId: "appr-1", approved: true },
			mode: "plan",
		});

		expect(turns.create.mock.calls[0]?.[0]?.spec.mode).toBe("build");
	});

	it("lets a plain message through while a question card waits", async () => {
		const { service, turns } = setup();
		turns.findWaitingForUser.mockResolvedValue(
			turnRow({ status: "waiting_for_answer" }),
		);

		await service.create(SCOPE, "project-1", BODY);

		expect(turns.create).toHaveBeenCalledTimes(1);
		expect(turns.create.mock.calls[0]?.[0]?.spec.approval).toBeUndefined();
		expect(turns.create.mock.calls[0]?.[0]?.spec.answers).toEqual([]);
	});

	it("stores the question answers in the turn spec", async () => {
		const { service, turns } = setup();
		turns.findWaitingForUser.mockResolvedValue(
			turnRow({ status: "waiting_for_answer" }),
		);
		const answers = [
			{
				action: "answered" as const,
				files: [],
				optionIds: ["zellige"],
				questionId: "question-0",
				text: "",
				toolCallId: "call-7",
			},
		];

		await service.create(SCOPE, "project-1", { ...BODY, answers });

		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({
				spec: expect.objectContaining({ answers }),
			}),
		);
	});

	it("adopts the existing first message instead of inserting a new one", async () => {
		const { backends, chats, service, turns } = setup();
		const existingMessageId = randomUUID();

		const result = await service.create(SCOPE, "project-1", BODY, {
			existingMessageId,
		});

		expect(chats.insertTurnUserMessage).not.toHaveBeenCalled();
		expect(chats.attachTurnToMessage).toHaveBeenCalledWith({
			chatId: BODY.chatId,
			messageId: existingMessageId,
			turnId: result.turnId,
		});
		// The turn row and the hold carry the adopted message id.
		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ messageId: existingMessageId }),
		);
		// The create-project path provisions the backend itself.
		expect(backends.provisionBackend).not.toHaveBeenCalled();
	});

	it("keeps the plain message insert when no existingMessageId is given", async () => {
		const { chats, service, turns } = setup();

		await service.create(SCOPE, "project-1", BODY);

		expect(chats.attachTurnToMessage).not.toHaveBeenCalled();
		expect(chats.insertTurnUserMessage).toHaveBeenCalledWith(
			expect.objectContaining({ turnId: expect.any(String) }),
		);
		// The message id is minted once and shared by the hold and the row.
		const messageId = chats.insertTurnUserMessage.mock.calls[0]?.[0].id;
		expect(turns.create).toHaveBeenCalledWith(
			expect.objectContaining({ messageId }),
		);
	});

	it("starts a failed backend again on a new message, and its failure keeps the turn", async () => {
		const errorLog = vi
			.spyOn(Logger.prototype, "error")
			.mockImplementation(() => undefined);
		const { backends, service, starter } = setup();
		backends.provisionBackend.mockRejectedValue(new Error("trigger down"));

		const result = await service.create(SCOPE, "project-1", BODY);

		expect(result.status).toBe("queued");
		expect(starter.start).toHaveBeenCalledTimes(1);
		expect(backends.provisionBackend).toHaveBeenCalledWith("project-1", {
			countryCode: null,
			organizationId: null,
			userId: "user-1",
		});
		// The turn does not wait on the provisioning, so its catch runs later.
		await vi.waitFor(() =>
			expect(errorLog).toHaveBeenCalledWith(
				"Backend provisioning failed for project project-1: trigger down",
			),
		);
		errorLog.mockRestore();
	});

	it("skips backend provisioning for a free owner", async () => {
		const { backends, paidOwners, service } = setup();
		paidOwners.isPaidOwner.mockResolvedValue(false);

		await service.create(SCOPE, "project-1", BODY);

		expect(backends.provisionBackend).not.toHaveBeenCalled();
	});

	it("keeps backend provisioning for a free owner when BACKEND_LIMIT_OFF is true", async () => {
		const { backends, paidOwners, service } = setup({
			BACKEND_LIMIT_OFF: true,
			V2_DEFAULT_MODEL: DEFAULT_MODEL,
			V2_HARNESS: "claude-code",
		});
		paidOwners.isPaidOwner.mockResolvedValue(false);

		await service.create(SCOPE, "project-1", BODY);

		expect(backends.provisionBackend).toHaveBeenCalledTimes(1);
	});
});

describe("TurnsService.cancel", () => {
	it("returns a terminal row unchanged without side effects", async () => {
		const { metering, service, starter, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ status: "succeeded" }));

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(result).toEqual({ status: "succeeded", turnId: "turn-1" });
		expect(starter.cancel).not.toHaveBeenCalled();
		expect(metering.refund).not.toHaveBeenCalled();
	});

	it("cancels a parked waiting row directly and refunds the hold", async () => {
		const { metering, service, starter, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ status: "waiting" }));
		metering.findByIdempotencyKey.mockResolvedValue(usageEvent());

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(turns.transition).toHaveBeenCalledWith(
			"turn-1",
			["waiting", "waiting_for_answer", "waiting_for_approval"],
			"canceled",
		);
		expect(starter.cancel).not.toHaveBeenCalled();
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_canceled",
		);
		expect(result.status).toBe("canceled");
	});

	it("cancels a paused turn directly and clears the session resume state", async () => {
		const { metering, service, sessions, starter, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ status: "waiting_for_answer" }));
		metering.findByIdempotencyKey.mockResolvedValue(usageEvent());

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(turns.transition).toHaveBeenCalledWith(
			"turn-1",
			["waiting", "waiting_for_answer", "waiting_for_approval"],
			"canceled",
		);
		expect(sessions.clearResumeState).toHaveBeenCalledWith("chat-1");
		expect(starter.cancel).not.toHaveBeenCalled();
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_canceled",
		);
		expect(result.status).toBe("canceled");
	});

	it("answers the current status when a promotion wins the waiting CAS", async () => {
		const { metering, service, turns } = setup();
		// Read as `waiting`, but the CAS loses: the promote flipped the row
		// to `queued` first, so the answer is the row's new truth.
		turns.findById
			.mockResolvedValueOnce(turnRow({ status: "waiting" }))
			.mockResolvedValueOnce(turnRow({ status: "queued" }));
		turns.transition.mockResolvedValue(false);

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(turns.transition).toHaveBeenCalledWith(
			"turn-1",
			["waiting", "waiting_for_answer", "waiting_for_approval"],
			"canceled",
		);
		expect(result).toEqual({ status: "queued", turnId: "turn-1" });
		expect(metering.refund).not.toHaveBeenCalled();
	});

	it("answers the current status when the cancellable CAS is lost", async () => {
		const { service, starter, turns } = setup();
		// The row finished between the read and the CAS; cancel answers the
		// settled status instead of cancelling a corpse.
		turns.findById
			.mockResolvedValueOnce(
				turnRow({ status: "running", triggerRunId: "run-1" }),
			)
			.mockResolvedValueOnce(turnRow({ status: "succeeded" }));
		turns.transition.mockResolvedValue(false);

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(turns.transition).toHaveBeenCalledWith(
			"turn-1",
			["queued", "running"],
			"cancelling",
		);
		expect(starter.cancel).not.toHaveBeenCalled();
		expect(result).toEqual({ status: "succeeded", turnId: "turn-1" });
	});

	it("settles a queued turn with no run id by polling the row", async () => {
		const { lock, service, starter, turns } = setup();
		// The turn never got a run id, so the settle wait cannot watch a
		// stream: it polls the row, which the first poll already reads
		// terminal.
		turns.findById
			.mockResolvedValueOnce(turnRow({ status: "queued", triggerRunId: null }))
			.mockResolvedValue(turnRow({ status: "canceled" }));
		await lock.acquire("project-1", "turn-1", 60_000);

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(starter.cancel).not.toHaveBeenCalled();
		expect(await lock.holder("project-1")).toBeNull();
		expect(turns.transition).toHaveBeenCalledWith(
			"turn-1",
			["cancelling"],
			"canceled",
		);
		expect(result.status).toBe("canceled");
	});

	it("cancels a running turn, frees the lock, and promotes the next", async () => {
		const { lock, metering, service, starter, turnEvents, turns } = setup();
		const row = turnRow({ status: "running", triggerRunId: "run-1" });
		turns.findById.mockImplementation(async () => row);
		// The fake CAS applies the status change so the final re-read sees it.
		turns.transition.mockImplementation(async (_id, _from, to) => {
			row.status = to;
			return true;
		});
		metering.findByIdempotencyKey.mockResolvedValue(usageEvent());
		await lock.acquire("project-1", "turn-1", 60_000);
		// A closed stream makes the settle wait return at once.
		turnEvents.close("run-1");

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(turns.transition).toHaveBeenCalledWith(
			"turn-1",
			["queued", "running"],
			"cancelling",
		);
		expect(starter.cancel).toHaveBeenCalledWith("turn-1", {
			runId: "run-1",
			runner: "trigger",
		});
		expect(await lock.holder("project-1")).toBeNull();
		expect(metering.refund).toHaveBeenCalledWith(
			"event-1",
			"builder_turn_canceled",
		);
		expect(turns.promoteOldestWaiting).toHaveBeenCalledWith("project-1");
		expect(result.status).toBe("canceled");
	});

	it("settles real LLM spend instead of refunding when a force-canceled turn spent tokens", async () => {
		const { metering, proxyRows, service, turnEvents, turns } = setup();
		const row = turnRow({
			model: DEFAULT_MODEL,
			status: "running",
			triggerRunId: "run-1",
		});
		turns.findById.mockImplementation(async () => row);
		turns.transition.mockImplementation(async (_id, _from, to) => {
			row.status = to;
			return true;
		});
		metering.findByIdempotencyKey.mockResolvedValue(usageEvent());
		proxyRows.sumByTurn.mockResolvedValue({
			byModel: [
				{
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					inputTokens: 1_000,
					model: DEFAULT_MODEL,
					outputTokens: 500,
					usdMicros: 35_000,
				},
			],
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			inputTokens: 1_000,
			outputTokens: 500,
			unpricedGatewayRows: 0,
			usdMicros: 35_000,
		});
		turnEvents.close("run-1");

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(result.status).toBe("canceled");
		// 35,000 micros / 35,000 micros per credit = 100 centi-credits.
		expect(metering.settle).toHaveBeenCalledWith(
			"event-1",
			expect.objectContaining({
				costUsdMicros: 35_000,
				finalCredits: 100,
				model: DEFAULT_MODEL,
				pricing: "direct",
			}),
		);
		expect(turns.recordUsage).toHaveBeenCalledWith("turn-1", {
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			credits: 100,
			harness: "claude_code",
			inputTokens: 1_000,
			model: DEFAULT_MODEL,
			outputTokens: 500,
		});
		expect(metering.refund).not.toHaveBeenCalled();
	});

	it("revokes the run's proxy token when the cancelled turn had a run", async () => {
		const { counters, service, starter, turnEvents, turns } = setup();
		turns.findById.mockResolvedValue(
			turnRow({ status: "running", triggerRunId: "run-1" }),
		);
		turnEvents.close("run-1");

		await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(starter.cancel).toHaveBeenCalledWith("turn-1", {
			runId: "run-1",
			runner: "trigger",
		});
		expect(counters.revoked.has("run-1")).toBe(true);
	});

	it("cancels a host turn on the host and revokes its host run token", async () => {
		const { counters, service, starter, turns } = setup();
		const row = turnRow({ runner: "host", status: "running" });
		turns.findById.mockImplementation(async () => row);
		turns.transition.mockImplementation(async (_id, from, to) => {
			if (!from.includes(row.status)) {
				return false;
			}
			row.status = to;
			return true;
		});
		// The host run ends the row itself; the settle wait polls the row.
		starter.cancel.mockImplementation(async () => {
			row.status = "canceled";
		});

		const result = await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(starter.cancel).toHaveBeenCalledWith("turn-1", { runner: "host" });
		expect(counters.revoked.has("host-turn-1")).toBe(true);
		expect(result.status).toBe("canceled");
	});

	it.each([
		// This request wins the `cancelling` CAS.
		{ readStatus: "running", written: ["running"] },
		// A retry finds the row that an earlier request already moved.
		{ readStatus: "cancelling", written: [] },
		// A parked row skips `cancelling` and flips straight to `canceled`.
		{ readStatus: "waiting", written: ["waiting"] },
	] as const)("writes turn.cancel once, from the request that moves the row ($readStatus)", async ({
		readStatus,
		written,
	}) => {
		const { audit, service, starter, turns } = setup();
		const row = turnRow({ runner: "host", status: readStatus });
		// A copy per read, like a database row: the service keeps its first read.
		turns.findById.mockImplementation(async () => ({ ...row }));
		turns.transition.mockImplementation(async (_id, from, to) => {
			if (!from.includes(row.status)) {
				return false;
			}
			row.status = to;
			return true;
		});
		// The remote cancel fails after the CAS, so the user retries later.
		starter.cancel.mockRejectedValue(new Error("host unreachable"));

		await service
			.cancel(SCOPE, "project-1", "turn-1", IP)
			.catch((error: unknown) => error);

		expect(
			audit.record.mock.calls.map(([event]) => [event.action, event.metadata]),
		).toEqual(written.map((fromStatus) => ["turn.cancel", { fromStatus }]));
	});

	it.each([
		// The run never claimed the row, so the API CAS ends it.
		{ runFinalizes: false, written: [{ status: "canceled" }] },
		// The run's finalizer wins the last CAS and writes its own `turn.end`.
		{ runFinalizes: true, written: [] },
	])("writes turn.end only when the API cancel CAS wins (run finalizes: $runFinalizes)", async ({
		runFinalizes,
		written,
	}) => {
		const { audit, service, starter, turnEvents, turns } = setup();
		// Another org member started the turn; the task row names that creator.
		const row = turnRow({
			status: "running",
			triggerRunId: "run-1",
			userId: "creator-1",
		});
		turns.findById.mockImplementation(async () => ({ ...row }));
		turns.transition.mockImplementation(async (_id, from, to) => {
			if (!from.includes(row.status)) {
				return false;
			}
			row.status = to;
			return true;
		});
		starter.cancel.mockImplementation(async () => {
			if (runFinalizes) {
				row.status = "canceled";
			}
		});
		turnEvents.close("run-1");

		await service.cancel(SCOPE, "project-1", "turn-1", IP);

		expect(
			audit.record.mock.calls
				.filter(([event]) => event.action === "turn.end")
				.map(([event]) => [event.actorUserId, event.metadata]),
		).toEqual(written.map((metadata) => ["creator-1", metadata]));
	});

	it("404s on a turn of another project", async () => {
		const { service, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ projectId: "other" }));

		await expect(
			service.cancel(SCOPE, "project-1", "turn-1", IP),
		).rejects.toThrow(NotFoundException);
	});
});

describe("TurnsService.findActiveTurn / assertStreamAccess", () => {
	it("returns the active turn for a scoped v2 project", async () => {
		const { service, turns } = setup();
		turns.findActiveForProject.mockResolvedValue(turnRow());

		const result = await service.findActiveTurn(SCOPE, "project-1");

		expect(result?.id).toBe("turn-1");
	});

	it("hides a foreign turn behind 404 on stream access", async () => {
		const { service, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ projectId: "other" }));

		await expect(
			service.assertStreamAccess(SCOPE, "project-1", "turn-1"),
		).rejects.toThrow(NotFoundException);
	});
});

describe("TurnsService.handleTurnEnded", () => {
	it("does not release the worker's project lock or promote while the worker still holds it", async () => {
		const { lock, service, starter, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ status: "succeeded" }));
		await lock.acquire("project-1", "turn-1", 60_000);

		await service.handleTurnEnded("project-1", "turn-1");

		expect(await lock.holder("project-1")).toBe("turn-1");
		expect(turns.promoteOldestWaiting).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("promotes the next waiting turn when the row is terminal and the lock is already free", async () => {
		const { service, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ status: "succeeded" }));

		await service.handleTurnEnded("project-1", "turn-1");

		expect(turns.promoteOldestWaiting).toHaveBeenCalledWith("project-1");
	});

	it("revokes the run's proxy token when the ended turn had a run", async () => {
		const { counters, service, turns } = setup();
		turns.findById.mockResolvedValue(
			turnRow({ status: "succeeded", triggerRunId: "run-7" }),
		);

		await service.handleTurnEnded("project-1", "turn-1");

		expect(counters.revoked.has("run-7")).toBe(true);
	});

	it("revokes the host run token when a host turn ended", async () => {
		const { counters, service, turns } = setup();
		turns.findById.mockResolvedValue(
			turnRow({ runner: "host", status: "succeeded" }),
		);

		await service.handleTurnEnded("project-1", "turn-1");

		expect(counters.revoked.has("host-turn-1")).toBe(true);
	});

	it("does nothing while the row is still non-terminal", async () => {
		const { lock, service, turns } = setup();
		turns.findById.mockResolvedValue(turnRow({ status: "running" }));
		await lock.acquire("project-1", "turn-1", 60_000);

		await service.handleTurnEnded("project-1", "turn-1");

		expect(await lock.holder("project-1")).toBe("turn-1");
		expect(turns.promoteOldestWaiting).not.toHaveBeenCalled();
	});
});
