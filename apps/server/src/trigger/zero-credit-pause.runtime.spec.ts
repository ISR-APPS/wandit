import type { SupabaseProjectStatus } from "@wandit/contracts";
import { createDb } from "@wandit/db";
import { afterEach, describe, expect, it, vi } from "vitest";

// The real dispatcher loads the SDK. No case may reach the Trigger API.
const trigger = vi.hoisted(() => vi.fn(async () => ({ id: "run_1" })));
vi.mock("@trigger.dev/sdk", () => ({
	idempotencyKeys: { create: async (key: string) => key },
	logger: { error: () => undefined, info: () => undefined },
	tasks: { trigger },
}));

import type { BackendLifecycleRow } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import type { LiveAppRow } from "../modules/app-builder/infrastructure/persistence/app-hosting.repository";
import type { AuditEventInput } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { FakeTurnLock } from "../modules/app-builder/infrastructure/redis/fake-turn-lock";
import type { BackendRef } from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import { createTriggerMetering } from "./metering.runtime";
import {
	assertPauseComplete,
	createPauseMetering,
	runZeroCreditPause,
	type ZeroCreditPauseDeps,
} from "./zero-credit-pause.runtime";

const NOW = new Date("2026-12-16T10:00:00.000Z");
const HOUR_AGO = new Date(NOW.getTime() - 3_600_000);
const PAYER = { type: "user" as const, userId: "user-1" };

const NOTHING_DONE = {
	busy: 0,
	failed: 0,
	funded: false,
	paused: 0,
	skipped: null,
	suspended: 0,
	undone: 0,
};

function app(projectId: string, overrides: Partial<LiveAppRow> = {}) {
	return {
		customHostnames: 0,
		firstPublishedAt: HOUR_AGO,
		hostingUnpaidSince: null,
		organizationId: null,
		projectId,
		storedBuildBytes: 0,
		suspendedReasonCode: null,
		userId: "user-1",
		...overrides,
	} satisfies LiveAppRow;
}

function backend(
	projectId: string,
	overrides: Partial<BackendLifecycleRow> = {},
) {
	return {
		computeBilledThrough: HOUR_AGO,
		createdAt: HOUR_AGO,
		deletingAt: null,
		id: `backend-${projectId}`,
		lastActiveAt: NOW,
		mauBilled: 0,
		mauMonth: null,
		organizationId: null,
		pausedAt: null,
		projectDeletedAt: null,
		projectId,
		published: true,
		ref: `ref-${projectId}`,
		status: "active",
		updatedAt: NOW,
		userId: "user-1",
		...overrides,
	} satisfies BackendLifecycleRow;
}

/** An in-memory payer. The stores change like the real rows, so a second run sees the first one. */
function setup(
	options: {
		apps?: LiveAppRow[];
		backends?: BackendLifecycleRow[];
		billingDisabled?: boolean;
		environmentType?: string;
		/** True when `SUPABASE_PLATFORM_TOKEN` is unset. */
		noSupabaseClient?: boolean;
		/** Project ids whose `markPaused` write throws after Supabase took the pause. */
		failingRowWrites?: string[];
		/** The number of restore calls that Supabase refuses. Default: 0. */
		restoreRefusals?: number;
		/** The answer of each Supabase status read. Default: `ACTIVE_HEALTHY`. */
		supabaseStatus?: SupabaseProjectStatus;
		/** Runs during each stop, after its effect. It plays a second writer. */
		duringStop?: (world: {
			apps: Map<string, LiveAppRow>;
			backends: Map<string, BackendLifecycleRow>;
		}) => void;
		/** Project ids whose suspend or Supabase pause throws. */
		failing?: string[];
		/** `CLOUDFLARE_W4P_NAMESPACE`. Null: unset. Default: `production`. */
		namespace?: string | null;
		/** The number of balance checks that answer 0 before a top-up lands. Default: no top-up. */
		toppedUpAfterChecks?: number;
	} = {},
) {
	const apps = new Map<string, LiveAppRow>(
		options.apps?.map((row) => [row.projectId, row]),
	);
	const backends = new Map<string, BackendLifecycleRow>(
		options.backends?.map((row) => [row.projectId, row]),
	);
	const captures: { error: unknown; projectId: string }[] = [];
	const sleeps: number[] = [];
	let nowMs = NOW.getTime();
	let refusalsLeft = options.restoreRefusals ?? 0;
	const failing = new Set(options.failing);
	/** Each effect as `<action>:<project id>`, in call order. */
	const effects: string[] = [];
	const audits: AuditEventInput[] = [];
	const turnLock = new FakeTurnLock();
	let checks = 0;
	const recordPostpaidUsage = vi.fn<MeteringService["recordPostpaidUsage"]>(
		// SAFETY: the meter reads only `replayed` from the answer.
		async () => ({ event: {} as AiUsageEvent, replayed: false }),
	);
	const deps: ZeroCreditPauseDeps = {
		auditEvents: {
			insert: async (input) => {
				audits.push(input);
			},
		},
		backends: {
			advanceHostingCursor: async (projectId, _from, to) => {
				const row = backends.get(projectId);
				if (row !== undefined) {
					backends.set(projectId, { ...row, computeBilledThrough: to });
				}
				return row !== undefined;
			},
			findByProjectId: async (projectId) => {
				const row = backends.get(projectId);
				return row === undefined
					? null
					: {
							anonKey: null,
							dbHost: null,
							failureCode: null,
							id: row.id,
							orgId: null,
							organizationId: row.organizationId,
							projectId,
							ref: row.ref,
							region: "eu-west-3",
							requestKey: "request-1",
							status: row.status,
							triggerRunId: null,
							userId: row.userId,
						};
			},
			listLifecycleCandidates: async () => [...backends.values()],
			markPaused: async (projectId) => {
				if (options.failingRowWrites?.includes(projectId)) {
					throw new Error("database down");
				}
				const row = backends.get(projectId);
				if (row?.status !== "active") {
					return false;
				}
				backends.set(projectId, { ...row, pausedAt: NOW, status: "paused" });
				options.duringStop?.({ apps, backends });
				return true;
			},
			markRestoring: async (projectId) => {
				const row = backends.get(projectId);
				if (row?.status !== "paused") {
					return false;
				}
				backends.set(projectId, {
					...row,
					computeBilledThrough: null,
					pausedAt: null,
					status: "restoring",
				});
				return true;
			},
		},
		billingDisabled: options.billingDisabled ?? false,
		captureException: (error, { projectId }) => {
			captures.push({ error, projectId });
		},
		client: options.noSupabaseClient
			? null
			: {
					getProject: async () => ({
						dbHost: "db.test.supabase.co",
						status: options.supabaseStatus ?? "ACTIVE_HEALTHY",
					}),
					listFunctions: async () => [],
					pauseProject: async ({ projectId }: BackendRef) => {
						if (failing.has(projectId)) {
							throw new Error("supabase down");
						}
						effects.push(`pause:${projectId}`);
					},
					queryLogs: async () => [],
					restoreProject: async ({ projectId }: BackendRef) => {
						if (refusalsLeft > 0) {
							refusalsLeft -= 1;
							throw new Error("restore refused");
						}
						effects.push(`restore:${projectId}`);
					},
					runQuery: async () => [],
				},
		credits: {
			getSettledBalance: async () => {
				checks += 1;
				const settledBalance =
					checks > (options.toppedUpAfterChecks ?? Number.POSITIVE_INFINITY)
						? 1
						: 0;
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
			},
		},
		environmentType: options.environmentType ?? "PRODUCTION",
		hosting: {
			listLiveApps: async () => [...apps.values()],
			setUnpaidSince: async (projectId, value) => {
				const row = apps.get(projectId);
				if (row !== undefined) {
					apps.set(projectId, { ...row, hostingUnpaidSince: value });
				}
			},
		},
		logger: {
			error: () => undefined,
			info: () => undefined,
			warn: () => undefined,
		},
		metering: { recordPostpaidUsage },
		namespace:
			options.namespace === undefined
				? "production"
				: (options.namespace ?? undefined),
		now: () => new Date(nowMs),
		sleep: async (ms) => {
			sleeps.push(ms);
			nowMs += ms;
		},
		suspension: {
			// Like the compare-and-set of the real service: a staff reason stays.
			liftBillingSuspension: async (projectId) => {
				const row = apps.get(projectId);
				if (row?.suspendedReasonCode !== "billing") {
					return false;
				}
				apps.set(projectId, { ...row, suspendedReasonCode: null });
				effects.push(`lift:${projectId}`);
				return true;
			},
			suspendForBilling: async (projectId) => {
				if (failing.has(projectId)) {
					throw new Error("kv down");
				}
				const row = apps.get(projectId);
				// The recovery run lifts only an app with the column set before the stop.
				if (row === undefined || row.hostingUnpaidSince === null) {
					return false;
				}
				apps.set(projectId, { ...row, suspendedReasonCode: "billing" });
				effects.push(`suspend:${projectId}`);
				options.duringStop?.({ apps, backends });
				return true;
			},
		},
		turnLock,
	};
	return {
		apps,
		audits,
		backends,
		captures,
		deps,
		effects,
		failing,
		recordPostpaidUsage,
		sleeps,
		turnLock,
	};
}

describe("runZeroCreditPause", () => {
	it("suspends the apps, then pauses the backends and bills them up to the pause", async () => {
		const world = setup({ apps: [app("p1")], backends: [backend("p1")] });

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			paused: 1,
			suspended: 1,
		});

		expect(world.effects).toEqual(["suspend:p1", "pause:p1"]);
		expect(world.apps.get("p1")?.hostingUnpaidSince).toEqual(NOW);
		expect(world.backends.get("p1")).toMatchObject({
			computeBilledThrough: null,
			status: "paused",
		});
		expect(
			world.recordPostpaidUsage.mock.calls.map(([, , usage]) => usage.snapshot),
		).toEqual([
			expect.objectContaining({ minutes: 60, windowEnd: NOW.toISOString() }),
		]);
		expect(world.audits).toEqual([
			expect.objectContaining({
				action: "backend.paused",
				metadata: { reason: "no_credits", ref: "ref-p1" },
				projectId: "p1",
			}),
		]);
	});

	// Each stop has one check before it and one after it. A top-up before a stop prevents it.
	// A top-up during a stop takes back that stop, so a paying customer loses nothing more.
	it.each([
		{ effects: [], toppedUpAfterChecks: 0, undone: 0 },
		{ effects: ["suspend:p1", "lift:p1"], toppedUpAfterChecks: 1, undone: 1 },
		{ effects: ["suspend:p1"], toppedUpAfterChecks: 2, undone: 0 },
		{
			effects: ["suspend:p1", "suspend:p2"],
			toppedUpAfterChecks: 4,
			undone: 0,
		},
		{
			effects: ["suspend:p1", "suspend:p2", "pause:p1", "restore:p1"],
			toppedUpAfterChecks: 5,
			undone: 1,
		},
		{
			effects: ["suspend:p1", "suspend:p2", "pause:p1"],
			toppedUpAfterChecks: 6,
			undone: 0,
		},
	])("stops after $effects when a top-up lands after $toppedUpAfterChecks checks", async ({
		effects,
		toppedUpAfterChecks,
		undone,
	}) => {
		const world = setup({
			apps: [app("p1"), app("p2")],
			backends: [backend("p1"), backend("p2")],
			toppedUpAfterChecks,
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toMatchObject({
			failed: 0,
			funded: true,
			undone,
		});

		expect(world.effects).toEqual(effects);
	});

	it("leaves no mark on an app and on a backend that a top-up brings back", async () => {
		const appWorld = setup({ apps: [app("p1")], toppedUpAfterChecks: 1 });
		await runZeroCreditPause(appWorld.deps, PAYER);
		expect(appWorld.apps.get("p1")).toEqual(app("p1"));

		const backendWorld = setup({
			backends: [
				backend("p1"),
				// The owner let this one sleep. The top-up must not wake it.
				backend("p2", { pausedAt: HOUR_AGO, status: "paused" }),
			],
			toppedUpAfterChecks: 1,
		});
		await runZeroCreditPause(backendWorld.deps, PAYER);
		expect(backendWorld.effects).toEqual(["pause:p1", "restore:p1"]);
		expect(backendWorld.backends.get("p1")).toMatchObject({
			pausedAt: null,
			status: "restoring",
		});
		// The hour before the pause is billed once, also when the pause is undone.
		expect(backendWorld.recordPostpaidUsage).toHaveBeenCalledTimes(1);
	});

	// Security: a top-up must not lift a take-down that staff wrote during the stop.
	it("keeps a staff take-down that lands during the stop of a payer that tops up", async () => {
		const world = setup({
			apps: [app("p1")],
			duringStop: ({ apps }) =>
				apps.set("p1", app("p1", { suspendedReasonCode: "abuse_phishing" })),
			toppedUpAfterChecks: 1,
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			funded: true,
		});

		expect(world.effects).toEqual(["suspend:p1"]);
		expect(world.apps.get("p1")).toMatchObject({
			hostingUnpaidSince: null,
			suspendedReasonCode: "abuse_phishing",
		});
	});

	it("does not restore a backend that a project delete took during the pause", async () => {
		const world = setup({
			backends: [backend("p1")],
			duringStop: ({ backends }) =>
				backends.set("p1", backend("p1", { status: "deleting" })),
			toppedUpAfterChecks: 1,
		});

		await runZeroCreditPause(world.deps, PAYER);

		expect(world.effects).toEqual(["pause:p1"]);
		expect(world.captures).toEqual([]);
	});

	it.each([
		{
			name: "sends the restore again while the pause still runs",
			restoreRefusals: 2,
			supabaseStatus: "PAUSING",
			effects: ["pause:p1", "restore:p1"],
			sleeps: 2,
		},
		{
			name: "accepts a restore that Supabase applied with a failed answer",
			restoreRefusals: 1,
			supabaseStatus: "COMING_UP",
			effects: ["pause:p1"],
			sleeps: 0,
		},
	] as const)("$name", async ({
		effects,
		restoreRefusals,
		sleeps,
		supabaseStatus,
	}) => {
		const world = setup({
			backends: [backend("p1")],
			restoreRefusals,
			supabaseStatus,
			toppedUpAfterChecks: 1,
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			funded: true,
			undone: 1,
		});

		expect(world.effects).toEqual(effects);
		expect(world.sleeps).toHaveLength(sleeps);
		expect(world.backends.get("p1")?.status).toBe("restoring");
	});

	// The retry sees a funded payer and does nothing, so this run must raise the alert itself.
	it("reports a backend that it cannot restore, and fails the run", async () => {
		const world = setup({
			backends: [backend("p1")],
			restoreRefusals: Number.POSITIVE_INFINITY,
			supabaseStatus: "INACTIVE",
			toppedUpAfterChecks: 1,
		});

		const result = await runZeroCreditPause(world.deps, PAYER);

		expect(result).toMatchObject({ failed: 1, funded: true, undone: 0 });
		expect(() => assertPauseComplete(result)).toThrow("1 failed");
		expect(world.captures).toEqual([
			{ error: new Error("restore refused"), projectId: "p1" },
		]);
		// The row stays `paused`, so the owner can start the backend in the Cloud tab.
		expect(world.backends.get("p1")?.status).toBe("paused");
	});

	// Supabase stopped the project, but the row still says `active`. The funded retry stops and restores nothing.
	it("restores the project when the row write of the pause fails and a top-up landed", async () => {
		const world = setup({
			backends: [backend("p1")],
			failingRowWrites: ["p1"],
			toppedUpAfterChecks: 1,
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toMatchObject({
			failed: 1,
			funded: true,
			undone: 1,
		});

		expect(world.effects).toEqual(["pause:p1", "restore:p1"]);
		expect(world.backends.get("p1")?.status).toBe("active");
	});

	it("leaves stopped apps, staff reasons, and backends in another state as they are", async () => {
		const world = setup({
			apps: [
				app("p1", {
					hostingUnpaidSince: HOUR_AGO,
					suspendedReasonCode: "billing",
				}),
				app("p2", { suspendedReasonCode: "abuse_phishing" }),
			],
			backends: [
				backend("p1", { pausedAt: HOUR_AGO, status: "paused" }),
				backend("p2", { status: "restoring" }),
				backend("p3", { projectDeletedAt: HOUR_AGO }),
			],
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual(
			NOTHING_DONE,
		);

		expect(world.effects).toEqual([]);
		// A column on a staff row would let the recovery run lift a staff take-down.
		expect(world.apps.get("p2")?.hostingUnpaidSince).toBeNull();
	});

	it("continues after a failed project, and the retry stops only the rest", async () => {
		const world = setup({
			apps: [app("p1"), app("p2")],
			backends: [backend("p1"), backend("p2")],
			failing: ["p1"],
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			failed: 2,
			paused: 1,
			suspended: 1,
		});
		expect(world.effects).toEqual(["suspend:p2", "pause:p2"]);

		world.failing.clear();
		world.effects.length = 0;
		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			paused: 1,
			suspended: 1,
		});
		expect(world.effects).toEqual(["suspend:p1", "pause:p1"]);
	});

	it("keeps the database of a live turn and pauses it after the turn", async () => {
		const world = setup({ backends: [backend("p1"), backend("p2")] });
		await world.turnLock.acquire("p1", "turn-1", 60_000);

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			busy: 1,
			paused: 1,
		});
		expect(world.effects).toEqual(["pause:p2"]);

		await world.turnLock.release("p1", "turn-1");
		await runZeroCreditPause(world.deps, PAYER);
		expect(world.effects).toEqual(["pause:p2", "pause:p1"]);
	});

	it.each([
		{ options: { billingDisabled: true }, skipped: "billing_off" },
		{ options: { environmentType: "DEVELOPMENT" }, skipped: "environment" },
		{ options: { environmentType: "PREVIEW" }, skipped: "environment" },
	])("does nothing with $options", async ({ options, skipped }) => {
		const world = setup({
			apps: [app("p1")],
			backends: [backend("p1")],
			...options,
		});

		await expect(runZeroCreditPause(world.deps, PAYER)).resolves.toEqual({
			...NOTHING_DONE,
			skipped,
		});
		expect(world.effects).toEqual([]);
	});

	// Security: the Cloudflare account is shared, so a staging run must never write a production host.
	it.each([
		{ environmentType: "STAGING", namespace: "production" },
		{ environmentType: "PRODUCTION", namespace: null },
	])("fails the run and still pauses the backends in $environmentType with the namespace $namespace", async (options) => {
		const world = setup({
			apps: [app("p1")],
			backends: [backend("p1")],
			...options,
		});

		const result = await runZeroCreditPause(world.deps, PAYER);

		expect(result).toEqual({ ...NOTHING_DONE, failed: 1, paused: 1 });
		expect(() => assertPauseComplete(result)).toThrow("1 failed");
		expect(world.effects).toEqual(["pause:p1"]);
		// A column without a stop would start the grace clock of the hourly run.
		expect(world.apps.get("p1")?.hostingUnpaidSince).toBeNull();
	});

	it("fails the run and still suspends the apps without the Supabase env values", async () => {
		const world = setup({
			apps: [app("p1")],
			backends: [backend("p1")],
			noSupabaseClient: true,
		});

		const result = await runZeroCreditPause(world.deps, PAYER);

		expect(result).toEqual({ ...NOTHING_DONE, failed: 1, suspended: 1 });
		expect(() => assertPauseComplete(result)).toThrow("1 failed");
		expect(world.effects).toEqual(["suspend:p1"]);
	});
});

describe("assertPauseComplete", () => {
	// A busy backend still runs, so the run must fail and start its next attempt.
	it("fails a run with a busy backend and accepts a run that a top-up ended", () => {
		expect(() => assertPauseComplete({ ...NOTHING_DONE, busy: 1 })).toThrow(
			"1 busy",
		);
		expect(() =>
			assertPauseComplete({ ...NOTHING_DONE, funded: true, undone: 1 }),
		).not.toThrow();
	});
});

describe("createPauseMetering", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	// The pause run writes the last hosting debit at a balance of 0. With the
	// dispatcher of the other tasks, that debit queues the same task again.
	it.each([
		{ create: createTriggerMetering, name: "other tasks", runs: 1 },
		{ create: createPauseMetering, name: "the pause run", runs: 0 },
	])("starts $runs runs after a hosting debit of $name", async ({
		create,
		runs,
	}) => {
		trigger.mockClear();
		vi.stubEnv("TRIGGER_SECRET_KEY", "tr_dev_test");
		vi.stubEnv("GENERATION_BILLING_MODE", "enforced");
		// The debit commits, and the balance read after it finds no ledger row: 0 credits.
		// The pool opens no connection, because both methods that a debit calls are fakes.
		const db = Object.assign(createDb({ max: 1 }), {
			execute: async () => ({ rows: [] }),
			transaction: async () => ({
				event: {
					id: "event-1",
					organizationId: null,
					payerUserId: "user-1",
					userId: "user-1",
				},
				replayed: false,
			}),
		});

		await create(db).recordPostpaidUsage(
			"backend_hosting",
			{ actorUserId: "user-1", organizationId: null },
			{
				attemptRef: "ref-p1",
				credits: 1,
				evidence: {
					chargedUsdMicros: 1,
					costStatus: "contract_rate",
					customerBillable: true,
					idempotencyKey: "backend-hosting:ref-p1:window-1",
					transport: "supabase",
					unitKind: "minutes",
					units: 60,
				},
				idempotencyKey: "backend-hosting:ref-p1:window-1",
				model: "nano",
				projectId: "p1",
				snapshot: {},
				vendorRefs: { supabaseProjectRef: "ref-p1" },
			},
		);

		expect(trigger).toHaveBeenCalledTimes(runs);
	});
});
