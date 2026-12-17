import {
	ConflictException,
	HttpException,
	NotFoundException,
} from "@nestjs/common";
import { startDeviceSessionResponseSchema } from "@wandit/contracts";
import { describe, expect, it, vi } from "vitest";

import type { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import type { MeteringService } from "../../../metering/application/services/metering.service";
import type { AiUsageEvent } from "../../../metering/domain/metering";
import {
	type ProjectScope,
	projectScopeFrom,
} from "../../../projects/domain/project-scope";
import {
	DEVICE_MINUTES_PER_PAID_OWNER,
	DEVICE_SESSION_HOLD_CREDITS,
} from "../../domain/device-minutes";
import type { DeviceSessionLock } from "../../domain/ports/device-session-lock";
import type { V2EnvSource } from "../../infrastructure/env/v2-env";
import type { ScopedAppProject } from "../../infrastructure/persistence/app-commits.repository";
import type {
	DeviceSessionRow,
	DeviceSessionsRepository,
} from "../../infrastructure/persistence/device-sessions.repository";
import type { PreviewProxyClient } from "../../infrastructure/preview-proxy/preview-proxy.client";
import { DeviceSessionsService } from "./device-sessions.service";
import type { PreviewTokenService } from "./preview-token.service";

const PROJECT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SCOPE: ProjectScope = projectScopeFrom(undefined, "user-1");
const EXPO_URL = `exps://m-abcdefghijklmnopqrs27--p-${PROJECT_ID}.wanditpreview.app`;
const NOW = new Date("2026-09-25T00:00:00.000Z");

const MOBILE_PROJECT: ScopedAppProject = {
	engine: "v2_app",
	framework: "mobile-app",
	id: PROJECT_ID,
	name: "My app",
	organizationId: null,
	templateVersion: "mobile-app@1.0.0",
	userId: "user-1",
};

/** An in-memory lock with the SET NX and compare-and-delete rules. */
function fakeLock() {
	const holders = new Map<string, string>();
	const lock: DeviceSessionLock = {
		acquire: async (userId, deviceSessionId) => {
			if (holders.has(userId)) return false;
			holders.set(userId, deviceSessionId);
			return true;
		},
		release: async (userId, deviceSessionId) => {
			if (holders.get(userId) !== deviceSessionId) return false;
			holders.delete(userId);
			return true;
		},
	};
	return { holders, lock };
}

function setup(options?: {
	project?: ScopedAppProject | null;
	usedMinutes?: number;
	/** Minutes that the locked insert counts; another member started after the first read. */
	lockedUsedMinutes?: number;
	metroRunning?: boolean;
	/** False makes the payer a free owner with no device minutes. */
	isPaidOwner?: boolean;
}) {
	const rows = new Map<string, DeviceSessionRow>();
	const sessions = {
		insertOpenWithinAllowance: vi.fn<
			DeviceSessionsRepository["insertOpenWithinAllowance"]
		>(async (input, _payer, allowanceMinutes) => {
			const used = options?.lockedUsedMinutes ?? options?.usedMinutes ?? 0;
			if (used >= allowanceMinutes) {
				return null;
			}
			const row: DeviceSessionRow = {
				...input,
				appetizeSessionToken: null,
				billedAt: null,
				createdAt: NOW,
				endedAt: null,
				minutes: null,
				startedAt: NOW,
				updatedAt: NOW,
			};
			rows.set(row.id, row);
			return row;
		}),
		findStartedBy: vi.fn<DeviceSessionsRepository["findStartedBy"]>(
			async (id, userId, projectId) => {
				const row = rows.get(id);
				return row?.userId === userId && row.projectId === projectId
					? row
					: null;
			},
		),
		end: vi.fn<DeviceSessionsRepository["end"]>(async () => undefined),
		usedMinutesSince: vi.fn<DeviceSessionsRepository["usedMinutesSince"]>(
			async () => options?.usedMinutes ?? 0,
		),
	};
	const { holders, lock } = fakeLock();
	const previewTokens = {
		mint: vi.fn<PreviewTokenService["mint"]>(async () => ({
			expiresAt: "2026-09-25T00:15:00.000Z",
			previewUrl: `https://r-111111111111--p-${PROJECT_ID}.wanditpreview.app/?wt=tok`,
			tabUrl: `https://r-111111111111--p-${PROJECT_ID}.wanditpreview.app/?wt=tok`,
			token: "tok",
		})),
	};
	const previewProxy = {
		mintPhoneLink: vi.fn<PreviewProxyClient["mintPhoneLink"]>(async () => ({
			expiresAt: "2026-09-25T01:00:00.000Z",
			expoUrl: EXPO_URL,
		})),
		isMetroRunning: vi.fn<PreviewProxyClient["isMetroRunning"]>(
			async () => options?.metroRunning ?? true,
		),
	};
	const paidOwners = {
		isPaidOwner: vi.fn<PaidOwnerRepository["isPaidOwner"]>(
			async () => options?.isPaidOwner ?? true,
		),
	};
	// SAFETY: DeviceSessionsService.start reads only the id of the hold and checks the lease for null.
	const hold = { id: "hold_1", status: "reserved" } as AiUsageEvent;
	const metering = {
		acquireExecutionLease: vi.fn<MeteringService["acquireExecutionLease"]>(
			async () => hold,
		),
		refund: vi.fn<MeteringService["refund"]>(async () => hold),
		reserve: vi.fn<MeteringService["reserve"]>(async () => hold),
	};
	const env: V2EnvSource = {
		APPETIZE_ANDROID_PUBLIC_KEY: "pk-android",
		APPETIZE_IOS_PUBLIC_KEY: "pk-ios",
		V2_HARNESS: "claude-code",
	};
	const service = new DeviceSessionsService(
		{
			findScopedProject: async () =>
				options?.project === undefined ? MOBILE_PROJECT : options.project,
		},
		sessions,
		lock,
		previewTokens,
		previewProxy,
		paidOwners,
		metering,
		env,
	);
	return {
		holders,
		metering,
		previewProxy,
		previewTokens,
		rows,
		service,
		sessions,
	};
}

/** The `code` of the body of a Nest HTTP exception. */
function codeOf(error: unknown): unknown {
	if (!(error instanceof HttpException)) return undefined;
	const body = error.getResponse();
	return typeof body === "object" && "code" in body ? body.code : undefined;
}

describe("DeviceSessionsService.start", () => {
	it("mints a phone link, locks the user, inserts the row, and answers the Appetize config", async () => {
		const { holders, previewTokens, rows, service } = setup();

		const answer = startDeviceSessionResponseSchema.parse(
			await service.start(SCOPE, PROJECT_ID, "android"),
		);

		expect(answer).toMatchObject({
			device: "pixel8",
			launchUrl: EXPO_URL,
			osVersion: "14.0",
			publicKey: "pk-android",
			timeLimitSeconds: 900,
		});
		expect(previewTokens.mint).toHaveBeenCalledWith(SCOPE, PROJECT_ID, {
			client: "phone",
		});
		expect(rows.get(answer.deviceSessionId)).toMatchObject({
			platform: "android",
			projectId: PROJECT_ID,
			userId: "user-1",
		});
		expect(holders.get("user-1")).toBe(answer.deviceSessionId);
	});

	it.each([
		{
			name: "a spent month of a paid personal owner",
			isPaidOwner: true,
			usedMinutes: DEVICE_MINUTES_PER_PAID_OWNER.user,
		},
		{ name: "a free owner", isPaidOwner: false, usedMinutes: 0 },
	])("answers 402 DEVICE_MINUTES_EXHAUSTED for $name", async ({
		isPaidOwner,
		usedMinutes,
	}) => {
		const { holders, rows, service } = setup({ isPaidOwner, usedMinutes });

		const failure = await service
			.start(SCOPE, PROJECT_ID, "ios")
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(HttpException);
		expect(failure).toMatchObject({ status: 402 });
		expect(codeOf(failure)).toBe("DEVICE_MINUTES_EXHAUSTED");
		expect(holders.size).toBe(0);
		expect(rows.size).toBe(0);
	});

	it("holds the full session, then refunds the hold and frees the user lock when the payer-locked insert finds the month spent", async () => {
		const { holders, metering, rows, service } = setup({
			lockedUsedMinutes: DEVICE_MINUTES_PER_PAID_OWNER.user,
			usedMinutes: DEVICE_MINUTES_PER_PAID_OWNER.user - 1,
		});

		const failure = await service
			.start(SCOPE, PROJECT_ID, "ios")
			.catch((error: unknown) => error);

		expect(codeOf(failure)).toBe("DEVICE_MINUTES_EXHAUSTED");
		expect(metering.reserve).toHaveBeenCalledWith(
			"mobile_preview",
			expect.anything(),
			expect.objectContaining({ credits: DEVICE_SESSION_HOLD_CREDITS }),
		);
		expect(metering.refund).toHaveBeenCalledWith(
			"hold_1",
			"mobile_preview_start_failed",
		);
		expect(rows.size).toBe(0);
		expect(holders.size).toBe(0);
	});

	it("refuses a second open session of the same user with 409 DEVICE_SESSION_OPEN", async () => {
		const { service } = setup();
		await service.start(SCOPE, PROJECT_ID, "ios");

		const failure = await service
			.start(SCOPE, PROJECT_ID, "android")
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ConflictException);
		expect(codeOf(failure)).toBe("DEVICE_SESSION_OPEN");
	});

	it("answers 409 METRO_NOT_READY, inserts no row, and frees the lock", async () => {
		const { holders, rows, service } = setup({ metroRunning: false });

		const failure = await service
			.start(SCOPE, PROJECT_ID, "ios")
			.catch((error: unknown) => error);

		expect(codeOf(failure)).toBe("METRO_NOT_READY");
		expect(rows.size).toBe(0);
		expect(holders.size).toBe(0);
	});

	it("answers 404 for a web project, before any minute or lock work", async () => {
		const { holders, service, sessions } = setup({
			project: { ...MOBILE_PROJECT, framework: "web-app" },
		});

		await expect(
			service.start(SCOPE, PROJECT_ID, "ios"),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(sessions.usedMinutesSince).not.toHaveBeenCalled();
		expect(holders.size).toBe(0);
	});
});

describe("DeviceSessionsService.end", () => {
	it("stores the Appetize token, frees the lock, and lets the user start again", async () => {
		const { holders, service, sessions } = setup();
		const started = await service.start(SCOPE, PROJECT_ID, "ios");

		await expect(
			service.end(SCOPE, PROJECT_ID, started.deviceSessionId, "tok_1"),
		).resolves.toEqual({ ended: true });

		expect(sessions.end).toHaveBeenCalledWith(
			started.deviceSessionId,
			"tok_1",
			expect.any(Date),
		);
		expect(holders.size).toBe(0);
		await expect(service.start(SCOPE, PROJECT_ID, "ios")).resolves.toBeTruthy();
	});

	it("answers 404 for a session of another user", async () => {
		const { service } = setup();
		const started = await service.start(SCOPE, PROJECT_ID, "ios");

		await expect(
			service.end(
				projectScopeFrom(undefined, "user-2"),
				PROJECT_ID,
				started.deviceSessionId,
				undefined,
			),
		).rejects.toBeInstanceOf(NotFoundException);
	});

	it("answers 409 APPETIZE_SESSION_TAKEN when another row holds the token", async () => {
		const { service, sessions } = setup();
		const started = await service.start(SCOPE, PROJECT_ID, "ios");
		sessions.end.mockRejectedValueOnce(
			Object.assign(new Error("duplicate key"), { code: "23505" }),
		);

		const failure = await service
			.end(SCOPE, PROJECT_ID, started.deviceSessionId, "tok_taken")
			.catch((error: unknown) => error);

		expect(codeOf(failure)).toBe("APPETIZE_SESSION_TAKEN");
	});
});
