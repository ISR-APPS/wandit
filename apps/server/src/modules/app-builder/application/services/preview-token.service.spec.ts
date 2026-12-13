import {
	ConflictException,
	Logger,
	NotFoundException,
	ServiceUnavailableException,
} from "@nestjs/common";
import {
	framePreviewHostFor,
	PREVIEW_TOKEN_QUERY,
	PREVIEW_TOKEN_TTL_SECONDS,
	previewFrameIdFor,
	previewHostFor,
	previewTokenResponseSchema,
	verifyPreviewToken,
} from "@wandit/contracts";
import { describe, expect, it, vi } from "vitest";

import {
	type ProjectScope,
	projectScopeFrom,
} from "../../../projects/domain/project-scope";
import type { SandboxProvider } from "../../domain/ports/sandbox-provider";
import type { V2EnvSource } from "../../infrastructure/env/v2-env";
import type { ScopedAppProject } from "../../infrastructure/persistence/app-commits.repository";
import { FakeSandboxSessionsRepository } from "../../infrastructure/persistence/fake-sandbox-sessions.repository";
import type { SandboxSessionRow } from "../../infrastructure/persistence/sandbox-sessions.repository";
import { PreviewTokenService } from "./preview-token.service";

const SIGNING_KEY = "preview-test-key";
const DOMAIN = "wanditpreview.app";
const PROJECT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
// `rid` must be a uuid: the claims schema parses it as one.
const RUN_ID = "11111111-2222-4333-8444-555555555555";
// Stands in for the vendor host of the dev port; the vendor-isolation
// spec forbids a real vendor hostname outside `infrastructure/sandbox/`.
const PREVIEW_HOST = "x-5173.preview-host.test";

const SCOPE: ProjectScope = projectScopeFrom(undefined, "user-1");

const PROJECT: ScopedAppProject = {
	engine: "v2_app",
	framework: "web-app",
	id: PROJECT_ID,
	name: "My app",
	organizationId: null,
	templateVersion: "web-app@1.0.0",
	userId: "user-1",
};

// One `sandbox_sessions` row as `findLiveByProjectId` returns it.
function sessionRow(overrides?: Partial<SandboxSessionRow>): SandboxSessionRow {
	return {
		createdAt: new Date("2026-09-16T10:00:00.000Z"),
		error: null,
		expiresAt: null,
		id: RUN_ID,
		image: "vercel/sandbox/node:22",
		lastActiveAt: new Date("2026-09-16T10:00:00.000Z"),
		lastSnapshotAt: null,
		networkPolicyHash: null,
		organizationId: null,
		previewAuthToken: null,
		previewHost: PREVIEW_HOST,
		projectId: PROJECT_ID,
		provider: "vercel",
		providerSandboxId: "sbx-1",
		status: "running",
		updatedAt: new Date("2026-09-16T10:00:00.000Z"),
		userId: "user-1",
		...overrides,
	};
}

function fixture(options?: {
	env?: V2EnvSource;
	project?: ScopedAppProject | null;
	row?: SandboxSessionRow;
	/** When set, the vendor keep-alive rejects with it. */
	keepAliveFailure?: Error;
}) {
	const sessions = new FakeSandboxSessionsRepository();
	if (options?.row) {
		sessions.rows.set(options.row.id, options.row);
	}
	// Records each stamp call; the mint path must touch the row once.
	sessions.touchActivity = vi.fn(async () => undefined);

	const appCommits = {
		findScopedProject: async () =>
			options?.project === undefined ? PROJECT : options.project,
	};
	const env: V2EnvSource = options?.env ?? {
		PREVIEW_DOMAIN: DOMAIN,
		PREVIEW_TOKEN_SIGNING_KEY: SIGNING_KEY,
		V2_HARNESS: "claude-code",
	};
	const sandboxes = {
		keepAliveIfRunning: vi.fn<SandboxProvider["keepAliveIfRunning"]>(
			async () => {
				if (options?.keepAliveFailure) {
					throw options.keepAliveFailure;
				}
			},
		),
	};
	const service = new PreviewTokenService(appCommits, sessions, env, sandboxes);
	return { sandboxes, service, sessions };
}

describe("PreviewTokenService.mint", () => {
	it("mints a token the Worker verifies, on the frame host of its run and user, and a tab URL on the run host", async () => {
		const { sandboxes, service, sessions } = fixture({ row: sessionRow() });

		const body = await service.mint(SCOPE, PROJECT_ID);

		const parsed = previewTokenResponseSchema.parse(body);
		const verified = await verifyPreviewToken(
			parsed.token,
			SIGNING_KEY,
			Math.floor(Date.now() / 1000),
		);
		if (!verified.ok) {
			throw new Error(`preview token did not verify: ${verified.reason}`);
		}
		expect(verified.claims).toMatchObject({
			pid: PROJECT_ID,
			rid: RUN_ID,
			uid: "user-1",
			up: `https://${PREVIEW_HOST}`,
		});
		const frameId = await previewFrameIdFor(verified.claims, SIGNING_KEY);
		expect(parsed.previewUrl).toBe(
			`https://${framePreviewHostFor(PROJECT_ID, frameId, DOMAIN)}/?${PREVIEW_TOKEN_QUERY}=${parsed.token}`,
		);
		// The frame host label is a bearer secret, so a top-level tab must get the run host.
		expect(parsed.tabUrl).toBe(
			`https://${previewHostFor(PROJECT_ID, RUN_ID, DOMAIN)}/?${PREVIEW_TOKEN_QUERY}=${parsed.token}`,
		);
		// The token `exp` and the `expiresAt` field are the same instant.
		expect(verified.claims.exp * 1000).toBe(Date.parse(parsed.expiresAt));
		// `mint` floors `exp` to whole seconds, so the gap is below the
		// 900 s TTL. Five seconds of slack cover the test runtime.
		const ttlMs = Date.parse(parsed.expiresAt) - Date.now();
		expect(ttlMs).toBeGreaterThan(PREVIEW_TOKEN_TTL_SECONDS * 1000 - 5_000);
		expect(ttlMs).toBeLessThanOrEqual(PREVIEW_TOKEN_TTL_SECONDS * 1000);
		expect(sessions.touchActivity).toHaveBeenCalledTimes(1);
		expect(sessions.touchActivity).toHaveBeenCalledWith(PROJECT_ID);
		// WANDIT-164: without it the vendor stops an open preview after 30 min.
		expect(sandboxes.keepAliveIfRunning).toHaveBeenCalledWith(PROJECT_ID);
	});

	it("answers the token and logs when the vendor keep-alive fails", async () => {
		const { service } = fixture({
			keepAliveFailure: new Error("vendor down"),
			row: sessionRow(),
		});
		// Nest's Logger is a library class; the spy only records the warn line.
		const warnSpy = vi
			.spyOn(Logger.prototype, "warn")
			.mockImplementation(() => {});

		const body = await service.mint(SCOPE, PROJECT_ID);

		expect(previewTokenResponseSchema.parse(body).token).not.toBe("");
		expect(warnSpy).toHaveBeenCalledWith("preview.keep-alive.failed", {
			error: "vendor down",
			projectId: PROJECT_ID,
		});
		warnSpy.mockRestore();
	});

	it("puts the Expo Go username in a phone token on the run host and logs the mint with the ids", async () => {
		const { service } = fixture({ row: sessionRow() });
		// Nest's Logger is a library class; the spy only records the audit line.
		const logSpy = vi
			.spyOn(Logger.prototype, "log")
			.mockImplementation(() => {});

		const body = await service.mint(SCOPE, PROJECT_ID, {
			client: "phone",
			expoUsername: "zack",
		});

		const parsed = previewTokenResponseSchema.parse(body);
		const verified = await verifyPreviewToken(
			parsed.token,
			SIGNING_KEY,
			Math.floor(Date.now() / 1000),
		);
		expect(verified.ok && verified.claims.expoUsername).toBe("zack");
		// The phone-link mint route lives on the run host only.
		expect(new URL(parsed.previewUrl).hostname).toBe(
			previewHostFor(PROJECT_ID, RUN_ID, DOMAIN),
		);
		expect(logSpy).toHaveBeenCalledWith("preview.phone-token.minted", {
			projectId: PROJECT_ID,
			userId: "user-1",
		});
		logSpy.mockRestore();
	});

	it("lower-cases an upper-case project id in the claims and the host", async () => {
		const { service } = fixture({ row: sessionRow() });

		const body = await service.mint(SCOPE, PROJECT_ID.toUpperCase());

		const parsed = previewTokenResponseSchema.parse(body);
		const verified = await verifyPreviewToken(
			parsed.token,
			SIGNING_KEY,
			Math.floor(Date.now() / 1000),
		);
		if (!verified.ok) {
			throw new Error(`preview token did not verify: ${verified.reason}`);
		}
		expect(verified.claims.pid).toBe(PROJECT_ID);
		const frameId = await previewFrameIdFor(verified.claims, SIGNING_KEY);
		expect(new URL(parsed.previewUrl).hostname).toBe(
			framePreviewHostFor(PROJECT_ID, frameId, DOMAIN),
		);
	});

	it("answers 409 SANDBOX_NOT_RUNNING when the live row is stopped", async () => {
		const { service } = fixture({ row: sessionRow({ status: "stopped" }) });

		const failure = await service
			.mint(SCOPE, PROJECT_ID)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the type; getResponse carries
		// the { code, message } body passed to the exception.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "SANDBOX_NOT_RUNNING",
		});
	});

	it("answers 409 when the running row has no preview host", async () => {
		const { service } = fixture({ row: sessionRow({ previewHost: null }) });

		const failure = await service
			.mint(SCOPE, PROJECT_ID)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the type; getResponse carries
		// the { code, message } body passed to the exception.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "SANDBOX_NOT_RUNNING",
		});
	});

	it("answers 409 when the project has no live sandbox row", async () => {
		const { service } = fixture();

		const failure = await service
			.mint(SCOPE, PROJECT_ID)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		// SAFETY: toBeInstanceOf above proves the type; getResponse carries
		// the { code, message } body passed to the exception.
		expect((failure as ConflictException).getResponse()).toMatchObject({
			code: "SANDBOX_NOT_RUNNING",
		});
	});

	it("answers 404 for a v1_page project", async () => {
		const { service } = fixture({
			project: { ...PROJECT, engine: "v1_page" },
		});

		await expect(service.mint(SCOPE, PROJECT_ID)).rejects.toEqual(
			expect.any(NotFoundException),
		);
	});

	it("answers 404 for a project outside the caller's scope", async () => {
		const { service } = fixture({ project: null });

		await expect(service.mint(SCOPE, PROJECT_ID)).rejects.toEqual(
			expect.any(NotFoundException),
		);
	});

	it("answers 503 V2_ENV_MISSING without the signing key", async () => {
		const { service } = fixture({
			env: { V2_HARNESS: "claude-code" },
			row: sessionRow(),
		});

		const failure = await service
			.mint(SCOPE, PROJECT_ID)
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ServiceUnavailableException);
		// SAFETY: toBeInstanceOf above proves the type; getResponse carries
		// the { code, message } body passed to the exception.
		expect(
			(failure as ServiceUnavailableException).getResponse(),
		).toMatchObject({ code: "V2_ENV_MISSING" });
	});
});
