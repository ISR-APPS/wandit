import {
	BadRequestException,
	HttpException,
	HttpStatus,
	Logger,
	NotFoundException,
} from "@nestjs/common";
import {
	APP_AI_DEFAULT_MONTHLY_CAP_CREDITS,
	type CreateAppProjectRequest,
	createAppProjectRequestSchema,
	projectCostCapsSchema,
	type UpdateProjectCostCapsRequest,
} from "@wandit/contracts";
import type { StarterTemplate } from "@wandit/contracts/v2/starter-templates";
import { env } from "@wandit/env/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import { InsufficientCreditsError } from "../../../credits/domain/errors/insufficient-credits.error";
import type { ChatsRepository } from "../../../generation/infrastructure/persistence/chats.repository";
import {
	type ProjectScope,
	projectScopeFrom,
} from "../../../projects/domain/project-scope";
import type {
	ProjectQueryRow,
	ProjectsRepository,
} from "../../../projects/infrastructure/persistence/projects.repository";
import { BackendLimitReachedError } from "../../domain/errors/backend-limit-reached.error";
import { MobileTemplateUnavailableError } from "../../domain/errors/mobile-template-unavailable.error";
import { DEFAULT_PER_TURN_CAP_CREDITS } from "../../domain/turn-caps";
import type { LlmProxyRequestsRepository } from "../../infrastructure/persistence/llm-proxy-requests.repository";
import type { ProjectCostCapsRepository } from "../../infrastructure/persistence/project-cost-caps.repository";
import type { TemplateVersionService } from "../../infrastructure/template/template-version.service";
import type { TriggerApplyStarterTemplateTaskStarter } from "../../infrastructure/trigger/trigger-apply-starter-template-task-starter";
import { AppProjectsService } from "./app-projects.service";

const SCOPE: ProjectScope = projectScopeFrom(undefined, "user-1");
const INITIAL_RAILWAY_ENVIRONMENT_NAME = env.RAILWAY_ENVIRONMENT_NAME;
const INITIAL_NODE_ENV = env.NODE_ENV;

afterEach(() => {
	// SAFETY: restores the process env values after chatCost environment cases.
	(
		env as {
			NODE_ENV: string;
			RAILWAY_ENVIRONMENT_NAME?: string;
		}
	).NODE_ENV = INITIAL_NODE_ENV;
	if (INITIAL_RAILWAY_ENVIRONMENT_NAME === undefined) {
		Reflect.deleteProperty(env, "RAILWAY_ENVIRONMENT_NAME");
	} else {
		// SAFETY: restores the value the process had before the suite ran.
		(env as { RAILWAY_ENVIRONMENT_NAME?: string }).RAILWAY_ENVIRONMENT_NAME =
			INITIAL_RAILWAY_ENVIRONMENT_NAME;
	}
});
const BODY: CreateAppProjectRequest = {
	languages: ["fr", "en"],
	prompt: "Build me a booking app",
	targetPlatform: "web",
};

// The one entry of the fake catalog. The real catalog changes with each new starter template.
const STARTER_TEMPLATE: StarterTemplate = {
	category: "crm",
	description: { ar: "وصف", en: "A CRM app.", fr: "Une app CRM." },
	id: "crm-pro",
	kind: "app",
	mode: "light",
	name: "Crm Pro",
	shots: 0,
	tagline: {
		ar: "تتبع العملاء",
		en: "Track your clients",
		fr: "Suivez vos clients",
	},
};

function projectRow(overrides: Partial<ProjectQueryRow> = {}): ProjectQueryRow {
	return {
		access: null,
		activeSlug: null,
		createdAt: new Date("2026-08-01T08:00:00.000Z"),
		desktopEngine: null,
		engine: "v2_app",
		framework: "web-app",
		hideWanditBadge: false,
		id: "project-1",
		languages: ["fr", "en"],
		leadCount: 0,
		logoUrl: null,
		metaPixelId: null,
		name: "Booking app",
		pendingDeploymentCount: 0,
		previewImageUrl: null,
		prompt: "Build me a booking app",
		starterTemplateId: null,
		targetPlatform: "web",
		templateVersion: "web-app@1.0.0",
		tiktokPixelId: null,
		updatedAt: new Date("2026-08-01T09:00:00.000Z"),
		...overrides,
	};
}

function setup() {
	const projects = {
		clearStarterTemplateId: vi.fn<ProjectsRepository["clearStarterTemplateId"]>(
			async () => undefined,
		),
		createWithChatAndFirstMessage: vi.fn<
			ProjectsRepository["createWithChatAndFirstMessage"]
		>(async (input) => ({
			chatId: input.chatId,
			messageId: input.messageId,
			projectId: input.projectId,
		})),
		findByIdForScope: vi.fn<
			(
				scope: ProjectScope,
				projectId: string,
			) => Promise<ProjectQueryRow | null>
		>(async () => projectRow()),
		findEngineByIdForScope: vi.fn<ProjectsRepository["findEngineByIdForScope"]>(
			async () => "v2_app",
		),
	};
	const projectsService = {
		startBackgroundTitle: vi.fn(async () => undefined),
	};
	const turns = {
		create: vi.fn(async () => ({
			chatId: "chat-1",
			runId: "run-1",
			status: "queued" as const,
			streamUrl: "https://api.example.com/v2/turns/turn-1/stream",
			turnId: "turn-1",
		})),
	};
	const credits = {
		getSettledBalance: vi.fn(async () => ({
			balance: 5_000,
			plan: 0,
			promo: 0,
			settledBalance: 5_000,
			settledPlan: 0,
			settledPromo: 0,
			settledTopup: 0,
			starterPassRequired: false,
			topup: 0,
		})),
	};
	const templateVersion = {
		versionFor: vi.fn<TemplateVersionService["versionFor"]>((platform) =>
			platform === "web" ? "web-app@1.0.0" : "mobile-app@1.0.0",
		),
	};
	const analytics = { capture: vi.fn() };
	const v2Env = {
		V2_DEFAULT_MODEL: "model-1",
		V2_HARNESS: "claude-code" as const,
	};
	const costCaps = {
		findByProjectId: vi.fn<ProjectCostCapsRepository["findByProjectId"]>(
			async () => null,
		),
		upsert: vi.fn<ProjectCostCapsRepository["upsert"]>(
			async (_projectId, caps) => caps,
		),
	};
	const backends = {
		provisionBackend: vi.fn(async () => null),
	};
	const appCommits = {
		countVersions: vi.fn(async () => ({
			unpublishedChanges: 0,
			versionNumber: 0,
		})),
		hasFileChanges: vi.fn(async () => false),
	};
	const chats = {
		createProjectChat: vi.fn<ChatsRepository["createProjectChat"]>(),
		findAccessibleChatById: vi.fn<ChatsRepository["findAccessibleChatById"]>(
			async () => null,
		),
		findAccessibleChatByProjectId: vi.fn<
			ChatsRepository["findAccessibleChatByProjectId"]
		>(async () => ({
			id: "chat-1",
			projectId: "project-1",
			userId: "user-1",
		})),
		findEmptyProjectChat: vi.fn<ChatsRepository["findEmptyProjectChat"]>(
			async () => null,
		),
		insertUiMessagesIfAbsent: vi.fn<
			ChatsRepository["insertUiMessagesIfAbsent"]
		>(async () => undefined),
		listProjectChats: vi.fn<ChatsRepository["listProjectChats"]>(
			async () => [],
		),
	};
	const proxyRequests = {
		sumByChat: vi.fn<LlmProxyRequestsRepository["sumByChat"]>(),
	};
	const starterTemplateTasks = {
		start: vi.fn<TriggerApplyStarterTemplateTaskStarter["start"]>(
			async () => undefined,
		),
	};
	const paidOwners = {
		isPaidOwner: vi.fn<PaidOwnerRepository["isPaidOwner"]>(async () => true),
	};
	const starterTemplates = {
		find: (starterTemplateId: string) =>
			starterTemplateId === STARTER_TEMPLATE.id ? STARTER_TEMPLATE : undefined,
		hasArchive: vi.fn((_starterTemplateId: string) => true),
	};

	const service = new AppProjectsService(
		projects,
		projectsService,
		turns,
		credits,
		templateVersion,
		analytics,
		v2Env,
		costCaps,
		backends,
		appCommits,
		chats,
		proxyRequests,
		starterTemplateTasks,
		{ get: async () => ({ v2DisabledModels: [] }) },
		paidOwners,
		starterTemplates,
	);

	return {
		analytics,
		appCommits,
		backends,
		chats,
		costCaps,
		credits,
		paidOwners,
		projects,
		projectsService,
		proxyRequests,
		service,
		starterTemplates,
		starterTemplateTasks,
		templateVersion,
		turns,
	};
}

describe("AppProjectsService.create", () => {
	it("always blocks mobile app creation with 503 MOBILE_TEMPLATE_UNAVAILABLE and writes nothing", async () => {
		const { backends, credits, projects, service, templateVersion, turns } =
			setup();

		const failure = await service
			.create(
				SCOPE,
				{ ...BODY, targetPlatform: "mobile" },
				{ countryCode: "MA" },
			)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(MobileTemplateUnavailableError);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		const unavailable = failure as MobileTemplateUnavailableError;
		expect(unavailable.getStatus()).toBe(503);
		expect(unavailable.getResponse()).toMatchObject({
			code: "MOBILE_TEMPLATE_UNAVAILABLE",
		});
		expect(templateVersion.versionFor).not.toHaveBeenCalled();
		expect(credits.getSettledBalance).not.toHaveBeenCalled();
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(backends.provisionBackend).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	// The engine never changes after the create, so the stored value decides
	// the shell of every later build.
	it.each([
		{ body: { targetPlatform: "desktop" as const }, desktopEngine: "tauri" },
		{
			body: {
				desktopEngine: "electron" as const,
				targetPlatform: "desktop" as const,
			},
			desktopEngine: "electron",
		},
		{ body: { targetPlatform: "web" as const }, desktopEngine: null },
	])("stores the desktop engine $desktopEngine for $body", async ({
		body,
		desktopEngine,
	}) => {
		const { projects, service } = setup();

		await service.create(SCOPE, { ...BODY, ...body }, { countryCode: null });

		expect(
			projects.createWithChatAndFirstMessage.mock.calls[0]?.[0].app
				?.desktopEngine,
		).toBe(desktopEngine);
	});

	it("creates a web project when the body has no targetPlatform", async () => {
		const { projects, service } = setup();
		const body = createAppProjectRequestSchema.parse({
			languages: ["en"],
			prompt: "Build me a booking app",
		});

		await service.create(SCOPE, body, { countryCode: null });

		expect(projects.createWithChatAndFirstMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				app: expect.objectContaining({
					framework: "web-app",
					targetPlatform: "web",
					templateVersion: "web-app@1.0.0",
				}),
			}),
		);
	});

	it("rejects a raw provider model id with 400 V2_MODEL_DENIED and writes nothing", async () => {
		const { projects, service, turns } = setup();

		const failure = await service
			.create(
				SCOPE,
				{ ...BODY, model: "anthropic/claude-opus-5.5" },
				{ countryCode: null },
			)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BadRequestException);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		expect((failure as BadRequestException).getResponse()).toMatchObject({
			code: "V2_MODEL_DENIED",
		});
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("rejects a foreign attachment URL with INVALID_FILE_PART", async () => {
		const { projects, service } = setup();

		const failure = await service
			.create(
				SCOPE,
				{
					...BODY,
					attachments: [
						{
							mediaType: "image/png",
							url: "https://evil.example.com/uploads/user-1/u/f.png",
						},
					],
				},
				{ countryCode: null },
			)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BadRequestException);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		expect((failure as BadRequestException).getResponse()).toMatchObject({
			code: "INVALID_FILE_PART",
		});
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
	});

	it("answers 400 V2_MODEL_DENIED for an unpriced model and writes nothing", async () => {
		const { projects, service, turns } = setup();

		const failure = await service
			.create(SCOPE, { ...BODY, model: "x/unpriced" }, { countryCode: null })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(BadRequestException);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		expect((failure as BadRequestException).getResponse()).toMatchObject({
			code: "V2_MODEL_DENIED",
		});
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	// Product rule (founder, 2026-11-22): a payer that is not a paid owner runs only the standard models.
	it("answers 403 V2_MODEL_NEEDS_TOPUP for a premium model of a payer that is not a paid owner and writes nothing", async () => {
		const { paidOwners, projects, service, turns } = setup();
		paidOwners.isPaidOwner.mockResolvedValue(false);

		const failure = await service
			.create(SCOPE, { ...BODY, model: "nuclear" }, { countryCode: null })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(HttpException);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		expect((failure as HttpException).getResponse()).toMatchObject({
			code: "V2_MODEL_NEEDS_TOPUP",
		});
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("answers 402 on a zero settled balance and writes nothing", async () => {
		const { credits, projects, service, turns } = setup();
		credits.getSettledBalance.mockResolvedValue({
			balance: 0,
			plan: 0,
			promo: 0,
			settledBalance: 0,
			settledPlan: 0,
			settledPromo: 0,
			settledTopup: 0,
			starterPassRequired: false,
			topup: 0,
		});

		const failure = await service
			.create(SCOPE, BODY, { countryCode: "MA" })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(InsufficientCreditsError);
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(turns.create).not.toHaveBeenCalled();
	});

	it("answers 402 with the Starter pass reason while the pool has credits it cannot spend", async () => {
		const { credits, projects, service } = setup();
		credits.getSettledBalance.mockResolvedValue({
			balance: 2_000,
			plan: 0,
			promo: 2_000,
			settledBalance: 2_000,
			settledPlan: 0,
			settledPromo: 2_000,
			settledTopup: 0,
			starterPassRequired: true,
			topup: 0,
		});

		const failure = await service
			.create(SCOPE, BODY, { countryCode: "MA" })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(InsufficientCreditsError);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		expect((failure as InsufficientCreditsError).getResponse()).toMatchObject({
			details: { reason: "starter_pass_required" },
		});
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
	});

	it("writes the v2_app block and starts the first turn on the written message", async () => {
		const { analytics, projects, projectsService, service, turns } = setup();

		const result = await service.create(SCOPE, BODY, { countryCode: "MA" });

		const input = projects.createWithChatAndFirstMessage.mock.calls[0]?.[0];
		if (!input) {
			throw new Error("createWithChatAndFirstMessage was not called");
		}
		expect(input).toMatchObject({
			app: {
				framework: "web-app",
				harness: "claude_code",
				languages: ["fr", "en"],
				model: "model-1",
				targetPlatform: "web",
				templateVersion: "web-app@1.0.0",
			},
			name: "Build me a booking app",
			scope: SCOPE,
		});
		expect(turns.create).toHaveBeenCalledWith(
			SCOPE,
			input.projectId,
			{
				attachments: undefined,
				chatId: input.chatId,
				composer: undefined,
				message: BODY.prompt,
			},
			{ existingMessageId: input.messageId },
		);
		expect(result).toEqual({
			chatId: input.chatId,
			projectId: input.projectId,
			turnId: "turn-1",
		});
		expect(projectsService.startBackgroundTitle).toHaveBeenCalledWith(
			expect.objectContaining({
				projectId: input.projectId,
				scope: SCOPE,
			}),
		);
		expect(analytics.capture).toHaveBeenCalledWith(
			"user-1",
			"v2_project_created",
			{
				countryCode: "MA",
				framework: "web-app",
				languages: ["fr", "en"],
				mode: "build",
				organizationId: null,
				projectId: input.projectId,
				targetPlatform: "web",
				templateVersion: "web-app@1.0.0",
				turnStarted: true,
			},
		);
	});

	it("hands the new project to backend provisioning before the first turn", async () => {
		const { backends, projects, service } = setup();

		await service.create(SCOPE, BODY, { countryCode: "MA" });

		const input = projects.createWithChatAndFirstMessage.mock.calls[0]?.[0];
		if (!input) {
			throw new Error("createWithChatAndFirstMessage was not called");
		}
		expect(backends.provisionBackend).toHaveBeenCalledTimes(1);
		expect(backends.provisionBackend).toHaveBeenCalledWith(input.projectId, {
			countryCode: "MA",
			organizationId: null,
			userId: "user-1",
		});
	});

	it("still answers the ids when backend provisioning throws", async () => {
		const { backends, service } = setup();
		backends.provisionBackend.mockRejectedValue(new Error("db down"));
		const errorLog = vi.spyOn(Logger.prototype, "error");

		const result = await service.create(SCOPE, BODY, { countryCode: null });

		expect(result.projectId).toMatch(/^[0-9a-f-]{36}$/u);
		expect(result.chatId).toMatch(/^[0-9a-f-]{36}$/u);
		expect(result.turnId).toBe("turn-1");
		expect(errorLog).toHaveBeenCalledWith(
			expect.stringContaining("Backend provisioning failed"),
		);
		errorLog.mockRestore();
	});

	it("still answers the ids and logs no error when the payer has no backend slot", async () => {
		const { backends, service } = setup();
		backends.provisionBackend.mockRejectedValue(
			new BackendLimitReachedError(0, "user"),
		);
		const errorLog = vi.spyOn(Logger.prototype, "error");

		const result = await service.create(SCOPE, BODY, { countryCode: null });

		expect(result.turnId).toBe("turn-1");
		expect(errorLog).not.toHaveBeenCalled();
		errorLog.mockRestore();
	});

	// The stored reply gives the chat its error card and Retry. Only our HTTP
	// errors show their own text; any other text stays in the log.
	it.each([
		{
			name: "429 TOO_MANY_ACTIVE_TURNS",
			error: new HttpException(
				{
					code: "TOO_MANY_ACTIVE_TURNS",
					message: "Too many turns are running for this user",
				},
				HttpStatus.TOO_MANY_REQUESTS,
			),
			stored: {
				code: "TOO_MANY_ACTIVE_TURNS",
				message: "Too many turns are running for this user",
				retryable: true,
			},
		},
		{
			name: "an internal error",
			error: new Error("hold failed"),
			stored: {
				code: "create_failed",
				message: "The build did not start. Send your message again.",
				retryable: true,
			},
		},
	])("answers turnId null and stores an error reply when the first turn throws $name", async ({
		error,
		stored,
	}) => {
		const { chats, service, turns } = setup();
		turns.create.mockRejectedValue(error);

		const result = await service.create(SCOPE, BODY, { countryCode: null });

		expect(result.turnId).toBeNull();
		expect(result.projectId).toMatch(/^[0-9a-f-]{36}$/u);
		expect(chats.insertUiMessagesIfAbsent).toHaveBeenCalledWith(
			result.chatId,
			[
				{
					id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
					parts: [{ data: stored, id: "turn-error", type: "data-turn-error" }],
					role: "assistant",
				},
			],
			null,
		);
	});

	it("captures the org id on v2_project_created when scope is org", async () => {
		const { analytics, backends, service } = setup();

		await service.create(
			{
				actorIsLimitExempt: false,
				actorRoles: ["member"],
				kind: "org",
				organizationId: "org-1",
				actorUserId: "user-1",
			},
			BODY,
			{ countryCode: null },
		);

		expect(analytics.capture).toHaveBeenCalledWith(
			"user-1",
			"v2_project_created",
			expect.objectContaining({ organizationId: "org-1" }),
		);
		expect(backends.provisionBackend).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ organizationId: "org-1" }),
		);
	});
});

describe("AppProjectsService.createFromStarterTemplate", () => {
	const STARTER_BODY = {
		locale: "fr",
		starterTemplateId: STARTER_TEMPLATE.id,
	} as const;

	it.each([
		{
			archive: true,
			id: "not-in-catalog",
			name: "an id that the catalog does not hold",
		},
		{
			archive: false,
			id: STARTER_TEMPLATE.id,
			name: "a catalog entry with no archive on the server",
		},
	])("answers 404 STARTER_TEMPLATE_NOT_FOUND and writes no row for $name", async ({
		archive,
		id,
	}) => {
		const {
			credits,
			projects,
			service,
			starterTemplates,
			starterTemplateTasks,
		} = setup();
		starterTemplates.hasArchive.mockReturnValue(archive);

		const failure = await service
			.createFromStarterTemplate(
				SCOPE,
				{ locale: "en", starterTemplateId: id },
				{ countryCode: null },
			)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(NotFoundException);
		// SAFETY: toBeInstanceOf proves the type; getResponse carries the body.
		expect((failure as NotFoundException).getResponse()).toMatchObject({
			code: "STARTER_TEMPLATE_NOT_FOUND",
		});
		expect(credits.getSettledBalance).not.toHaveBeenCalled();
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(starterTemplateTasks.start).not.toHaveBeenCalled();
	});

	it("answers 402 on a zero settled balance before any row and any task", async () => {
		const { backends, credits, projects, service, starterTemplateTasks } =
			setup();
		credits.getSettledBalance.mockResolvedValue({
			balance: 0,
			plan: 0,
			promo: 0,
			settledBalance: 0,
			settledPlan: 0,
			settledPromo: 0,
			settledTopup: 0,
			starterPassRequired: false,
			topup: 0,
		});

		const failure = await service
			.createFromStarterTemplate(SCOPE, STARTER_BODY, { countryCode: null })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(InsufficientCreditsError);
		expect(projects.createWithChatAndFirstMessage).not.toHaveBeenCalled();
		expect(backends.provisionBackend).not.toHaveBeenCalled();
		expect(starterTemplateTasks.start).not.toHaveBeenCalled();
	});

	it("still answers the ids when the task handoff fails, clears the column, and stores the failed note", async () => {
		const { chats, projects, service, starterTemplateTasks, turns } = setup();
		starterTemplateTasks.start.mockRejectedValue(new Error("trigger down"));

		const result = await service.createFromStarterTemplate(
			SCOPE,
			STARTER_BODY,
			{ countryCode: null },
		);

		const written = projects.createWithChatAndFirstMessage.mock.calls[0]?.[0];
		expect(result).toEqual({
			chatId: written?.chatId,
			projectId: written?.projectId,
			turnId: null,
		});
		// No agent turn runs on this path, also not after a failed handoff.
		expect(turns.create).not.toHaveBeenCalled();
		expect(projects.clearStarterTemplateId).toHaveBeenCalledWith(
			result.projectId,
			STARTER_TEMPLATE.id,
		);
		expect(chats.insertUiMessagesIfAbsent).toHaveBeenCalledWith(
			result.chatId,
			[
				expect.objectContaining({
					parts: [
						{
							data: {
								starterTemplateId: STARTER_TEMPLATE.id,
								status: "failed",
							},
							id: "starter-template",
							type: "data-starter-template",
						},
					],
					role: "assistant",
				}),
			],
			null,
		);
	});
});

describe("AppProjectsService.get", () => {
	it("maps a v2_app row to the contract", async () => {
		const { service } = setup();

		const project = await service.get(SCOPE, "project-1");

		expect(project).toMatchObject({
			engine: "v2_app",
			framework: "web-app",
			hasCodeChanges: false,
			languages: ["fr", "en"],
			targetPlatform: "web",
			templateVersion: "web-app@1.0.0",
		});
	});

	it("answers hasCodeChanges from the commits of the project", async () => {
		const { appCommits, service } = setup();
		appCommits.hasFileChanges.mockResolvedValue(true);

		const project = await service.get(SCOPE, "project-1");

		expect(project.hasCodeChanges).toBe(true);
		expect(appCommits.hasFileChanges).toHaveBeenCalledWith("project-1");
	});

	it("answers the version counts of the project", async () => {
		const { appCommits, service } = setup();
		appCommits.countVersions.mockResolvedValue({
			unpublishedChanges: 2,
			versionNumber: 7,
		});

		const project = await service.get(SCOPE, "project-1");

		expect(project).toMatchObject({ unpublishedChanges: 2, versionNumber: 7 });
		expect(appCommits.countVersions).toHaveBeenCalledWith("project-1");
	});

	// The web waits while the id is set and the project has no code. The
	// limit is 35 minutes from the create.
	it.each([
		{
			ageMinutes: 36,
			answeredId: null,
			hasCodeChanges: false,
			name: "ends the apply of an old project with no code",
		},
		{
			ageMinutes: 34,
			answeredId: STARTER_TEMPLATE.id,
			hasCodeChanges: false,
			name: "keeps the apply of a new project with no code",
		},
		{
			ageMinutes: 36,
			answeredId: STARTER_TEMPLATE.id,
			hasCodeChanges: true,
			name: "keeps the id of an old project that has its code",
		},
	])("$name", async ({ ageMinutes, answeredId, hasCodeChanges }) => {
		const { appCommits, chats, projects, service } = setup();
		projects.findByIdForScope.mockResolvedValue(
			projectRow({
				createdAt: new Date(Date.now() - ageMinutes * 60_000),
				starterTemplateId: STARTER_TEMPLATE.id,
			}),
		);
		appCommits.hasFileChanges.mockResolvedValue(hasCodeChanges);

		const project = await service.get(SCOPE, "project-1");

		const isEnded = answeredId === null;
		expect(project.starterTemplateId).toBe(answeredId);
		expect(projects.clearStarterTemplateId).toHaveBeenCalledTimes(
			isEnded ? 1 : 0,
		);
		// The failed note goes to the first chat of the project.
		expect(chats.insertUiMessagesIfAbsent).toHaveBeenCalledTimes(
			isEnded ? 1 : 0,
		);
	});

	// A lost note leaves the web with an empty project and no failure notice.
	it("keeps the id when the failed note write throws, so the next get tries again", async () => {
		const { appCommits, chats, projects, service } = setup();
		projects.findByIdForScope.mockResolvedValue(
			projectRow({
				createdAt: new Date(Date.now() - 36 * 60_000),
				starterTemplateId: STARTER_TEMPLATE.id,
			}),
		);
		appCommits.hasFileChanges.mockResolvedValue(false);
		chats.insertUiMessagesIfAbsent.mockRejectedValue(new Error("db down"));

		await service.get(SCOPE, "project-1");

		expect(projects.clearStarterTemplateId).not.toHaveBeenCalled();
	});

	it("404s on a v1_page row", async () => {
		const { projects, service } = setup();
		projects.findByIdForScope.mockResolvedValue(
			projectRow({ engine: "v1_page", targetPlatform: null }),
		);

		await expect(service.get(SCOPE, "project-1")).rejects.toBeInstanceOf(
			NotFoundException,
		);
	});

	it("404s on a missing row", async () => {
		const { appCommits, projects, service } = setup();
		projects.findByIdForScope.mockResolvedValue(null);

		await expect(service.get(SCOPE, "project-1")).rejects.toBeInstanceOf(
			NotFoundException,
		);
		// The commits of a project out of scope are never read.
		expect(appCommits.hasFileChanges).not.toHaveBeenCalled();
	});
});

describe("AppProjectsService.listChats", () => {
	it("maps raw chat model ids to opaque tier keys", async () => {
		const { chats, service } = setup();
		chats.listProjectChats.mockResolvedValue([
			{
				createdAt: new Date("2026-08-02T10:00:00.000Z"),
				id: "chat-1",
				lastMessageAt: null,
				model: "anthropic/claude-opus-5.5",
				title: "First",
			},
			{
				createdAt: new Date("2026-08-02T11:00:00.000Z"),
				id: "chat-2",
				lastMessageAt: null,
				model: "anthropic/claude-opus-5",
				title: "Retired",
			},
			{
				createdAt: new Date("2026-08-02T12:00:00.000Z"),
				id: "chat-3",
				lastMessageAt: null,
				model: null,
				title: "Empty",
			},
		]);

		const result = await service.listChats(SCOPE, "project-1");

		expect(result.chats.map((chat) => chat.model)).toEqual([
			"nuclear",
			"legacy",
			null,
		]);
	});
});

describe("AppProjectsService.chatCost", () => {
	it.each([
		{ name: "a chat out of scope", chat: null },
		{
			name: "a chat of another project",
			chat: { id: "chat-1", projectId: "project-2", userId: "user-1" },
		},
	])("404s on $name and reads no cost", async ({ chat }) => {
		const { chats, proxyRequests, service } = setup();
		chats.findAccessibleChatById.mockResolvedValue(chat);

		await expect(
			service.chatCost(SCOPE, "project-1", "chat-1"),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(proxyRequests.sumByChat).not.toHaveBeenCalled();
	});

	it("404s in Railway production before checking project or reading cost", async () => {
		// SAFETY: env is mutable at runtime; afterEach restores it.
		(env as { RAILWAY_ENVIRONMENT_NAME?: string }).RAILWAY_ENVIRONMENT_NAME =
			"production";
		const { chats, proxyRequests, service } = setup();

		await expect(
			service.chatCost(SCOPE, "project-1", "chat-1"),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(chats.findAccessibleChatById).not.toHaveBeenCalled();
		expect(proxyRequests.sumByChat).not.toHaveBeenCalled();
	});

	it("omits byModel outside development so staging does not expose raw model ids", async () => {
		// SAFETY: env is mutable at runtime; afterEach restores NODE_ENV.
		(env as { NODE_ENV: string }).NODE_ENV = "production";
		// SAFETY: env is mutable at runtime; afterEach restores RAILWAY_ENVIRONMENT_NAME.
		(env as { RAILWAY_ENVIRONMENT_NAME?: string }).RAILWAY_ENVIRONMENT_NAME =
			"staging";
		const { chats, proxyRequests, service } = setup();
		chats.findAccessibleChatById.mockResolvedValue({
			id: "chat-1",
			projectId: "project-1",
			userId: "user-1",
		});
		proxyRequests.sumByChat.mockResolvedValue({
			byModel: [
				{
					model: "anthropic/claude-opus-5.5",
					requestCount: 2,
					usdMicros: 50_000,
				},
			],
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			credits: 200,
			inputTokens: 0,
			outputTokens: 0,
			turnCount: 1,
			usdMicros: 50_000,
		});

		const result = await service.chatCost(SCOPE, "project-1", "chat-1");

		expect(result.byModel).toEqual([]);
		expect(result.credits).toBe(200);
		expect(result.turnCount).toBe(1);
		expect(result.usdMicros).toBe(50_000);
	});
});

describe("AppProjectsService.createChat", () => {
	// A second click on "new conversation" must not add a second empty row.
	it("answers the empty chat of the project and inserts no row", async () => {
		const { chats, service } = setup();
		chats.findEmptyProjectChat.mockResolvedValue({
			createdAt: new Date("2026-08-02T10:00:00.000Z"),
			id: "chat-empty",
		});

		const result = await service.createChat(SCOPE, "project-1");

		expect(result.chat).toEqual({
			createdAt: "2026-08-02T10:00:00.000Z",
			id: "chat-empty",
			lastMessageAt: null,
			model: null,
			title: null,
		});
		expect(chats.createProjectChat).not.toHaveBeenCalled();
	});
});

describe("AppProjectsService.getCostCaps", () => {
	it("answers the stored caps row", async () => {
		const { costCaps, service } = setup();
		costCaps.findByProjectId.mockResolvedValue({
			monthlyCapCredits: 10_000,
			perTurnCapCredits: 2_500,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: 500,
		});

		const caps = await service.getCostCaps(SCOPE, "project-1");

		expect(caps).toEqual({
			monthlyCapCredits: 10_000,
			perTurnCapCredits: 2_500,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: 500,
		});
		expect(costCaps.findByProjectId).toHaveBeenCalledWith("project-1");
	});

	it("answers the plan defaults when the project has no caps row", async () => {
		const { service } = setup();

		const caps = await service.getCostCaps(SCOPE, "project-1");

		expect(caps).toEqual({
			monthlyCapCredits: null,
			perTurnCapCredits: DEFAULT_PER_TURN_CAP_CREDITS,
			appAiMonthlyCapCredits: APP_AI_DEFAULT_MONTHLY_CAP_CREDITS,
			appAiDailyCapCredits: null,
		});
	});

	// Bug: the web client parses this answer. A default above the contract max showed an error card.
	it("answers defaults that the client contract accepts", async () => {
		const { service } = setup();

		const caps = await service.getCostCaps(SCOPE, "project-1");

		expect(projectCostCapsSchema.safeParse(caps).success).toBe(true);
	});

	it("404s on a v1_page project without reading caps", async () => {
		const { costCaps, projects, service } = setup();
		projects.findEngineByIdForScope.mockResolvedValue("v1_page");

		await expect(
			service.getCostCaps(SCOPE, "project-1"),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(costCaps.findByProjectId).not.toHaveBeenCalled();
	});

	it("404s on a missing or out-of-scope project", async () => {
		const { projects, service } = setup();
		projects.findEngineByIdForScope.mockResolvedValue(null);

		await expect(
			service.getCostCaps(SCOPE, "project-1"),
		).rejects.toBeInstanceOf(NotFoundException);
	});
});

describe("AppProjectsService.updateCostCaps", () => {
	it("upserts the body under the acting user and answers the row", async () => {
		const { costCaps, service } = setup();
		const body: UpdateProjectCostCapsRequest = {
			monthlyCapCredits: 20_000,
			perTurnCapCredits: null,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: 1_500,
		};

		const caps = await service.updateCostCaps(SCOPE, "project-1", body);

		expect(costCaps.upsert).toHaveBeenCalledWith("project-1", body, "user-1");
		expect(caps).toEqual({
			monthlyCapCredits: 20_000,
			perTurnCapCredits: null,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: 1_500,
		});
	});

	it("404s on a non-V2 or out-of-scope project and writes nothing", async () => {
		const { costCaps, projects, service } = setup();
		projects.findEngineByIdForScope.mockResolvedValue(null);

		await expect(
			service.updateCostCaps(SCOPE, "project-1", {
				monthlyCapCredits: 1,
				perTurnCapCredits: 1,
				appAiMonthlyCapCredits: null,
				appAiDailyCapCredits: null,
			}),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(costCaps.upsert).not.toHaveBeenCalled();
	});
});
