import type {
	SupabaseProjectStatus,
	SuspendedReasonCode,
} from "@wandit/contracts";
import { describe, expect, it } from "vitest";

import type { BackendWakeState } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import type { LiveAppRow } from "../modules/app-builder/infrastructure/persistence/app-hosting.repository";
import {
	assertRecoveryComplete,
	type CreditRecoveryDeps,
	runCreditRecovery,
} from "./credit-recovery.runtime";

const NOW = new Date("2026-12-17T10:00:00.000Z");
const DAY_AGO = new Date(NOW.getTime() - 86_400_000);
const PAYER = { type: "user" as const, userId: "user-1" };

/** A live app. `billingStop` is the stop of the meter: reason `billing` and the grace column set. */
function app(
	projectId: string,
	suspension: "billingStop" | "live" | SuspendedReasonCode,
): LiveAppRow {
	return {
		customHostnames: 0,
		firstPublishedAt: DAY_AGO,
		hostingUnpaidSince: suspension === "billingStop" ? DAY_AGO : null,
		organizationId: null,
		projectId,
		storedBuildBytes: 0,
		suspendedReasonCode:
			suspension === "billingStop"
				? "billing"
				: suspension === "live"
					? null
					: suspension,
		userId: "user-1",
	};
}

/** An in-memory payer. The rows change like the real ones, so the asserts read the end state. */
function setup(options: {
	apps: LiveAppRow[];
	backends?: Record<string, BackendWakeState>;
	/** The Supabase status reads of each project, in order. The last one repeats. Default: `ACTIVE_HEALTHY`. */
	statuses?: Record<string, SupabaseProjectStatus[]>;
	/** The settled balance of the payer, in centi-credits. Default: 500. */
	settledBalance?: number;
	/** True when Supabase refuses every restore call. */
	refuseRestore?: boolean;
}) {
	const apps = new Map(options.apps.map((row) => [row.projectId, row]));
	const backends = new Map(Object.entries(options.backends ?? {}));
	const reads = new Map(Object.entries(options.statuses ?? {}));
	/** Each effect as `<action>:<project id>`, in call order. */
	const effects: string[] = [];
	const captures: string[] = [];
	let nowMs = NOW.getTime();
	const setStatus = (
		projectId: string,
		from: BackendWakeState["status"],
		to: BackendWakeState["status"],
	) => {
		const row = backends.get(projectId);
		if (row?.status !== from) {
			return false;
		}
		backends.set(projectId, {
			...row,
			// `markRestored` clears the reason; the other writes keep it.
			pauseReason: to === "active" ? null : row.pauseReason,
			status: to,
		});
		effects.push(`${to}:${projectId}`);
		return true;
	};
	const deps: CreditRecoveryDeps = {
		backends: {
			findByProjectId: async (projectId) => {
				const row = backends.get(projectId);
				return row === undefined
					? null
					: {
							anonKey: null,
							dbHost: null,
							failureCode: null,
							id: `backend-${projectId}`,
							orgId: null,
							organizationId: null,
							projectId,
							ref: row.ref,
							region: "eu-west-3",
							requestKey: "request-1",
							status: row.status,
							triggerRunId: null,
							userId: "user-1",
						};
			},
			findWakeState: async (projectId) => backends.get(projectId) ?? null,
			markRestoreFailed: async (projectId) =>
				setStatus(projectId, "restoring", "error"),
			markRestored: async (projectId) =>
				setStatus(projectId, "restoring", "active"),
			markRestoring: async (projectId) =>
				setStatus(projectId, "paused", "restoring"),
		},
		billingDisabled: false,
		captureException: (_error, { projectId }) => {
			captures.push(projectId);
		},
		client: {
			getProject: async ({ projectId }) => {
				const queue = reads.get(projectId) ?? ["ACTIVE_HEALTHY"];
				const status = queue.length > 1 ? queue.shift() : queue[0];
				return {
					dbHost: "db.test.supabase.co",
					status: status ?? "ACTIVE_HEALTHY",
				};
			},
			restoreProject: async ({ projectId }) => {
				if (options.refuseRestore) {
					throw new Error("restore refused");
				}
				effects.push(`restore:${projectId}`);
			},
		},
		credits: {
			getSettledBalance: async () => {
				const settledBalance = options.settledBalance ?? 500;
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
		environmentType: "PRODUCTION",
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
		namespace: "production",
		now: () => new Date(nowMs),
		sleep: async (ms) => {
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
		},
	};
	return { apps, backends, captures, deps, effects };
}

const CREDIT_PAUSED: BackendWakeState = {
	pauseReason: "no_credits",
	ref: "ref-1",
	status: "paused",
};

describe("runCreditRecovery", () => {
	// The main rule: a site must not serve while its backend sleeps, or sign-in and data calls fail.
	it("wakes a credit-paused backend and lifts the billing stop only after Supabase reports it healthy", async () => {
		const world = setup({
			apps: [app("p1", "billingStop"), app("p2", "live")],
			backends: {
				p1: CREDIT_PAUSED,
				// The daily sweep paused it during the grace period: the app was never suspended.
				p2: { ...CREDIT_PAUSED, ref: "ref-2" },
			},
			statuses: { p1: ["COMING_UP", "COMING_UP", "ACTIVE_HEALTHY"] },
		});

		const result = await runCreditRecovery(world.deps, PAYER);

		expect(result).toEqual({
			failed: 0,
			lifted: 1,
			skipped: null,
			stuck: 0,
			woken: 2,
		});
		// Both wakes start before the first wait, so the backends come up side by side.
		expect(world.effects).toEqual([
			"restore:p1",
			"restoring:p1",
			"restore:p2",
			"restoring:p2",
			"active:p1",
			"lift:p1",
			"active:p2",
		]);
		expect(world.apps.get("p1")?.hostingUnpaidSince).toBeNull();
		expect(world.backends.get("p1")?.pauseReason).toBeNull();
	});

	it.each([
		{
			case: "a restore that Supabase reports failed",
			backend: CREDIT_PAUSED,
			captures: ["p1"],
			effects: ["restore:p1", "restoring:p1", "error:p1"],
		},
		{
			case: "a backend whose earlier restore failed",
			backend: { ...CREDIT_PAUSED, status: "error" as const },
			captures: ["p1"],
			effects: [],
		},
		{
			case: "a restore that Supabase refuses for 5 minutes",
			backend: CREDIT_PAUSED,
			captures: ["p1"],
			effects: [],
			refuseRestore: true,
		},
	])("keeps the app offline and alerts after $case", async ({
		backend,
		captures,
		effects,
		refuseRestore,
	}) => {
		const world = setup({
			apps: [app("p1", "billingStop")],
			backends: { p1: backend },
			refuseRestore,
			statuses: { p1: ["RESTORE_FAILED"] },
		});

		const result = await runCreditRecovery(world.deps, PAYER);

		expect(result.stuck).toBe(1);
		expect(result.lifted).toBe(0);
		expect(world.effects).toEqual(effects);
		expect(world.captures).toEqual(captures);
		expect(world.apps.get("p1")?.suspendedReasonCode).toBe("billing");
		// A retry cannot fix a dead backend, so the task does not throw for it.
		expect(() => assertRecoveryComplete(result)).not.toThrow();
	});

	it("fails the attempt and keeps the app offline when the backend is still coming up after 10 minutes", async () => {
		const world = setup({
			apps: [app("p1", "billingStop")],
			backends: { p1: CREDIT_PAUSED },
			statuses: { p1: ["COMING_UP"] },
		});

		const result = await runCreditRecovery(world.deps, PAYER);

		expect(result.failed).toBe(1);
		expect(world.effects).toEqual(["restore:p1", "restoring:p1"]);
		expect(() => assertRecoveryComplete(result)).toThrow();
	});

	it("leaves a staff take-down, a staff billing stop, and an idle backend as they are", async () => {
		const staffBilling = { ...app("p2", "billing"), hostingUnpaidSince: null };
		const world = setup({
			apps: [
				app("p1", "abuse_phishing"),
				staffBilling,
				app("p3", "billingStop"),
			],
			backends: {
				p1: CREDIT_PAUSED,
				p2: { ...CREDIT_PAUSED, ref: "ref-2" },
				p3: { pauseReason: "idle", ref: "ref-3", status: "paused" },
			},
		});

		const result = await runCreditRecovery(world.deps, PAYER);

		// The idle backend stays asleep: its app served without it before the billing stop.
		expect(world.effects).toEqual(["lift:p3"]);
		expect(result.woken).toBe(0);
		expect(world.apps.get("p1")?.suspendedReasonCode).toBe("abuse_phishing");
		expect(world.apps.get("p2")?.suspendedReasonCode).toBe("billing");
	});

	// A worker older than migration 0111 pauses with no reason. A lift without the wake serves a dead backend.
	it("wakes a backend with no pause reason only when the meter stopped its app", async () => {
		const unknownPause = { pauseReason: null, status: "paused" as const };
		const world = setup({
			apps: [app("p1", "billingStop"), app("p2", "live")],
			backends: {
				p1: { ...unknownPause, ref: "ref-1" },
				p2: { ...unknownPause, ref: "ref-2" },
			},
		});

		await runCreditRecovery(world.deps, PAYER);

		expect(world.effects).toEqual([
			"restore:p1",
			"restoring:p1",
			"active:p1",
			"lift:p1",
		]);
	});

	it("wakes nothing when the payer has no credits at the start of the run", async () => {
		const world = setup({
			apps: [app("p1", "billingStop")],
			backends: { p1: CREDIT_PAUSED },
			settledBalance: 0,
		});

		const result = await runCreditRecovery(world.deps, PAYER);

		expect(result.skipped).toBe("unfunded");
		expect(world.effects).toEqual([]);
	});
});
