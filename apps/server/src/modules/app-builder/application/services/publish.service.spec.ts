import {
	ConflictException,
	NotFoundException,
	ServiceUnavailableException,
} from "@nestjs/common";
import {
	DEFAULT_APP_WORKER_LIMITS,
	type PublishGateFinding,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettledCreditBalance } from "../../../credits/application/services/credits.service";
import { InsufficientCreditsError } from "../../../credits/domain/errors/insufficient-credits.error";
import {
	type ProjectScope,
	projectScopeFrom,
} from "../../../projects/domain/project-scope";
import {
	SlugReservedError,
	SlugTakenError,
} from "../../../sites/domain/errors/site.errors";
import type {
	AppBranchHead,
	ScopedAppProject,
} from "../../infrastructure/persistence/app-commits.repository";
import type {
	AppBuildRow,
	AppDeploymentRow,
	InsertAppBuildResult,
	NewAppBuild,
	PublishProjectRow,
} from "../../infrastructure/persistence/app-publish.repository";
import type { AuditRecord } from "./audit-events.service";
import { PublishService } from "./publish.service";

const PROJECT_ID = "0f3a9c1b-4e7d-4a2b-9c3d-1e2f3a4b5c6d";
const BUILD_ID = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const SOURCE_BUILD_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const REQUEST_KEY = "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SCOPE: ProjectScope = projectScopeFrom(undefined, "user-1");
// A member of an org workspace who did not create the project ("user-1").
// The owner checks read only `actorUserId`.
const OTHER_MEMBER: ProjectScope = {
	actorIsLimitExempt: false,
	actorRoles: ["member"],
	kind: "org",
	organizationId: "org-1",
	actorUserId: "user-2",
};
// The owner of team "org-1" who did not create the project ("user-1").
const TEAM_OWNER: ProjectScope = { ...OTHER_MEMBER, actorRoles: ["owner"] };
const HEAD_SHA = "b".repeat(40);
const IP = "203.0.113.9";
const ROLLBACK_BODY = { deploymentId: "deployment-1", requestKey: REQUEST_KEY };
const OVERRIDE_BODY = { buildId: BUILD_ID, requestKey: REQUEST_KEY };

// The owner may publish past an open table ("Publish anyway").
const RLS_FINDING: PublishGateFinding = {
	kind: "rls_probe",
	reason: "no_rls",
	relation: "bookings",
	severity: "block",
};
// A secret, a phishing name, and an ERROR lint never pass "Publish anyway".
const PHISHING_FINDING: PublishGateFinding = {
	kind: "phishing",
	severity: "block",
	target: "paypal-login.example.com",
	term: "paypal",
};
const SECRET_FINDING: PublishGateFinding = {
	kind: "secret",
	path: "client/assets/index.js",
	rule: "stripe_live_secret_key",
	sample: "sk_live_…a1b2",
	severity: "block",
};
const ERROR_ADVISOR_FINDING: PublishGateFinding = {
	detail: "Table public.bookings has row level security off",
	kind: "advisor",
	level: "ERROR",
	lintId: "rls_disabled_in_public",
	remediationUrl: null,
	severity: "block",
	title: "RLS disabled in public",
};

// The env values the publish guards read. Each case starts configured.
const R2_KEYS = [
	"R2_ACCOUNT_ID",
	"R2_ACCESS_KEY_ID",
	"R2_SECRET_ACCESS_KEY",
	"R2_BUCKET",
] as const;
const INITIAL_ENV = new Map(
	[...R2_KEYS, "ALLOW_PUBLISH_WITHOUT_KV", "SITES_SLUG_SUFFIX"].map((key) => [
		key,
		Reflect.get(env, key),
	]),
);

beforeEach(() => {
	for (const key of R2_KEYS) {
		Reflect.set(env, key, "r2-value");
	}
	// deleteProperty, not `= false`: on process.env the assignment would
	// coerce to the truthy string "false".
	Reflect.deleteProperty(env, "ALLOW_PUBLISH_WITHOUT_KV");
	Reflect.deleteProperty(env, "SITES_SLUG_SUFFIX");
});

afterEach(() => {
	for (const [key, value] of INITIAL_ENV) {
		if (value === undefined) {
			Reflect.deleteProperty(env, key);
		} else {
			Reflect.set(env, key, value);
		}
	}
});

function buildRow(overrides: Partial<AppBuildRow> = {}): AppBuildRow {
	return {
		bytes: null,
		commitSha: HEAD_SHA,
		completedAt: null,
		createdAt: new Date("2026-10-01T10:00:00.000Z"),
		errorCode: null,
		errorMessage: null,
		fileCount: null,
		gateFindings: [],
		gateOverride: false,
		id: BUILD_ID,
		organizationId: null,
		projectId: PROJECT_ID,
		requestedSlug: null,
		requestKey: REQUEST_KEY,
		sourceBuildId: null,
		status: "queued",
		storedBytes: null,
		triggerRunId: null,
		updatedAt: new Date("2026-10-01T10:00:00.000Z"),
		userId: "user-1",
		...overrides,
	};
}

function projectRow(
	overrides: Partial<PublishProjectRow> = {},
): PublishProjectRow {
	return {
		deletedAt: null,
		engine: "v2_app",
		framework: "web-app",
		name: "Booking App",
		organizationId: null,
		suspendedAt: null,
		suspendedReasonCode: null,
		templateVersion: "web-app@1.0.0",
		userId: "user-1",
		...overrides,
	};
}

function deploymentRow(
	overrides: Partial<AppDeploymentRow> = {},
): AppDeploymentRow {
	return {
		buildId: SOURCE_BUILD_ID,
		commitSha: "a".repeat(40),
		createdAt: new Date("2026-09-30T10:00:00.000Z"),
		error: null,
		id: "deployment-1",
		kind: "app",
		projectId: PROJECT_ID,
		slug: "booking-app",
		status: "superseded",
		updatedAt: new Date("2026-09-30T11:00:00.000Z"),
		versionId: null,
		...overrides,
	};
}

// A settled balance snapshot in centi-credits; only the two totals matter here.
function balance(settledBalance: number): SettledCreditBalance {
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

function setup() {
	const order: string[] = [];
	const publish = {
		failStaleLive: vi.fn(async (_projectId: string, _olderThan: Date) => 0),
		findById: vi.fn(
			async (_id: string): Promise<AppBuildRow | null> =>
				buildRow({ id: SOURCE_BUILD_ID, status: "published", storedBytes: 64 }),
		),
		findByRequestKey: vi.fn(
			async (_projectId: string, _key: string): Promise<AppBuildRow | null> =>
				null,
		),
		findDeployment: vi.fn(
			async (
				_projectId: string,
				_id: string,
			): Promise<AppDeploymentRow | null> => deploymentRow(),
		),
		findLatest: vi.fn(async (): Promise<AppBuildRow | null> => null),
		findLive: vi.fn(
			async (_projectId: string): Promise<AppBuildRow | null> => null,
		),
		findLiveDeployment: vi.fn(
			async (_projectId: string): Promise<AppDeploymentRow | null> => null,
		),
		findProject: vi.fn(
			async (_projectId: string): Promise<PublishProjectRow | null> =>
				projectRow(),
		),
		insertQueued: vi.fn(
			async (input: NewAppBuild): Promise<InsertAppBuildResult> => ({
				kind: "created",
				row: buildRow({
					commitSha: input.commitSha,
					gateOverride: input.gateOverride,
					requestedSlug: input.requestedSlug,
					sourceBuildId: input.sourceBuildId,
				}),
			}),
		),
		listDeployments: vi.fn(
			async (
				_projectId: string,
				_limit: number,
			): Promise<AppDeploymentRow[]> => [],
		),
		setTriggerRunId: vi.fn(async (_id: string, _runId: string) => undefined),
		transition: vi.fn(async () =>
			buildRow({ errorCode: "start_failed", status: "failed" }),
		),
		updateActiveDeploymentSlug: vi.fn(
			async (input: {
				expectedId: string;
				expectedSlug: string;
				projectId: string;
				requireNoLiveBuild?: boolean;
				slug: string;
			}): Promise<AppDeploymentRow | null> =>
				deploymentRow({
					id: input.expectedId,
					slug: input.slug,
					status: "active",
				}),
		),
	};
	const deployments = {
		healStalePending: vi.fn(async (_projectId: string) => undefined),
		isSlugTakenByOther: vi.fn(
			async (_slug: string, _projectId: string) => false,
		),
		unpublishActive: vi.fn(async (_projectId: string) => {
			order.push("unpublish-row");
			return null;
		}),
	};
	const appCommits = {
		findBranch: vi.fn(
			async (): Promise<AppBranchHead | null> => ({ headSha: HEAD_SHA }),
		),
		findScopedProject: vi.fn(
			async (): Promise<ScopedAppProject | null> => ({
				engine: "v2_app",
				framework: "web-app",
				id: PROJECT_ID,
				name: "My app",
				organizationId: null,
				templateVersion: "web-app@1.0.0",
				userId: "user-1",
			}),
		),
	};
	const credits = {
		getSettledBalance: vi.fn(async () => balance(500)),
	};
	const routing = {
		deleteHostPointer: vi.fn(async (_host: string) => {
			order.push("pointer");
		}),
		isKvConfigured: vi.fn(() => true),
		putHostPointer: vi.fn(
			async (_host: string, _pointer: Record<string, unknown>) => {
				order.push("put-pointer");
			},
		),
	};
	const starter = { start: vi.fn(async () => ({ runId: "run-1" })) };
	const audit = {
		record: vi.fn(async (_event: AuditRecord): Promise<void> => undefined),
	};
	const authUrlSync = {
		onProjectDomainsChanged: vi.fn(
			async (_projectId: string): Promise<void> => undefined,
		),
	};
	const workers = {
		deleteScript: vi.fn(async () => {
			order.push("worker");
			return "deleted" as const;
		}),
	};
	const paidOwners = {
		isPaidOwner: vi.fn(async () => true),
	};
	const service = new PublishService(
		publish,
		deployments,
		appCommits,
		credits,
		routing,
		starter,
		audit,
		authUrlSync,
		workers,
		paidOwners,
	);
	return {
		appCommits,
		audit,
		authUrlSync,
		credits,
		deployments,
		order,
		paidOwners,
		publish,
		routing,
		service,
		starter,
		workers,
	};
}

describe("PublishService.publishHead", () => {
	it("queues the head of main and starts the task", async () => {
		const { publish, service, starter } = setup();

		const build = await service.publishHead(SCOPE, PROJECT_ID, {
			requestKey: REQUEST_KEY,
		});

		expect(build).toMatchObject({ id: BUILD_ID, status: "queued" });
		expect(publish.insertQueued).toHaveBeenCalledWith({
			commitSha: HEAD_SHA,
			gateOverride: false,
			organizationId: null,
			projectId: PROJECT_ID,
			requestedSlug: null,
			requestKey: REQUEST_KEY,
			sourceBuildId: null,
			userId: "user-1",
		});
		expect(starter.start).toHaveBeenCalledWith({
			buildId: BUILD_ID,
			projectId: PROJECT_ID,
		});
		expect(publish.setTriggerRunId).toHaveBeenCalledWith(BUILD_ID, "run-1");
	});

	it("answers the first build for a retried request key and starts nothing", async () => {
		const { publish, service, starter } = setup();
		publish.findByRequestKey.mockResolvedValue(
			buildRow({ status: "building" }),
		);

		const build = await service.publishHead(SCOPE, PROJECT_ID, {
			requestKey: REQUEST_KEY,
		});

		expect(build.status).toBe("building");
		expect(publish.insertQueued).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("answers 503 V2_ENV_MISSING without the W4P client and writes nothing", async () => {
		const base = setup();
		const service = new PublishService(
			base.publish,
			base.deployments,
			base.appCommits,
			base.credits,
			base.routing,
			base.starter,
			base.audit,
			base.authUrlSync,
			null,
			base.paidOwners,
		);

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toMatchObject({
			response: { code: "V2_ENV_MISSING" },
		});
		expect(base.publish.insertQueued).not.toHaveBeenCalled();
	});

	it("answers 503 V2_ENV_MISSING without R2", async () => {
		const { service } = setup();
		Reflect.deleteProperty(env, "R2_BUCKET");

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toBeInstanceOf(ServiceUnavailableException);
	});

	it("answers 503 PUBLISH_UNAVAILABLE without KV, and allows the local switch", async () => {
		const { routing, service } = setup();
		routing.isKvConfigured.mockReturnValue(false);

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toMatchObject({ response: { code: "PUBLISH_UNAVAILABLE" } });

		Reflect.set(env, "ALLOW_PUBLISH_WITHOUT_KV", "true");
		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).resolves.toMatchObject({ status: "queued" });
	});

	it("answers 402 on a negative settled balance and publishes on zero", async () => {
		const { credits, publish, service } = setup();
		credits.getSettledBalance.mockResolvedValueOnce(balance(-120));

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toBeInstanceOf(InsufficientCreditsError);
		expect(publish.insertQueued).not.toHaveBeenCalled();

		credits.getSettledBalance.mockResolvedValueOnce(balance(0));
		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).resolves.toMatchObject({ status: "queued" });
	});

	it("answers 409 PUBLISH_NO_VERSION without a saved head", async () => {
		const { appCommits, service } = setup();
		appCommits.findBranch.mockResolvedValue({ headSha: null });

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toMatchObject({ response: { code: "PUBLISH_NO_VERSION" } });
	});

	it("answers 409 PUBLISH_ACTIVE while a publish runs, also when the live index wins", async () => {
		const { publish, service } = setup();
		publish.findLive.mockResolvedValueOnce(buildRow({ status: "building" }));

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toMatchObject({ response: { code: "PUBLISH_ACTIVE" } });

		publish.insertQueued.mockResolvedValueOnce({ kind: "live_exists" });
		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toBeInstanceOf(ConflictException);
	});

	it("starts nothing when a parallel retry of the same key wrote its row first", async () => {
		const { publish, service, starter } = setup();
		publish.insertQueued.mockResolvedValueOnce({
			kind: "request_exists",
			row: buildRow({ status: "building" }),
		});

		const build = await service.publishHead(SCOPE, PROJECT_ID, {
			requestKey: REQUEST_KEY,
		});

		expect(build.status).toBe("building");
		expect(starter.start).not.toHaveBeenCalled();
	});

	// An MCP agent writes its own requestKey and can reuse it after a new version.
	it.each([
		["the earlier build of the key", "early"],
		["the row of a parallel call with the same key", "parallel"],
	] as const)("answers REQUEST_KEY_REUSED when %s has another commit than the head", async (_label, replayPath) => {
		const { publish, service } = setup();
		const otherVersionBuild = buildRow({
			commitSha: "c".repeat(40),
			status: "building",
		});
		if (replayPath === "early") {
			publish.findByRequestKey.mockResolvedValue(otherVersionBuild);
		} else {
			publish.insertQueued.mockResolvedValueOnce({
				kind: "request_exists",
				row: otherVersionBuild,
			});
		}

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toMatchObject({ response: { code: "REQUEST_KEY_REUSED" } });
	});

	it.each([
		["the earlier build of the key", "early"],
		["the row of a parallel call with the same key", "parallel"],
	] as const)("answers REQUEST_KEY_REUSED when %s has another requestedSlug", async (_label, replayPath) => {
		const { publish, service } = setup();
		const otherSlugBuild = buildRow({
			requestedSlug: "first-slug",
			status: "building",
		});
		if (replayPath === "early") {
			publish.findByRequestKey.mockResolvedValue(otherSlugBuild);
		} else {
			publish.insertQueued.mockResolvedValueOnce({
				kind: "request_exists",
				row: otherSlugBuild,
			});
		}

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, {
				requestKey: REQUEST_KEY,
				slug: "second-slug",
			}),
		).rejects.toMatchObject({ response: { code: "REQUEST_KEY_REUSED" } });
	});

	it("answers the queued build when the run id write fails", async () => {
		const { publish, service } = setup();
		publish.setTriggerRunId.mockRejectedValue(new Error("db down"));

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).resolves.toMatchObject({ status: "queued" });
	});

	it("fails the row start_failed when the task does not start", async () => {
		const { publish, service, starter } = setup();
		starter.start.mockRejectedValue(new Error("trigger down"));

		const build = await service.publishHead(SCOPE, PROJECT_ID, {
			requestKey: REQUEST_KEY,
		});

		expect(build).toMatchObject({
			errorCode: "start_failed",
			status: "failed",
		});
		expect(publish.transition).toHaveBeenCalledWith(BUILD_ID, {
			errorCode: "start_failed",
			errorMessage: "The publish task could not start",
			to: "failed",
		});
	});

	it("passes a 503 of the starter to the client after it fails the row", async () => {
		const { publish, service, starter } = setup();
		starter.start.mockRejectedValue(
			new ServiceUnavailableException({ code: "V2_ENV_MISSING" }),
		);

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toBeInstanceOf(ServiceUnavailableException);
		expect(publish.transition).toHaveBeenCalledOnce();
	});

	it("answers 404 for a mobile app, a V1 project, and a missing project", async () => {
		const { appCommits, service } = setup();
		for (const project of [
			{ engine: "v2_app", framework: "mobile-app" },
			{ engine: "v1_page", framework: null },
			null,
		]) {
			appCommits.findScopedProject.mockResolvedValueOnce(
				project === null
					? null
					: {
							...project,
							id: PROJECT_ID,
							name: "My app",
							organizationId: null,
							templateVersion: null,
							userId: "user-1",
						},
			);
			await expect(
				service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
			).rejects.toBeInstanceOf(NotFoundException);
		}
	});

	// WANDIT-181: the checked slug is the live slug, else the slug of the
	// name. A rename does not clear a phishing slug that is already live.
	it.each([
		{ label: "a phishing app name", liveSlug: null, name: "PayPal Login" },
		{
			label: "a live phishing slug after a rename",
			liveSlug: "paypal-login",
			name: "Booking App",
		},
	])("answers 422 SLUG_BLOCKED for $label and queues nothing", async ({
		liveSlug,
		name,
	}) => {
		const { publish, service, starter } = setup();
		publish.findProject.mockResolvedValue(projectRow({ name }));
		publish.findLiveDeployment.mockResolvedValue(
			liveSlug === null
				? null
				: deploymentRow({ slug: liveSlug, status: "active" }),
		);

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
		).rejects.toMatchObject({
			response: { code: "SLUG_BLOCKED" },
			status: 422,
		});
		expect(publish.insertQueued).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("stores requestedSlug when a valid slug is given and rejects reserved, blocked, or taken slugs", async () => {
		const { deployments, publish, service } = setup();

		await service.publishHead(SCOPE, PROJECT_ID, {
			requestKey: REQUEST_KEY,
			slug: "my-custom-app",
		});
		expect(publish.insertQueued).toHaveBeenCalledWith(
			expect.objectContaining({ requestedSlug: "my-custom-app" }),
		);

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, {
				requestKey: REQUEST_KEY,
				slug: "admin",
			}),
		).rejects.toBeInstanceOf(SlugReservedError);

		await expect(
			service.publishHead(SCOPE, PROJECT_ID, {
				requestKey: REQUEST_KEY,
				slug: "paypal-login",
			}),
		).rejects.toMatchObject({
			response: { code: "SLUG_BLOCKED" },
			status: 422,
		});

		deployments.isSlugTakenByOther.mockResolvedValueOnce(true);
		await expect(
			service.publishHead(SCOPE, PROJECT_ID, {
				requestKey: REQUEST_KEY,
				slug: "taken-app",
			}),
		).rejects.toBeInstanceOf(SlugTakenError);
	});
});

describe("PublishService on a suspended project", () => {
	// WANDIT-181: no route puts a suspended app live again until staff
	// unsuspend it.
	it.each([
		{
			call: ({ service }: ReturnType<typeof setup>) =>
				service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
			route: "publishHead",
		},
		{
			call: ({ service }: ReturnType<typeof setup>) =>
				service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP),
			route: "rollback",
		},
		{
			call: ({ publish, service }: ReturnType<typeof setup>) => {
				// A valid override target, so the call gets to the suspension check.
				const blocked = buildRow({
					gateFindings: [RLS_FINDING],
					status: "blocked",
				});
				publish.findById.mockResolvedValue(blocked);
				publish.findLatest.mockResolvedValue(blocked);
				return service.overrideGate(SCOPE, PROJECT_ID, OVERRIDE_BODY, IP);
			},
			route: "overrideGate",
		},
	])("answers 403 PROJECT_SUSPENDED on $route and queues nothing", async ({
		call,
	}) => {
		const fakes = setup();
		fakes.publish.findProject.mockResolvedValue(
			projectRow({
				suspendedAt: new Date("2026-10-02T09:00:00.000Z"),
				suspendedReasonCode: "abuse_phishing",
			}),
		);

		await expect(call(fakes)).rejects.toMatchObject({
			response: { code: "PROJECT_SUSPENDED" },
			status: 403,
		});
		expect(fakes.audit.record).not.toHaveBeenCalled();
		expect(fakes.publish.insertQueued).not.toHaveBeenCalled();
		expect(fakes.starter.start).not.toHaveBeenCalled();
	});
});

describe("PublishService for a non-paid owner", () => {
	// Starter-only owners cannot publish, roll back, or override a live app.
	it.each([
		{
			call: ({ service }: ReturnType<typeof setup>) =>
				service.publishHead(SCOPE, PROJECT_ID, { requestKey: REQUEST_KEY }),
			route: "publishHead",
		},
		{
			call: ({ service }: ReturnType<typeof setup>) =>
				service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP),
			route: "rollback",
		},
		{
			call: ({ publish, service }: ReturnType<typeof setup>) => {
				const blocked = buildRow({
					gateFindings: [RLS_FINDING],
					status: "blocked",
				});
				publish.findById.mockResolvedValue(blocked);
				publish.findLatest.mockResolvedValue(blocked);
				return service.overrideGate(SCOPE, PROJECT_ID, OVERRIDE_BODY, IP);
			},
			route: "overrideGate",
		},
	])("answers 403 PAID_OWNER_REQUIRED on $route and starts nothing", async ({
		call,
	}) => {
		const fakes = setup();
		fakes.paidOwners.isPaidOwner.mockResolvedValue(false);

		await expect(call(fakes)).rejects.toMatchObject({
			response: { code: "PAID_OWNER_REQUIRED" },
			status: 403,
		});
		expect(fakes.paidOwners.isPaidOwner).toHaveBeenCalledWith({
			type: "user",
			userId: "user-1",
		});
		expect(fakes.audit.record).not.toHaveBeenCalled();
		expect(fakes.publish.insertQueued).not.toHaveBeenCalled();
		expect(fakes.starter.start).not.toHaveBeenCalled();
	});
});

describe("PublishService.rollback", () => {
	it("queues the stored output of the target build with its commit", async () => {
		const { publish, service } = setup();

		await service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP);

		expect(publish.insertQueued).toHaveBeenCalledWith(
			expect.objectContaining({
				commitSha: "a".repeat(40),
				sourceBuildId: SOURCE_BUILD_ID,
			}),
		);
	});

	it("uploads the first stored output on a rollback of a rollback", async () => {
		const { publish, service } = setup();
		publish.findById
			.mockResolvedValueOnce(
				buildRow({ id: SOURCE_BUILD_ID, sourceBuildId: "first-build" }),
			)
			.mockResolvedValueOnce(buildRow({ id: "first-build", storedBytes: 64 }));

		await service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP);

		expect(publish.insertQueued).toHaveBeenCalledWith(
			expect.objectContaining({ sourceBuildId: "first-build" }),
		);
	});

	// The prune of the publish task deletes the output and sets stored_bytes to null.
	it("answers 409 when the prune deleted the stored output", async () => {
		const { publish, service } = setup();
		publish.findById.mockResolvedValue(
			buildRow({
				id: SOURCE_BUILD_ID,
				status: "published",
				storedBytes: null,
			}),
		);

		await expect(
			service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP),
		).rejects.toMatchObject({ response: { code: "PUBLISH_ROLLBACK_INVALID" } });
		expect(publish.insertQueued).not.toHaveBeenCalled();
	});

	it("answers 404 when the build of the row belongs to another project", async () => {
		const { publish, service } = setup();
		publish.findById.mockResolvedValue(
			buildRow({ id: SOURCE_BUILD_ID, projectId: "other-project" }),
		);

		await expect(
			service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(publish.insertQueued).not.toHaveBeenCalled();
	});

	it("answers 409 for the live row and 404 for a missing row", async () => {
		const { publish, service } = setup();
		publish.findDeployment.mockResolvedValueOnce(
			deploymentRow({ status: "active" }),
		);

		await expect(
			service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP),
		).rejects.toMatchObject({ response: { code: "PUBLISH_ROLLBACK_INVALID" } });

		publish.findDeployment.mockResolvedValueOnce(null);
		await expect(
			service.rollback(SCOPE, PROJECT_ID, ROLLBACK_BODY, IP),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(publish.insertQueued).not.toHaveBeenCalled();
	});
});

describe("PublishService.unpublish", () => {
	it("deletes the pointer, then the Worker, then ends the live row", async () => {
		const { order, publish, routing, service, workers } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ status: "active" }),
		);

		await service.unpublish(SCOPE, PROJECT_ID, IP);

		expect(order).toEqual(["pointer", "worker", "unpublish-row"]);
		expect(routing.deleteHostPointer).toHaveBeenCalledWith(
			`booking-app.${env.SITES_DOMAIN}`,
		);
		expect(workers.deleteScript).toHaveBeenCalledWith({
			projectId: PROJECT_ID,
			scriptName: `app-${PROJECT_ID}`,
		});
	});

	it("keeps the live row when the pointer delete fails", async () => {
		const { deployments, publish, routing, service } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ status: "active" }),
		);
		routing.deleteHostPointer.mockRejectedValue(new Error("kv down"));

		await expect(service.unpublish(SCOPE, PROJECT_ID, IP)).rejects.toThrow(
			"kv down",
		);
		expect(deployments.unpublishActive).not.toHaveBeenCalled();
	});

	it("ends the live row when the Worker delete fails", async () => {
		const { deployments, publish, service, workers } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ status: "active" }),
		);
		workers.deleteScript.mockRejectedValue(new Error("cloudflare down"));

		await service.unpublish(SCOPE, PROJECT_ID, IP);

		expect(deployments.unpublishActive).toHaveBeenCalledWith(PROJECT_ID);
	});

	it("ends the live row without KV and without the W4P client", async () => {
		const base = setup();
		base.publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ status: "active" }),
		);
		base.routing.isKvConfigured.mockReturnValue(false);
		const service = new PublishService(
			base.publish,
			base.deployments,
			base.appCommits,
			base.credits,
			base.routing,
			base.starter,
			base.audit,
			base.authUrlSync,
			null,
			base.paidOwners,
		);

		await service.unpublish(SCOPE, PROJECT_ID, IP);

		expect(base.routing.deleteHostPointer).not.toHaveBeenCalled();
		expect(base.deployments.unpublishActive).toHaveBeenCalledWith(PROJECT_ID);
	});

	it("answers 409 PUBLISH_ACTIVE while a publish runs", async () => {
		const { publish, routing, service } = setup();
		publish.findLive.mockResolvedValue(buildRow({ status: "uploading" }));

		await expect(
			service.unpublish(SCOPE, PROJECT_ID, IP),
		).rejects.toMatchObject({
			response: { code: "PUBLISH_ACTIVE" },
		});
		expect(routing.deleteHostPointer).not.toHaveBeenCalled();
	});

	// Security: the freed slug host must leave the login redirect list. The
	// app is already down, so a failed sync must not fail the unpublish.
	it("asks for one auth URL sync, and a failed sync does not fail the unpublish", async () => {
		const { authUrlSync, deployments, publish, service } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ status: "active" }),
		);
		authUrlSync.onProjectDomainsChanged.mockRejectedValue(
			new Error("trigger down"),
		);

		await service.unpublish(SCOPE, PROJECT_ID, IP);

		expect(deployments.unpublishActive).toHaveBeenCalledWith(PROJECT_ID);
		expect(authUrlSync.onProjectDomainsChanged).toHaveBeenCalledExactlyOnceWith(
			PROJECT_ID,
		);
	});
});

describe("PublishService.overrideGate", () => {
	it("answers 403 PUBLISH_OVERRIDE_FORBIDDEN to a member who did not create the project", async () => {
		const { audit, publish, service } = setup();
		const blocked = buildRow({
			gateFindings: [RLS_FINDING],
			status: "blocked",
		});
		publish.findById.mockResolvedValue(blocked);
		publish.findLatest.mockResolvedValue(blocked);

		await expect(
			service.overrideGate(OTHER_MEMBER, PROJECT_ID, OVERRIDE_BODY, IP),
		).rejects.toMatchObject({
			response: { code: "PUBLISH_OVERRIDE_FORBIDDEN" },
			status: 403,
		});
		expect(audit.record).not.toHaveBeenCalled();
		expect(publish.insertQueued).not.toHaveBeenCalled();
	});

	// WANDIT-190: only the newest blocked attempt can go live anyway, and
	// only when each block finding is overridable. Unreadable findings count
	// as none, so they never pass.
	it.each([
		{
			findings: [RLS_FINDING, SECRET_FINDING],
			isNewest: true,
			label: "a secret finding",
			status: "blocked",
		},
		{
			findings: [RLS_FINDING, PHISHING_FINDING],
			isNewest: true,
			label: "a phishing finding",
			status: "blocked",
		},
		{
			findings: [ERROR_ADVISOR_FINDING],
			isNewest: true,
			label: "an ERROR advisor finding",
			status: "blocked",
		},
		{
			findings: [{ kind: "old_shape" }],
			isNewest: true,
			label: "findings that do not parse",
			status: "blocked",
		},
		{
			findings: [RLS_FINDING],
			isNewest: false,
			label: "a blocked build that is not the newest",
			status: "blocked",
		},
		{
			findings: [RLS_FINDING],
			isNewest: true,
			label: "a failed build",
			status: "failed",
		},
	] as const)("answers 409 PUBLISH_OVERRIDE_INVALID for $label and queues nothing", async ({
		findings,
		isNewest,
		status,
	}) => {
		const { audit, publish, service, starter } = setup();
		const target = buildRow({ gateFindings: findings, status });
		publish.findById.mockResolvedValue(target);
		publish.findLatest.mockResolvedValue(
			isNewest
				? target
				: buildRow({ id: SOURCE_BUILD_ID, status: "published" }),
		);

		await expect(
			service.overrideGate(SCOPE, PROJECT_ID, OVERRIDE_BODY, IP),
		).rejects.toMatchObject({
			response: { code: "PUBLISH_OVERRIDE_INVALID" },
			status: 409,
		});
		expect(audit.record).not.toHaveBeenCalled();
		expect(publish.insertQueued).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});

	it("queues the blocked commit with gateOverride and writes the audit row before the start", async () => {
		const { audit, order, publish, service, starter } = setup();
		const blocked = buildRow({
			commitSha: "c".repeat(40),
			gateFindings: [RLS_FINDING],
			requestedSlug: "my-custom-app",
			status: "blocked",
		});
		publish.findById.mockResolvedValue(blocked);
		publish.findLatest.mockResolvedValue(blocked);
		audit.record.mockImplementation(async () => {
			order.push("audit");
		});
		starter.start.mockImplementation(async () => {
			order.push("start");
			return { runId: "run-1" };
		});

		await service.overrideGate(SCOPE, PROJECT_ID, OVERRIDE_BODY, IP);

		// The task builds the blocked commit and keeps the user's chosen slug.
		expect(publish.insertQueued).toHaveBeenCalledWith(
			expect.objectContaining({
				commitSha: "c".repeat(40),
				gateOverride: true,
				requestedSlug: "my-custom-app",
				sourceBuildId: null,
			}),
		);
		expect(audit.record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				action: "publish.gate_override",
				actorUserId: "user-1",
				ip: IP,
				targetId: BUILD_ID,
			}),
		);
		// The override stays on record even when the start fails after it.
		expect(order).toEqual(["audit", "start"]);
	});

	it("rejects overrideGate when the blocked build's requestedSlug was taken while blocked", async () => {
		const { audit, deployments, publish, service, starter } = setup();
		const blocked = buildRow({
			gateFindings: [RLS_FINDING],
			requestedSlug: "taken-now",
			status: "blocked",
		});
		publish.findById.mockResolvedValue(blocked);
		publish.findLatest.mockResolvedValue(blocked);
		deployments.isSlugTakenByOther.mockResolvedValue(true);

		await expect(
			service.overrideGate(SCOPE, PROJECT_ID, OVERRIDE_BODY, IP),
		).rejects.toBeInstanceOf(SlugTakenError);
		expect(audit.record).not.toHaveBeenCalled();
		expect(publish.insertQueued).not.toHaveBeenCalled();
		expect(starter.start).not.toHaveBeenCalled();
	});
});

describe("PublishService.status", () => {
	it("answers the live app, the latest build, and the history", async () => {
		const { publish, service } = setup();
		const live = deploymentRow({ status: "active" });
		publish.findLiveDeployment.mockResolvedValue(live);
		publish.findLatest.mockResolvedValue(buildRow({ status: "published" }));
		publish.listDeployments.mockResolvedValue([live]);

		const status = await service.status(SCOPE, PROJECT_ID);

		expect(status.live).toEqual({
			commitSha: "a".repeat(40),
			deploymentId: "deployment-1",
			publishedAt: "2026-09-30T11:00:00.000Z",
			slug: "booking-app",
			url: `https://booking-app.${env.SITES_DOMAIN}`,
		});
		expect(status.latestBuild?.status).toBe("published");
		expect(status.history).toHaveLength(1);
		expect(status.sitesDomain).toBe(env.SITES_DOMAIN);
		expect(status.suggestedSlug).toBe("booking-app");
		expect(publish.listDeployments).toHaveBeenCalledWith(PROJECT_ID, 20);
	});

	it("ends live rows older than 30 minutes and stale pending deployments first", async () => {
		const { deployments, publish, service } = setup();
		vi.useFakeTimers({ now: new Date("2026-10-01T12:00:00.000Z") });
		try {
			await service.status(SCOPE, PROJECT_ID);
		} finally {
			vi.useRealTimers();
		}

		expect(publish.failStaleLive).toHaveBeenCalledWith(
			PROJECT_ID,
			new Date("2026-10-01T11:30:00.000Z"),
		);
		expect(deployments.healStalePending).toHaveBeenCalledWith(PROJECT_ID);
	});

	// WANDIT-190: the popover shows "Publish anyway" only to the creator of an
	// app that is not suspended, and only when the newest attempt is blocked
	// and each of its block findings is overridable.
	it.each([
		{
			allowed: true,
			label: "the creator with an open table",
			latest: buildRow({ gateFindings: [RLS_FINDING], status: "blocked" }),
			project: projectRow(),
			scope: SCOPE,
		},
		{
			allowed: false,
			label: "a member who did not create the project",
			latest: buildRow({ gateFindings: [RLS_FINDING], status: "blocked" }),
			project: projectRow(),
			scope: OTHER_MEMBER,
		},
		// Design 2.2: the team owner holds the role `owner` on every team project.
		{
			allowed: true,
			label: "a team owner who did not create the project",
			latest: buildRow({ gateFindings: [RLS_FINDING], status: "blocked" }),
			project: projectRow({ organizationId: "org-1" }),
			scope: TEAM_OWNER,
		},
		{
			allowed: false,
			label: "the creator with a secret finding",
			latest: buildRow({
				gateFindings: [RLS_FINDING, SECRET_FINDING],
				status: "blocked",
			}),
			project: projectRow(),
			scope: SCOPE,
		},
		// A live override build keeps its block findings in `gate_findings`.
		{
			allowed: false,
			label: "the creator after the override went live",
			latest: buildRow({
				gateFindings: [RLS_FINDING],
				gateOverride: true,
				status: "published",
			}),
			project: projectRow(),
			scope: SCOPE,
		},
		{
			allowed: false,
			label: "the creator of a suspended app",
			latest: buildRow({ gateFindings: [RLS_FINDING], status: "blocked" }),
			project: projectRow({
				suspendedAt: new Date("2026-10-02T09:00:00.000Z"),
				suspendedReasonCode: "abuse_phishing",
			}),
			scope: SCOPE,
		},
	])("answers gateOverrideAllowed $allowed to $label", async ({
		allowed,
		latest,
		project,
		scope,
	}) => {
		const { publish, service } = setup();
		publish.findLatest.mockResolvedValue(latest);
		publish.findProject.mockResolvedValue(project);

		const status = await service.status(scope, PROJECT_ID);

		expect(status.gateOverrideAllowed).toBe(allowed);
	});
});

describe("PublishService.slugAvailability", () => {
	it.each([
		{
			expected: { available: false, reason: "reserved", slug: "admin" },
			label: "a reserved label",
			slug: "admin",
			taken: false,
		},
		{
			expected: { available: false, reason: "reserved", slug: "my-app-stg" },
			label: "a -stg slug outside staging",
			slug: "my-app-stg",
			taken: false,
		},
		{
			expected: { available: false, reason: "blocked", slug: "paypal-check" },
			label: "a phishing term",
			slug: "paypal-check",
			taken: false,
		},
		{
			expected: { available: false, reason: "taken", slug: "taken-app" },
			label: "a slug used by another project",
			slug: "taken-app",
			taken: true,
		},
		{
			expected: { available: true, reason: null, slug: "my-shop" },
			label: "a free valid slug",
			slug: "my-shop",
			taken: false,
		},
	])("answers $expected.reason for $label", async ({
		expected,
		slug,
		taken,
	}) => {
		const { deployments, service } = setup();
		deployments.isSlugTakenByOther.mockResolvedValue(taken);

		expect(await service.slugAvailability(SCOPE, PROJECT_ID, slug)).toEqual(
			expected,
		);
	});

	it("on staging rejects reserved base with -stg and checks suffixed slug for availability", async () => {
		Reflect.set(env, "SITES_SLUG_SUFFIX", "-stg");
		const { deployments, service } = setup();

		expect(
			await service.slugAvailability(SCOPE, PROJECT_ID, "admin-stg"),
		).toEqual({ available: false, reason: "reserved", slug: "admin-stg" });

		expect(
			await service.slugAvailability(SCOPE, PROJECT_ID, "my-shop"),
		).toEqual({ available: true, reason: null, slug: "my-shop" });
		expect(deployments.isSlugTakenByOther).toHaveBeenCalledWith(
			"my-shop-stg",
			PROJECT_ID,
		);
	});
});

describe("PublishService.updateSlug", () => {
	it("rejects when not live, when a build runs, when suspended, or when not a paid owner with non-negative balance", async () => {
		const notLive = setup();
		await expect(
			notLive.service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toMatchObject({
			response: { code: "PUBLISH_NOT_LIVE" },
			status: 409,
		});

		const busy = setup();
		busy.publish.findLive.mockResolvedValue(buildRow({ status: "building" }));
		await expect(
			busy.service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toMatchObject({
			response: { code: "PUBLISH_ACTIVE" },
			status: 409,
		});

		const suspended = setup();
		suspended.publish.findProject.mockResolvedValue(
			projectRow({
				suspendedAt: new Date("2026-10-02T09:00:00.000Z"),
				suspendedReasonCode: "abuse_phishing",
			}),
		);
		await expect(
			suspended.service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toMatchObject({
			response: { code: "PROJECT_SUSPENDED" },
			status: 403,
		});

		const unpaid = setup();
		unpaid.paidOwners.isPaidOwner.mockResolvedValue(false);
		await expect(
			unpaid.service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toMatchObject({
			response: { code: "PAID_OWNER_REQUIRED" },
			status: 403,
		});

		const negative = setup();
		negative.credits.getSettledBalance.mockResolvedValue(balance(-50));
		await expect(
			negative.service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toBeInstanceOf(InsufficientCreditsError);
	});

	it("rejects reserved, blocked, and taken slugs before updating Postgres", async () => {
		const { deployments, publish, service } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ slug: "old-slug", status: "active" }),
		);

		await expect(
			service.updateSlug(SCOPE, PROJECT_ID, { slug: "www" }, IP),
		).rejects.toBeInstanceOf(SlugReservedError);
		await expect(
			service.updateSlug(SCOPE, PROJECT_ID, { slug: "paypal-pay" }, IP),
		).rejects.toMatchObject({
			response: { code: "SLUG_BLOCKED" },
			status: 422,
		});
		deployments.isSlugTakenByOther.mockResolvedValueOnce(true);
		await expect(
			service.updateSlug(SCOPE, PROJECT_ID, { slug: "other-app" }, IP),
		).rejects.toBeInstanceOf(SlugTakenError);
		expect(publish.updateActiveDeploymentSlug).not.toHaveBeenCalled();
	});

	it("renames the live slug with CAS, swaps KV pointers, records audit, and syncs auth URLs", async () => {
		const { audit, authUrlSync, publish, routing, service } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ slug: "old-slug", status: "active" }),
		);

		await service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP);

		expect(publish.updateActiveDeploymentSlug).toHaveBeenCalledWith({
			expectedId: "deployment-1",
			expectedSlug: "old-slug",
			projectId: PROJECT_ID,
			slug: "new-slug",
		});
		expect(routing.putHostPointer).toHaveBeenCalledWith(
			`new-slug.${env.SITES_DOMAIN}`,
			{
				kind: "app",
				limits: DEFAULT_APP_WORKER_LIMITS,
				projectId: PROJECT_ID,
				slug: "new-slug",
				source: "slug",
			},
		);
		expect(routing.deleteHostPointer).toHaveBeenCalledWith(
			`old-slug.${env.SITES_DOMAIN}`,
		);
		expect(audit.record).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "publish.slug_changed",
				actorUserId: "user-1",
				ip: IP,
				metadata: { from: "old-slug", to: "new-slug" },
				targetId: "deployment-1",
				targetType: "deployment",
			}),
		);
		expect(authUrlSync.onProjectDomainsChanged).toHaveBeenCalledExactlyOnceWith(
			PROJECT_ID,
		);
	});

	it("rewrites the new host pointer as suspended when staff suspend during the rename", async () => {
		const { publish, routing, service } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ slug: "old-slug", status: "active" }),
		);
		publish.findProject
			.mockResolvedValueOnce(projectRow())
			.mockResolvedValueOnce(
				projectRow({
					suspendedAt: new Date("2026-10-02T09:00:00.000Z"),
					suspendedReasonCode: "abuse_phishing",
				}),
			);

		await service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP);

		expect(routing.putHostPointer).toHaveBeenLastCalledWith(
			`new-slug.${env.SITES_DOMAIN}`,
			{
				kind: "app",
				limits: DEFAULT_APP_WORKER_LIMITS,
				projectId: PROJECT_ID,
				reasonCode: "abuse_phishing",
				slug: "new-slug",
				source: "slug",
				status: "suspended",
			},
		);
	});

	it("reports CAS conflict as PUBLISH_ACTIVE or VERSION_CONFLICT when the guarded update matches no row", async () => {
		const raceBuild = setup();
		raceBuild.publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ slug: "old-slug", status: "active" }),
		);
		raceBuild.publish.updateActiveDeploymentSlug.mockResolvedValueOnce(null);
		raceBuild.publish.findLive
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(buildRow({ status: "queued" }));
		await expect(
			raceBuild.service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toMatchObject({
			response: { code: "PUBLISH_ACTIVE" },
			status: 409,
		});

		const raceRename = setup();
		raceRename.publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ slug: "old-slug", status: "active" }),
		);
		raceRename.publish.updateActiveDeploymentSlug.mockResolvedValueOnce(null);
		await expect(
			raceRename.service.updateSlug(
				SCOPE,
				PROJECT_ID,
				{ slug: "new-slug" },
				IP,
			),
		).rejects.toMatchObject({
			response: { code: "VERSION_CONFLICT" },
			status: 409,
		});
	});

	it("reverts the DB slug with CAS when writing the new KV pointer fails", async () => {
		const { audit, publish, routing, service } = setup();
		publish.findLiveDeployment.mockResolvedValue(
			deploymentRow({ slug: "old-slug", status: "active" }),
		);
		routing.putHostPointer.mockRejectedValue(new Error("kv down"));

		await expect(
			service.updateSlug(SCOPE, PROJECT_ID, { slug: "new-slug" }, IP),
		).rejects.toThrow("kv down");

		expect(publish.updateActiveDeploymentSlug).toHaveBeenNthCalledWith(1, {
			expectedId: "deployment-1",
			expectedSlug: "old-slug",
			projectId: PROJECT_ID,
			slug: "new-slug",
		});
		expect(publish.updateActiveDeploymentSlug).toHaveBeenNthCalledWith(2, {
			expectedId: "deployment-1",
			expectedSlug: "new-slug",
			projectId: PROJECT_ID,
			requireNoLiveBuild: false,
			slug: "old-slug",
		});
		expect(routing.deleteHostPointer).not.toHaveBeenCalled();
		expect(audit.record).not.toHaveBeenCalled();
	});
});
