import type { SupabaseProjectStatus } from "@wandit/contracts";
import { describe, expect, it, vi } from "vitest";

import { BACKEND_DEFAULTS } from "../modules/app-builder/domain/backend-lifecycle";
import type { BackendLifecycleRow } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import type { AuditEventInput } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import {
	type BackendRef,
	SupabaseManagementError,
} from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import type { SettledCreditBalance } from "../modules/credits/application/services/credits.service";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import {
	type BackendPauseSweepDeps,
	runBackendPauseSweep,
} from "./backend-pause-sweep.runtime";

const NOW = new Date("2026-09-25T03:00:00.000Z");
const DAY_MS = 86_400_000;
const WINDOWS = { deleteGraceDays: 7, idleDays: 7, publishedIdleDays: 30 };

function daysAgo(days: number): Date {
	return new Date(NOW.getTime() - days * DAY_MS);
}

// A balance answer with every bucket in the plan bucket.
function settled(settledBalance: number): SettledCreditBalance {
	return {
		balance: settledBalance,
		plan: settledBalance,
		promo: 0,
		settledBalance,
		settledPlan: settledBalance,
		settledPromo: 0,
		settledTopup: 0,
		starterPassRequired: false,
		topup: 0,
	};
}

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

function row(
	index: number,
	overrides: Partial<BackendLifecycleRow> = {},
): BackendLifecycleRow {
	return {
		// No cursor: the hosting meter bills nothing unless a case sets one.
		computeBilledThrough: null,
		createdAt: daysAgo(60),
		deletingAt: null,
		id: `backend-${index}`,
		lastActiveAt: daysAgo(8),
		mauBilled: 0,
		mauMonth: null,
		organizationId: null,
		pausedAt: null,
		projectDeletedAt: null,
		projectId: `project-${index}`,
		published: false,
		ref: `ref-${index}`,
		status: "active",
		updatedAt: NOW,
		userId: "user-1",
		...overrides,
	};
}

// A scripted Management API client: records each call. `fail` names the
// refs whose call of that kind throws; `notFound` names the refs whose status
// read answers 404; `statuses` holds the status reads.
function fakeClient(options: {
	fail: { delete: string[]; get: string[]; pause: string[] };
	notFound: string[];
	statuses: Map<string, SupabaseProjectStatus>;
}) {
	const calls: {
		method: "delete" | "get" | "pause" | "restore";
		ref: string;
	}[] = [];
	const call = async (
		method: "delete" | "get" | "pause" | "restore",
		scope: BackendRef,
	) => {
		calls.push({ method, ref: scope.ref });
		if (method !== "restore" && options.fail[method].includes(scope.ref)) {
			throw new Error("supabase down");
		}
	};
	return {
		calls,
		client: {
			deleteProject: (scope: BackendRef) => call("delete", scope),
			getProject: async (scope: BackendRef) => {
				await call("get", scope);
				if (options.notFound.includes(scope.ref)) {
					throw new SupabaseManagementError("not found", 404, null, null);
				}
				return {
					dbHost: "db.test.supabase.co",
					status: options.statuses.get(scope.ref) ?? "ACTIVE_HEALTHY",
				};
			},
			pauseProject: (scope: BackendRef) => call("pause", scope),
			restoreProject: (scope: BackendRef) => call("restore", scope),
			// The usage reads of the hosting meter: no functions, no storage, no users.
			listFunctions: async () => [],
			queryLogs: async () => [],
			runQuery: async (_scope, input) => [
				input.rowSchema.parse({ active_users: 0, storage_bytes: 0 }),
			],
		} satisfies NonNullable<BackendPauseSweepDeps["client"]>,
	};
}

function setup(
	rows: BackendLifecycleRow[],
	options: {
		/** True makes every balance read throw, like a database outage. */
		balanceFails?: boolean;
		billingDisabled?: boolean;
		environmentType?: string;
		failDelete?: string[];
		failGet?: string[];
		failPause?: string[];
		/** Projects whose row a retry moved to `creating` after the list read. */
		movedProjects?: string[];
		/** Projects whose row a retry moves during the pause call: the mark answers false. */
		movedDuringPause?: string[];
		notFound?: string[];
		/** Settled balance of every payer, in centi-credits. Default: 10_000 (100 credits). */
		settledBalance?: number;
		statuses?: [string, SupabaseProjectStatus][];
	} = {},
) {
	const { calls, client } = fakeClient({
		fail: {
			delete: options.failDelete ?? [],
			get: options.failGet ?? [],
			pause: options.failPause ?? [],
		},
		notFound: options.notFound ?? [],
		statuses: new Map(options.statuses),
	});
	const { lines, logger } = makeLogger();
	const audits: AuditEventInput[] = [];
	/** Row writes, as `<method>:<projectId>`, in call order. */
	const writes: string[] = [];
	const secretsDeleted: string[] = [];
	const list = { reads: 0 };
	const write = async (method: string, projectId: string) => {
		writes.push(`${method}:${projectId}`);
		return true;
	};
	const recordPostpaidUsage = vi.fn<MeteringService["recordPostpaidUsage"]>(
		// SAFETY: the meter reads only `replayed` from the answer.
		async () => ({ event: {} as AiUsageEvent, replayed: false }),
	);
	const deps: BackendPauseSweepDeps = {
		auditEvents: {
			insert: async (input) => {
				audits.push(input);
			},
		},
		backends: {
			advanceHostingCursor: (projectId) =>
				write("advanceHostingCursor", projectId),
			// The current row; a moved project reads `creating`, like a retry.
			findByProjectId: async (projectId) => {
				const found = rows.find(
					(candidate) => candidate.projectId === projectId,
				);
				return found === undefined
					? null
					: {
							anonKey: null,
							dbHost: null,
							failureCode: null,
							id: found.id,
							orgId: null,
							organizationId: found.organizationId,
							projectId,
							ref: found.ref,
							region: "eu-west-3",
							requestKey: "request-1",
							status: options.movedProjects?.includes(projectId)
								? "creating"
								: found.status,
							triggerRunId: null,
							userId: "user-1",
						};
			},
			listLifecycleCandidates: async () => {
				list.reads += 1;
				return rows;
			},
			markDeleted: (projectId) => write("markDeleted", projectId),
			markDeleting: (projectId) => write("markDeleting", projectId),
			markDeletingProjectStopped: (projectId) =>
				write("markDeletingProjectStopped", projectId),
			markCreatingTimedOut: (projectId) =>
				write("markCreatingTimedOut", projectId),
			markErrorProjectStopped: async (projectId) => {
				if (options.movedDuringPause?.includes(projectId)) {
					return false;
				}
				return write("markErrorProjectStopped", projectId);
			},
			markPaused: (projectId, reason) =>
				write(`markPaused(${reason})`, projectId),
			markRestoreFailed: (projectId) => write("markRestoreFailed", projectId),
			markRestoreTimedOut: (projectId) =>
				write("markRestoreTimedOut", projectId),
			markRestored: (projectId) => write("markRestored", projectId),
		},
		billingDisabled: options.billingDisabled ?? false,
		client,
		credits: {
			getSettledBalance: async () => {
				if (options.balanceFails) {
					throw new Error("db down");
				}
				return settled(options.settledBalance ?? 10_000);
			},
		},
		environmentType: options.environmentType ?? "PRODUCTION",
		instanceSize: null,
		logger,
		metering: { recordPostpaidUsage },
		now: () => NOW,
		projectSecrets: {
			deleteAllForProject: async (projectId) => {
				secretsDeleted.push(projectId);
				return 1;
			},
		},
		windows: WINDOWS,
	};
	return {
		audits,
		calls,
		deps,
		lines,
		list,
		recordPostpaidUsage,
		secretsDeleted,
		writes,
	};
}

function messages(lines: { message: string }[]): string[] {
	return lines.map((line) => line.message);
}

describe("runBackendPauseSweep", () => {
	it("pauses an idle unpublished backend and writes the audit row", async () => {
		const world = setup([row(1)]);

		const result = await runBackendPauseSweep(world.deps);

		expect(result).toEqual({
			balanceCheckFailed: 0,
			deleteFailed: 0,
			deleted: 0,
			deletingCheckFailed: 0,
			deletingMarked: 0,
			deletingPaused: 0,
			creatingTimedOut: 0,
			errorCheckFailed: 0,
			errorMarked: 0,
			errorPaused: 0,
			expired: 0,
			hostingBilled: 0,
			hostingClosed: 0,
			hostingFailed: 0,
			hostingLeft: 0,
			idle: 1,
			orphanFailed: 0,
			orphaned: 0,
			outOfCredits: 0,
			pauseFailed: 0,
			paused: 1,
			restoreCheckFailed: 0,
			restoreFailed: 0,
			restoreTimedOut: 0,
			restored: 0,
			scanned: 1,
			skipped: null,
		});
		expect(world.calls).toEqual([{ method: "pause", ref: "ref-1" }]);
		expect(world.writes).toEqual(["markPaused(idle):project-1"]);
		expect(world.audits).toEqual([
			{
				action: "backend.paused",
				actorUserId: null,
				metadata: { reason: "idle", ref: "ref-1" },
				organizationId: null,
				projectId: "project-1",
				targetId: "backend-1",
				targetType: "app_backend",
			},
		]);
	});

	it.each([
		{ billingDisabled: false, debits: 1 },
		{ billingDisabled: true, debits: 0 },
	])("bills the hosting of an active backend only when billing is on (off: $billingDisabled)", async ({
		billingDisabled,
		debits,
	}) => {
		const world = setup(
			[row(1, { computeBilledThrough: daysAgo(1), lastActiveAt: NOW })],
			{ billingDisabled },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.hostingBilled).toBe(debits);
		expect(world.recordPostpaidUsage).toHaveBeenCalledTimes(debits);
	});

	it.each([
		{ paused: true, settledBalance: 0 },
		{ paused: false, settledBalance: 1 },
	])("pauses a recent backend whose payer has $settledBalance cc only at 0, and closes its hosting at the pause", async ({
		paused,
		settledBalance,
	}) => {
		const hourAgo = new Date(NOW.getTime() - 3_600_000);
		const world = setup(
			[row(1, { computeBilledThrough: hourAgo, lastActiveAt: hourAgo })],
			{ settledBalance },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.outOfCredits).toBe(paused ? 1 : 0);
		expect(world.calls).toEqual(
			paused ? [{ method: "pause", ref: "ref-1" }] : [],
		);
		expect(world.writes).toEqual(
			paused
				? ["markPaused(no_credits):project-1", "advanceHostingCursor:project-1"]
				: [],
		);
		// One closing event bills the hour between the cursor and the pause.
		expect(
			world.recordPostpaidUsage.mock.calls.map(([, , usage]) => usage.snapshot),
		).toEqual(
			paused
				? [
						expect.objectContaining({
							minutes: 60,
							windowEnd: NOW.toISOString(),
						}),
					]
				: [],
		);
		expect(world.audits.map((audit) => audit.metadata)).toEqual(
			paused ? [{ reason: "no_credits", ref: "ref-1" }] : [],
		);
	});

	it("pauses nothing and counts the failure when the balance read throws", async () => {
		const world = setup([row(1, { lastActiveAt: NOW })], {
			balanceFails: true,
		});

		const result = await runBackendPauseSweep(world.deps);

		expect(result.balanceCheckFailed).toBe(1);
		expect(result.paused).toBe(0);
		expect(world.calls).toEqual([]);
		expect(messages(world.lines)).toContain(
			"backend.pause-sweep.balance-check-failed",
		);
	});

	it("keeps a recently active backend", async () => {
		const world = setup([row(1, { lastActiveAt: daysAgo(2) })]);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.paused).toBe(0);
		expect(world.calls).toEqual([]);
	});

	it("gives a published backend the longer window", async () => {
		const world = setup([
			row(1, { lastActiveAt: daysAgo(10), published: true }),
			row(2, { lastActiveAt: daysAgo(31), published: true }),
		]);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.paused).toBe(1);
		expect(world.writes).toEqual(["markPaused(idle):project-2"]);
	});

	it("pauses at most the batch cap and logs what is left", async () => {
		const cap = BACKEND_DEFAULTS.sweepBatchCap;
		const world = setup(
			Array.from({ length: cap + 3 }, (_unused, index) => row(index)),
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.idle).toBe(cap + 3);
		expect(result.paused).toBe(cap);
		expect(world.calls).toHaveLength(cap);
		expect(
			world.lines.filter(
				(line) => line.message === "backend.pause-sweep.capped",
			),
		).toEqual([
			{
				fields: { action: "pause", left: "3" },
				level: "warn",
				message: "backend.pause-sweep.capped",
			},
		]);
	});

	it("logs a failed pause and pauses the other backends", async () => {
		const world = setup([row(1), row(2)], { failPause: ["ref-1"] });

		const result = await runBackendPauseSweep(world.deps);

		expect(result.pauseFailed).toBe(1);
		expect(result.paused).toBe(1);
		expect(world.writes).toEqual(["markPaused(idle):project-2"]);
		expect(world.lines).toContainEqual({
			fields: { error: "supabase down", projectId: "project-1", ref: "ref-1" },
			level: "warn",
			message: "backend.pause-sweep.pause-failed",
		});
	});

	it("marks the row paused when the pause call fails but Supabase paused the project", async () => {
		const world = setup([row(1)], {
			failPause: ["ref-1"],
			statuses: [["ref-1", "INACTIVE"]],
		});

		const result = await runBackendPauseSweep(world.deps);

		expect(result.paused).toBe(1);
		expect(result.pauseFailed).toBe(0);
		expect(world.calls).toEqual([
			{ method: "pause", ref: "ref-1" },
			{ method: "get", ref: "ref-1" },
		]);
		expect(world.writes).toEqual(["markPaused(idle):project-1"]);
	});

	it("counts a failed pause when the status read after it fails too", async () => {
		const world = setup([row(1)], { failGet: ["ref-1"], failPause: ["ref-1"] });

		const result = await runBackendPauseSweep(world.deps);

		expect(result.pauseFailed).toBe(1);
		expect(world.writes).toEqual([]);
		expect(messages(world.lines)).toEqual(
			expect.arrayContaining([
				"backend.pause-sweep.pause-check-failed",
				"backend.pause-sweep.pause-failed",
			]),
		);
	});

	it("counts a failed pause when Supabase still runs the project", async () => {
		const world = setup([row(1)], {
			failPause: ["ref-1"],
			statuses: [["ref-1", "ACTIVE_HEALTHY"]],
		});

		const result = await runBackendPauseSweep(world.deps);

		expect(result.pauseFailed).toBe(1);
		expect(world.writes).toEqual([]);
	});

	it("counts no pause when the row left active during the call", async () => {
		const world = setup([row(1)]);
		world.deps.backends = {
			...world.deps.backends,
			markPaused: async () => false,
		};

		const result = await runBackendPauseSweep(world.deps);

		expect(result.paused).toBe(0);
		expect(world.audits).toEqual([]);
		expect(messages(world.lines)).toContain("backend.pause-sweep.row-moved");
	});

	it("deletes a deleting backend after the grace window and clears its ref", async () => {
		const world = setup([
			row(1, {
				deletingAt: daysAgo(8),
				projectDeletedAt: daysAgo(8),
				status: "deleting",
			}),
			// Inside the grace window; an earlier run found its project stopped.
			row(2, {
				deletingAt: daysAgo(2),
				pausedAt: daysAgo(1),
				projectDeletedAt: daysAgo(2),
				status: "deleting",
			}),
		]);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.expired).toBe(1);
		expect(result.deleted).toBe(1);
		expect(result.orphaned).toBe(0);
		expect(world.calls).toEqual([{ method: "delete", ref: "ref-1" }]);
		expect(world.writes).toEqual(["markDeleted:project-1"]);
		expect(world.secretsDeleted).toEqual(["project-1"]);
		expect(world.audits.map((audit) => audit.action)).toEqual([
			"backend.deleted",
		]);
		expect(world.audits[0]?.metadata).toEqual({ reason: null, ref: "ref-1" });
	});

	it.each([
		{ audits: 1, calls: ["get", "pause"], status: "ACTIVE_HEALTHY" },
		{ audits: 0, calls: ["get"], status: "INACTIVE" },
	] as const)("stops a deleted app's project that reads $status inside the grace window, and skips a marked row", async ({
		audits,
		calls,
		status,
	}) => {
		const world = setup(
			[
				row(1, {
					deletingAt: daysAgo(2),
					projectDeletedAt: daysAgo(2),
					status: "deleting",
				}),
				row(2, {
					deletingAt: daysAgo(2),
					pausedAt: daysAgo(1),
					projectDeletedAt: daysAgo(2),
					status: "deleting",
				}),
			],
			{ statuses: [["ref-1", status]] },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(world.calls).toEqual(
			calls.map((method) => ({ method, ref: "ref-1" })),
		);
		expect(world.writes).toEqual(["markDeletingProjectStopped:project-1"]);
		expect(result.deletingPaused + result.deletingMarked).toBe(1);
		expect(world.audits.map((audit) => audit.metadata)).toEqual(
			audits === 1 ? [{ reason: "deleted", ref: "ref-1" }] : [],
		);
	});

	it("counts and audits a delete when the row moved during the call", async () => {
		const world = setup([
			row(1, { deletingAt: daysAgo(8), status: "deleting" }),
		]);
		world.deps.backends = {
			...world.deps.backends,
			markDeleted: async () => false,
		};

		const result = await runBackendPauseSweep(world.deps);

		expect(result.deleted).toBe(1);
		expect(messages(world.lines)).toContain("backend.pause-sweep.row-moved");
		expect(world.audits.map((audit) => audit.action)).toEqual([
			"backend.deleted",
		]);
	});

	it("deletes nothing at Supabase when the secrets delete fails, so the next run tries both", async () => {
		const world = setup([
			row(1, { deletingAt: daysAgo(8), status: "deleting" }),
		]);
		world.deps.projectSecrets = {
			deleteAllForProject: async () => {
				throw new Error("db down");
			},
		};

		const result = await runBackendPauseSweep(world.deps);

		expect(result.deleteFailed).toBe(1);
		expect(world.calls).toEqual([]);
		expect(world.writes).toEqual([]);
	});

	it("logs a failed delete and keeps the ref for the next run", async () => {
		const world = setup(
			[row(1, { deletingAt: daysAgo(8), status: "deleting" })],
			{ failDelete: ["ref-1"] },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.deleteFailed).toBe(1);
		expect(world.writes).toEqual([]);
		expect(messages(world.lines)).toContain(
			"backend.pause-sweep.delete-failed",
		);
	});

	it("moves the backend of a project deleted days ago to deleting and pauses it", async () => {
		const world = setup([
			row(1, { lastActiveAt: daysAgo(30), projectDeletedAt: daysAgo(3) }),
			row(2, { projectDeletedAt: daysAgo(3), status: "paused" }),
		]);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.orphaned).toBe(2);
		expect(world.writes).toEqual([
			"markDeleting:project-1",
			"markDeleting:project-2",
		]);
		// Only the running project gets a pause; neither row takes the idle path.
		expect(world.calls).toEqual([{ method: "pause", ref: "ref-1" }]);
		expect(result.paused).toBe(0);
	});

	it("skips an orphaned backend that another writer moved first", async () => {
		const world = setup([row(1, { projectDeletedAt: daysAgo(3) })]);
		world.deps.backends = {
			...world.deps.backends,
			markDeleting: async () => false,
		};

		const result = await runBackendPauseSweep(world.deps);

		expect(result.orphaned).toBe(0);
		expect(world.calls).toEqual([]);
	});

	it("counts a failed orphan move and continues", async () => {
		const world = setup(
			[
				row(1, { projectDeletedAt: daysAgo(3) }),
				row(2, { projectDeletedAt: daysAgo(3) }),
			],
			{ failPause: ["ref-1"] },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.orphanFailed).toBe(1);
		expect(result.orphaned).toBe(1);
		expect(messages(world.lines)).toContain(
			"backend.pause-sweep.orphan-failed",
		);
	});

	it("ends a stale restore: healthy moves to active, a failed or deleted restore to error", async () => {
		const world = setup(
			[
				row(1, { status: "restoring" }),
				row(2, { status: "restoring" }),
				row(3, { status: "restoring" }),
				row(4, { status: "restoring" }),
			],
			{
				// ref-4 was deleted at Supabase: a 404 counts as REMOVED.
				notFound: ["ref-4"],
				statuses: [
					["ref-1", "ACTIVE_HEALTHY"],
					["ref-2", "RESTORE_FAILED"],
					["ref-3", "COMING_UP"],
				],
			},
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.restored).toBe(1);
		expect(result.restoreFailed).toBe(2);
		expect(world.writes).toEqual([
			"markRestored:project-1",
			"markRestoreFailed:project-2",
			"markRestoreFailed:project-4",
		]);
		expect(world.calls.every((call) => call.method === "get")).toBe(true);
	});

	it("moves a wake stuck for more than 10 minutes to error and keeps a younger one", async () => {
		const minutesAgo = (minutes: number) =>
			new Date(NOW.getTime() - minutes * 60_000);
		const world = setup(
			[
				row(1, { status: "restoring", updatedAt: minutesAgo(9) }),
				row(2, { status: "restoring", updatedAt: minutesAgo(11) }),
			],
			{
				statuses: [
					["ref-1", "COMING_UP"],
					["ref-2", "COMING_UP"],
				],
			},
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.restoreTimedOut).toBe(1);
		expect(world.writes).toEqual(["markRestoreTimedOut:project-2"]);
	});

	it("pauses the running project of an error row and marks the stopped ones", async () => {
		const world = setup(
			[
				row(1, { status: "error" }),
				row(2, { status: "error" }),
				row(3, { status: "error" }),
				row(4, { status: "error" }),
			],
			{
				// ref-4 was deleted by a retry: a 404 counts as gone.
				notFound: ["ref-4"],
				statuses: [
					["ref-1", "ACTIVE_HEALTHY"],
					["ref-2", "INACTIVE"],
					["ref-3", "COMING_UP"],
				],
			},
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.errorPaused).toBe(1);
		expect(result.errorMarked).toBe(2);
		expect(world.calls.filter((call) => call.method === "pause")).toEqual([
			{ method: "pause", ref: "ref-1" },
		]);
		// A project still coming up gets its check at the next run.
		expect(world.writes).toEqual([
			"markErrorProjectStopped:project-1",
			"markErrorProjectStopped:project-2",
			"markErrorProjectStopped:project-4",
		]);
		expect(world.audits.map((audit) => audit.action)).toEqual([
			"backend.paused",
		]);
	});

	it("undoes the pause when a retry moves the error row during the pause call", async () => {
		const world = setup([row(1, { status: "error" })], {
			movedDuringPause: ["project-1"],
			statuses: [["ref-1", "ACTIVE_HEALTHY"]],
		});

		const result = await runBackendPauseSweep(world.deps);

		expect(result.errorPaused).toBe(0);
		expect(world.calls.map((call) => call.method)).toEqual([
			"get",
			"pause",
			"restore",
		]);
	});

	it("moves a stuck creating row to error; the CAS keeps a younger one", async () => {
		const world = setup([row(1, { status: "creating" })]);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.creatingTimedOut).toBe(1);
		expect(world.writes).toEqual(["markCreatingTimedOut:project-1"]);
		// No Supabase call: the next run's error step stops the project.
		expect(world.calls).toEqual([]);
	});

	it("does not pause the project of an error row that a retry moved after the list read", async () => {
		const world = setup([row(1, { status: "error" })], {
			movedProjects: ["project-1"],
			statuses: [["ref-1", "ACTIVE_HEALTHY"]],
		});

		const result = await runBackendPauseSweep(world.deps);

		expect(result.errorPaused).toBe(0);
		expect(world.calls.filter((call) => call.method === "pause")).toEqual([]);
		expect(world.writes).toEqual([]);
	});

	it("counts a failed restore check and continues", async () => {
		const world = setup(
			[row(1, { status: "restoring" }), row(2, { status: "restoring" })],
			{ failGet: ["ref-1"] },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.restoreCheckFailed).toBe(1);
		expect(result.restored).toBe(1);
	});

	it("keeps the run going when an audit insert fails", async () => {
		const world = setup([row(1), row(2)]);
		world.deps.auditEvents = {
			insert: async () => {
				throw new Error("db down");
			},
		};

		const result = await runBackendPauseSweep(world.deps);

		expect(result.paused).toBe(2);
		expect(
			world.lines.filter(
				(line) => line.message === "backend.pause-sweep.audit-failed",
			),
		).toHaveLength(2);
	});

	it("does nothing without the Supabase platform env values", async () => {
		const world = setup([row(1)]);
		world.deps.client = null;

		const result = await runBackendPauseSweep(world.deps);

		expect(result.skipped).toBe("unconfigured");
		expect(world.list.reads).toBe(0);
		expect(messages(world.lines)).toEqual(["backend.pause-sweep.unconfigured"]);
	});

	it("does nothing in a preview environment", async () => {
		const world = setup([row(1)], { environmentType: "PREVIEW" });

		const result = await runBackendPauseSweep(world.deps);

		expect(result.skipped).toBe("environment");
		expect(world.list.reads).toBe(0);
		expect(world.calls).toEqual([]);
	});

	it("in DEVELOPMENT pauses an idle unpublished backend only: it stops no published app, and bills and deletes nothing", async () => {
		const world = setup(
			[
				row(1, { computeBilledThrough: daysAgo(1) }),
				// Its payer has no credits too: DEVELOPMENT runs no zero-balance pause.
				row(2, { lastActiveAt: daysAgo(31), published: true }),
				row(3, {
					deletingAt: daysAgo(8),
					pausedAt: daysAgo(8),
					projectDeletedAt: daysAgo(8),
					status: "deleting",
				}),
				// A published row in each other step that stops a project: error, orphan, deleting.
				row(4, { published: true, status: "error" }),
				row(5, { projectDeletedAt: daysAgo(3), published: true }),
				row(6, {
					deletingAt: daysAgo(1),
					projectDeletedAt: daysAgo(1),
					published: true,
					status: "deleting",
				}),
			],
			{ environmentType: "DEVELOPMENT", settledBalance: 0 },
		);

		const result = await runBackendPauseSweep(world.deps);

		expect(result.skipped).toBeNull();
		expect(world.calls).toEqual([{ method: "pause", ref: "ref-1" }]);
		expect(world.writes).toEqual(["markPaused(idle):project-1"]);
		expect(world.recordPostpaidUsage).not.toHaveBeenCalled();
		expect(world.secretsDeleted).toEqual([]);
	});

	it("rejects the run and calls nothing when the list read fails", async () => {
		const world = setup([]);
		world.deps.backends = {
			...world.deps.backends,
			listLifecycleCandidates: async () => {
				throw new Error("db down");
			},
		};

		await expect(runBackendPauseSweep(world.deps)).rejects.toThrow("db down");
		expect(world.calls).toEqual([]);
	});
});
