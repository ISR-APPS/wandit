import type { SupabaseProjectStatus } from "@wandit/contracts";
import { describe, expect, it, vi } from "vitest";

import type { BackendLifecycleRow } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import type { BackendRef } from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import {
	type BackendHostingMeterDeps,
	runBackendHostingMeter,
} from "./backend-hosting-meter";

const NOW = new Date("2026-11-22T03:00:00.000Z");
const CURSOR = new Date("2026-11-21T00:00:00.000Z");
const MIDNIGHT = new Date("2026-11-22T00:00:00.000Z");

function row(
	index: number,
	overrides: Partial<BackendLifecycleRow> = {},
): BackendLifecycleRow {
	return {
		computeBilledThrough: CURSOR,
		createdAt: new Date("2026-10-01T00:00:00.000Z"),
		deletingAt: null,
		id: `backend-${index}`,
		lastActiveAt: CURSOR,
		mauBilled: 0,
		mauMonth: null,
		organizationId: null,
		pausedAt: null,
		projectDeletedAt: null,
		projectId: `project-${index}`,
		published: false,
		ref: `ref-${index}`,
		status: "active",
		updatedAt: CURSOR,
		userId: `user-${index}`,
		...overrides,
	};
}

function setup(
	options: {
		/** Month-to-date auth users that the usage SQL answers; 0 when unset. */
		activeUsers?: number;
		/** The answer of every cursor write. */
		cursorMoves?: boolean;
		/** True when the usage SQL throws. */
		failQuery?: boolean;
		/** Refs whose debit throws. */
		failDebit?: string[];
		/** Live status answered by `getProject`; defaults to ACTIVE_HEALTHY. */
		projectStatus?: SupabaseProjectStatus | "PAUSED";
	} = {},
) {
	const lines: { level: string; message: string }[] = [];
	const record = (level: string) => (message: string) => {
		lines.push({ level, message });
	};
	/** Management API calls, as `<method>:<ref>`. */
	const apiCalls: string[] = [];
	const cursorWrites: {
		projectId: string;
		from: Date;
		to: Date | null;
		mau: { month: string; billed: number } | null;
	}[] = [];
	const recordPostpaidUsage = vi.fn<MeteringService["recordPostpaidUsage"]>(
		async (_operation, _subject, usage) => {
			if (options.failDebit?.includes(usage.attemptRef)) {
				throw new Error("db down");
			}
			// SAFETY: the meter reads only `replayed` from the answer.
			return { event: {} as AiUsageEvent, replayed: false };
		},
	);
	const deps: BackendHostingMeterDeps = {
		backends: {
			advanceHostingCursor: async (projectId, from, to, mau) => {
				cursorWrites.push({ from, mau, projectId, to });
				return options.cursorMoves ?? true;
			},
		},
		client: {
			getProject: async (scope: BackendRef) => {
				apiCalls.push(`getProject:${scope.ref}`);
				return {
					dbHost: "db.test.supabase.co",
					// SAFETY: test exercises non-enum "PAUSED" alongside valid enum statuses.
					status: (options.projectStatus ??
						"ACTIVE_HEALTHY") as SupabaseProjectStatus,
				};
			},
			listFunctions: async (scope: BackendRef) => {
				apiCalls.push(`listFunctions:${scope.ref}`);
				return [];
			},
			queryLogs: async (scope: BackendRef) => {
				apiCalls.push(`queryLogs:${scope.ref}`);
				return [];
			},
			runQuery: async (scope, input) => {
				apiCalls.push(`runQuery:${scope.ref}`);
				if (options.failQuery) {
					throw new Error("supabase down");
				}
				return [
					input.rowSchema.parse({
						active_users: options.activeUsers ?? 0,
						storage_bytes: 0,
					}),
				];
			},
		},
		logger: {
			error: record("error"),
			info: record("info"),
			warn: record("warn"),
		},
		metering: { recordPostpaidUsage },
		now: () => NOW,
	};
	return { apiCalls, cursorWrites, deps, lines, recordPostpaidUsage };
}

describe("runBackendHostingMeter", () => {
	it("bills one full day of an active backend and repeats the same key after a lost cursor write", async () => {
		const world = setup({ cursorMoves: false });
		const active = row(1);

		await runBackendHostingMeter(world.deps, [active]);
		// A later clock of the same day: the window depends on the cursor only.
		await runBackendHostingMeter(
			{ ...world.deps, now: () => new Date("2026-11-22T20:00:00.000Z") },
			[active],
		);

		const debits = world.recordPostpaidUsage.mock.calls.map(
			([operation, subject, usage]) => ({
				credits: usage.credits,
				idempotencyKey: usage.idempotencyKey,
				operation,
				subject,
			}),
		);
		const first = {
			// 1,440 minutes at 500 USD micros, + 30 percent at 0.10 USD per credit.
			credits: 936,
			idempotencyKey: "backend-hosting:ref-1:2026-11-21T00:00:00.000Z",
			operation: "backend_hosting",
			subject: { actorUserId: "user-1", organizationId: null },
		};
		expect(debits).toEqual([first, first]);
		expect(world.cursorWrites[0]).toEqual({
			from: CURSOR,
			mau: { billed: 0, month: "2026-11" },
			projectId: "project-1",
			to: MIDNIGHT,
		});
	});

	it("bills the auth users of the month once across a backlog of two days", async () => {
		const world = setup({ activeUsers: 10 });

		// The October count does not reduce the November bill.
		await runBackendHostingMeter(world.deps, [
			row(1, {
				computeBilledThrough: new Date("2026-11-20T00:00:00.000Z"),
				mauBilled: 7,
				mauMonth: "2026-10",
			}),
		]);

		expect(
			world.recordPostpaidUsage.mock.calls.map(
				([, , usage]) => usage.snapshot.newAuthUsers,
			),
		).toEqual([10, 0]);
		expect(world.cursorWrites.map((write) => write.mau)).toEqual([
			{ billed: 10, month: "2026-11" },
			{ billed: 10, month: "2026-11" },
		]);
	});

	it("still bills compute when the usage SQL fails", async () => {
		const world = setup({ failQuery: true });

		const result = await runBackendHostingMeter(world.deps, [row(1)]);

		expect(result.billed).toBe(1);
		expect(world.recordPostpaidUsage.mock.calls[0]?.[2].credits).toBe(936);
		expect(world.lines).toContainEqual({
			level: "warn",
			message: "backend.hosting.usage-read-failed",
		});
		expect(world.cursorWrites).toEqual([
			{ from: CURSOR, mau: null, projectId: "project-1", to: MIDNIGHT },
		]);
	});

	it("bills a paused backend up to its pause, clears the cursor, and calls no Management API", async () => {
		const world = setup();
		const pausedAt = new Date("2026-11-21T03:05:00.000Z");

		const result = await runBackendHostingMeter(world.deps, [
			row(1, { pausedAt, status: "paused" }),
		]);

		expect(result).toMatchObject({ billed: 1, closed: 1, failed: 0 });
		expect(result.cursors.get("project-1")).toBeNull();
		const usage = world.recordPostpaidUsage.mock.calls[0]?.[2];
		// 185 minutes x 500 USD micros = 92,500, + 30 percent = 121 cc.
		expect(usage?.evidence.units).toBe(185);
		expect(usage?.credits).toBe(121);
		expect(world.cursorWrites).toEqual([
			{ from: CURSOR, mau: null, projectId: "project-1", to: null },
		]);
		expect(world.apiCalls).toEqual([]);
	});

	it("keeps the cursor of a row whose debit throws and bills the next row", async () => {
		const world = setup({ failDebit: ["ref-1"] });

		const result = await runBackendHostingMeter(world.deps, [row(1), row(2)]);

		expect(result).toMatchObject({ billed: 1, failed: 1 });
		expect(world.cursorWrites.map((write) => write.projectId)).toEqual([
			"project-2",
		]);
		expect(world.lines).toContainEqual({
			level: "error",
			message: "backend.hosting.debit-failed",
		});
	});

	it.each([
		"INACTIVE",
		"PAUSED",
		"PAUSING",
		"GOING_DOWN",
		"REMOVED",
	] as const)("skips runQuery and bills 0 compute when the live project status is %s", async (projectStatus) => {
		const world = setup({ projectStatus });

		const result = await runBackendHostingMeter(world.deps, [row(1)]);

		expect(result).toMatchObject({ billed: 0, failed: 0 });
		expect(world.apiCalls).toEqual(["getProject:ref-1"]);
		expect(world.recordPostpaidUsage).not.toHaveBeenCalled();
		expect(world.cursorWrites).toEqual([
			{ from: CURSOR, mau: null, projectId: "project-1", to: MIDNIGHT },
		]);
	});
});
