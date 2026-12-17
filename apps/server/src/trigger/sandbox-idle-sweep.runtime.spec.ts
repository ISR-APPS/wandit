import { describe, expect, it, vi } from "vitest";

import type { UnpublishedIdleBackendRow } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import { FakeSandboxSessionsRepository } from "../modules/app-builder/infrastructure/persistence/fake-sandbox-sessions.repository";
import { FakeTurnLock } from "../modules/app-builder/infrastructure/redis/fake-turn-lock";
import { FakeSandboxProvider } from "../modules/app-builder/infrastructure/sandbox/fake-sandbox.provider";
import {
	runSandboxIdleSweep,
	SANDBOX_IDLE_STOP_CONCURRENCY,
	SANDBOX_IDLE_STOP_MINUTES,
	UNPUBLISHED_BACKEND_IDLE_PAUSE_MINUTES,
} from "./sandbox-idle-sweep.runtime";

function makeLogger() {
	const lines: {
		fields: Record<string, string>;
		level: string;
		message: string;
	}[] = [];
	return {
		lines,
		logger: {
			error(message: string, fields: Record<string, string>) {
				lines.push({ fields, level: "error", message });
			},
			info(message: string, fields: Record<string, string>) {
				lines.push({ fields, level: "info", message });
			},
			warn(message: string, fields: Record<string, string>) {
				lines.push({ fields, level: "warn", message });
			},
		},
	};
}

async function seedRunningRow(
	sessions: FakeSandboxSessionsRepository,
	projectId: string,
	lastActiveAt: Date | null,
): Promise<string> {
	const row = await sessions.insertCreating({
		organizationId: null,
		projectId,
		provider: "vercel",
		userId: "user-1",
	});
	await sessions.markRunning(row.id, {
		expiresAt: null,
		image: "registry.test/wandit/sandbox:1",
		previewHost: "preview.example.test",
		providerSandboxId: `vendor-${projectId}`,
	});
	const stored = sessions.rows.get(row.id);
	if (stored) {
		stored.lastActiveAt = lastActiveAt;
	}
	return row.id;
}

const NOW = new Date("2030-06-01T12:00:00Z");
const IDLE_AT = new Date(
	NOW.getTime() - (SANDBOX_IDLE_STOP_MINUTES + 5) * 60_000,
);

describe("runSandboxIdleSweep", () => {
	it("stops running rows idle past the threshold and marks them stopped", async () => {
		const sessions = new FakeSandboxSessionsRepository();
		const provider = new FakeSandboxProvider();
		const { lines, logger } = makeLogger();
		const idleRowId = await seedRunningRow(sessions, "proj-idle", IDLE_AT);
		const activeRowId = await seedRunningRow(
			sessions,
			"proj-active",
			new Date(NOW.getTime() - 60_000),
		);

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider,
			sessions,
			turnLock: new FakeTurnLock(),
		});

		expect(result).toEqual({
			backendsFailed: 0,
			backendsPaused: 0,
			backendsSkipped: 0,
			failed: 0,
			skipped: 0,
			stopped: 1,
			total: 1,
		});
		expect(provider.calls).toEqual([{ detail: "proj-idle", method: "stop" }]);
		expect(sessions.rows.get(idleRowId)?.status).toBe("stopped");
		expect(sessions.rows.get(idleRowId)?.lastSnapshotAt).toEqual(NOW);
		expect(sessions.rows.get(activeRowId)?.status).toBe("running");
		expect(lines).toEqual([
			{
				fields: {
					projectId: "proj-idle",
					sandboxId: "vendor-proj-idle",
				},
				level: "info",
				message: "sandbox.idle-sweep.stopped",
			},
		]);
	});

	it("marks the row error and continues when one stop fails", async () => {
		const sessions = new FakeSandboxSessionsRepository();
		// A spec-local override, not a mock: only the failing project throws.
		const provider = new (class extends FakeSandboxProvider {
			override async stop(projectId: string): Promise<void> {
				if (projectId === "proj-bad") {
					throw new Error("vendor unreachable");
				}
				return super.stop(projectId);
			}
		})();
		const { lines, logger } = makeLogger();
		const badRowId = await seedRunningRow(sessions, "proj-bad", IDLE_AT);
		const okRowId = await seedRunningRow(sessions, "proj-ok", IDLE_AT);

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider,
			sessions,
			turnLock: new FakeTurnLock(),
		});

		expect(result).toEqual({
			backendsFailed: 0,
			backendsPaused: 0,
			backendsSkipped: 0,
			failed: 1,
			skipped: 0,
			stopped: 1,
			total: 2,
		});
		expect(sessions.rows.get(badRowId)?.status).toBe("error");
		expect(sessions.rows.get(badRowId)?.error).toBe("vendor unreachable");
		expect(sessions.rows.get(okRowId)?.status).toBe("stopped");
		expect(lines.map((line) => line.level)).toEqual(["warn", "info"]);
	});

	it("never sees a running row without activity as idle", async () => {
		// `lt(lastActiveAt, cutoff)` excludes NULL, mirroring the SQL. Every
		// real running row got `lastActiveAt` from `markRunning`; this only
		// guards the fake against a different read of the rule.
		const sessions = new FakeSandboxSessionsRepository();
		const provider = new FakeSandboxProvider();
		const { logger } = makeLogger();
		await seedRunningRow(sessions, "proj-null-activity", null);

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider,
			sessions,
			turnLock: new FakeTurnLock(),
		});

		expect(result).toEqual({
			backendsFailed: 0,
			backendsPaused: 0,
			backendsSkipped: 0,
			failed: 0,
			skipped: 0,
			stopped: 0,
			total: 0,
		});
		expect(provider.calls).toEqual([]);
	});

	it("skips an idle row while its project holds a live turn lock", async () => {
		const sessions = new FakeSandboxSessionsRepository();
		const provider = new FakeSandboxProvider();
		const turnLock = new FakeTurnLock();
		const { lines, logger } = makeLogger();
		const idleRowId = await seedRunningRow(sessions, "proj-idle", IDLE_AT);
		await turnLock.acquire("proj-idle", "turn-1", 60_000);

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider,
			sessions,
			turnLock,
		});

		expect(result).toEqual({
			backendsFailed: 0,
			backendsPaused: 0,
			backendsSkipped: 0,
			failed: 0,
			skipped: 1,
			stopped: 0,
			total: 1,
		});
		expect(provider.calls).toEqual([]);
		expect(sessions.rows.get(idleRowId)?.status).toBe("running");
		expect(lines).toEqual([
			{
				fields: {
					projectId: "proj-idle",
					sandboxId: "vendor-proj-idle",
				},
				level: "info",
				message: "sandbox.idle-sweep.skipped-live-turn",
			},
		]);
	});

	it("runs provider.stop concurrently with bounded concurrency", async () => {
		const sessions = new FakeSandboxSessionsRepository();
		const rowCount = SANDBOX_IDLE_STOP_CONCURRENCY + 3;
		for (let i = 0; i < rowCount; i += 1) {
			await seedRunningRow(sessions, `proj-${i}`, IDLE_AT);
		}
		let inFlight = 0;
		let maxInFlight = 0;
		const provider = new (class extends FakeSandboxProvider {
			override async stop(projectId: string): Promise<void> {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise<void>((resolve) => setImmediate(resolve));
				try {
					await super.stop(projectId);
				} finally {
					inFlight -= 1;
				}
			}
		})();
		const { logger } = makeLogger();

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider,
			sessions,
			turnLock: new FakeTurnLock(),
		});

		expect(result).toEqual({
			backendsFailed: 0,
			backendsPaused: 0,
			backendsSkipped: 0,
			failed: 0,
			skipped: 0,
			stopped: rowCount,
			total: rowCount,
		});
		expect(maxInFlight).toBe(SANDBOX_IDLE_STOP_CONCURRENCY);
	});

	it("pauses unpublished idle backends after 1 hour, skips locked ones, and continues on failure", async () => {
		const sessions = new FakeSandboxSessionsRepository();
		const turnLock = new FakeTurnLock();
		await turnLock.acquire("proj-locked", "turn-1", 60_000);
		const candidates: UnpublishedIdleBackendRow[] = [
			{
				id: "b-ok",
				organizationId: null,
				projectId: "proj-ok",
				ref: "ref-ok-1234567890123",
				userId: "user-1",
			},
			{
				id: "b-locked",
				organizationId: null,
				projectId: "proj-locked",
				ref: "ref-lk-1234567890123",
				userId: "user-1",
			},
			{
				id: "b-bad",
				organizationId: null,
				projectId: "proj-bad",
				ref: "ref-bd-1234567890123",
				userId: "user-1",
			},
		];
		const listUnpublishedIdleCandidates = vi.fn(async () => candidates);
		const pauseProject = vi.fn(async (scope: { projectId: string }) => {
			if (scope.projectId === "proj-bad") {
				throw new Error("supabase timeout");
			}
		});
		const markPaused = vi.fn(async () => true);
		const auditInsert = vi.fn(async () => undefined);
		const { logger } = makeLogger();

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider: new FakeSandboxProvider(),
			sessions,
			turnLock,
			unpublishedBackends: {
				auditEvents: { insert: auditInsert },
				backends: { listUnpublishedIdleCandidates, markPaused },
				client: { pauseProject },
				environmentType: "PRODUCTION",
			},
		});

		expect(listUnpublishedIdleCandidates).toHaveBeenCalledWith(
			new Date(NOW.getTime() - UNPUBLISHED_BACKEND_IDLE_PAUSE_MINUTES * 60_000),
			50,
		);
		expect(result).toEqual({
			backendsFailed: 1,
			backendsPaused: 1,
			backendsSkipped: 1,
			failed: 0,
			skipped: 0,
			stopped: 0,
			total: 0,
		});
		expect(pauseProject).toHaveBeenCalledWith({
			projectId: "proj-ok",
			ref: "ref-ok-1234567890123",
		});
		expect(markPaused).toHaveBeenCalledWith("proj-ok", "idle");
		expect(auditInsert).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "backend.paused",
				metadata: {
					reason: "idle_unpublished",
					ref: "ref-ok-1234567890123",
				},
				projectId: "proj-ok",
			}),
		);
	});

	it("skips unpublished backend pausing outside PRODUCTION and STAGING", async () => {
		const listUnpublishedIdleCandidates = vi.fn(async () => []);
		const { logger } = makeLogger();

		const result = await runSandboxIdleSweep({
			logger,
			now: () => NOW,
			provider: new FakeSandboxProvider(),
			sessions: new FakeSandboxSessionsRepository(),
			turnLock: new FakeTurnLock(),
			unpublishedBackends: {
				auditEvents: { insert: vi.fn(async () => undefined) },
				backends: {
					listUnpublishedIdleCandidates,
					markPaused: vi.fn(async () => true),
				},
				client: { pauseProject: vi.fn(async () => undefined) },
				environmentType: "DEVELOPMENT",
			},
		});

		expect(listUnpublishedIdleCandidates).not.toHaveBeenCalled();
		expect(result.backendsPaused).toBe(0);
	});
});
