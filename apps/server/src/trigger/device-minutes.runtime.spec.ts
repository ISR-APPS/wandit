import { describe, expect, it, vi } from "vitest";

import {
	APPETIZE_LOG_WAIT_MS,
	deviceSessionHoldKey,
} from "../modules/app-builder/domain/device-minutes";
import {
	AppetizeApiError,
	type AppetizeSessionLog,
} from "../modules/app-builder/infrastructure/appetize/appetize.client";
import type { DeviceSessionRow } from "../modules/app-builder/infrastructure/persistence/device-sessions.repository";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import {
	type DeviceMinutesDeps,
	runDeviceMinutes,
} from "./device-minutes.runtime";

const NOW = new Date("2026-09-26T12:00:00.000Z");
const MINUTE_MS = 60_000;

/** A row that started `startedMinutesAgo` before NOW and, when given, ended `endedMinutesAgo` before NOW. */
function row(
	id: string,
	options: {
		startedMinutesAgo: number;
		endedMinutesAgo?: number;
		token?: string;
	},
): DeviceSessionRow {
	return {
		appetizeSessionToken: options.token ?? null,
		billedAt: null,
		createdAt: NOW,
		endedAt:
			options.endedMinutesAgo === undefined
				? null
				: new Date(NOW.getTime() - options.endedMinutesAgo * MINUTE_MS),
		id,
		minutes: null,
		organizationId: null,
		payerUserId: null,
		platform: "ios",
		projectId: "11111111-1111-4111-8111-111111111111",
		startedAt: new Date(NOW.getTime() - options.startedMinutesAgo * MINUTE_MS),
		updatedAt: NOW,
		userId: "user-1",
	};
}

/** Fakes with the billed_at guard and the idempotency keys of the real writes. */
function setup(
	rows: DeviceSessionRow[],
	appetizeLogs: Record<string, AppetizeSessionLog>,
	/** Status of the credit hold of each row, by row id. A row that is not here has no hold. */
	holdStatuses: Record<string, AiUsageEvent["status"]> = {},
) {
	const billed = new Map<string, number>();
	const usageKeys = new Set<string>();
	const recordFreeUsage = vi.fn<MeteringService["recordFreeUsage"]>(
		async (_operation, _subject, usage) => {
			usageKeys.add(usage.idempotencyKey);
			// SAFETY: the runtime reads nothing from the answer.
			return {} as Awaited<ReturnType<MeteringService["recordFreeUsage"]>>;
		},
	);
	const metering = {
		captureProviderCallEvidence:
			vi.fn<MeteringService["captureProviderCallEvidence"]>(),
		findByIdempotencyKeyAnyPayer: vi.fn<
			MeteringService["findByIdempotencyKeyAnyPayer"]
		>(async (key) => {
			for (const [rowId, status] of Object.entries(holdStatuses)) {
				if (deviceSessionHoldKey(rowId) === key) {
					// SAFETY: chargeRow in device-minutes.runtime.ts reads only the id and the status of the hold.
					return { id: `hold_${rowId}`, status } as AiUsageEvent;
				}
			}
			return null;
		}),
		recordFreeUsage,
		refund: vi.fn<MeteringService["refund"]>(),
		settle: vi.fn<MeteringService["settle"]>(),
	};
	const deps: DeviceMinutesDeps = {
		appetize: {
			getSession: async (token) => appetizeLogs[token] ?? null,
		},
		logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
		metering,
		now: () => NOW,
		sessions: {
			listUnbilled: async () =>
				rows.filter((candidate) => !billed.has(candidate.id)),
			markBilled: async (id, minutes) => {
				if (billed.has(id)) return false;
				billed.set(id, minutes);
				return true;
			},
		},
	};
	return { billed, deps, metering, recordFreeUsage, usageKeys };
}

describe("runDeviceMinutes", () => {
	it("bills the Appetize times rounded up, as one zero-credit usage row at the contract rate, for a row with no hold", async () => {
		const { billed, deps, recordFreeUsage } = setup(
			[
				row("s1", {
					endedMinutesAgo: 5,
					startedMinutesAgo: 10,
					token: "tok_1",
				}),
			],
			{
				tok_1: {
					closeTime: "2026-09-26T11:54:10.000Z",
					sessionToken: "tok_1",
					startTime: "2026-09-26T11:52:00.000Z",
				},
			},
		);

		const result = await runDeviceMinutes(deps);

		expect(result).toEqual({ billed: 1, failed: 0, scanned: 1, waiting: 0 });
		// 2 min 10 s rounds up to 3 minutes.
		expect(billed.get("s1")).toBe(3);
		expect(recordFreeUsage).toHaveBeenCalledWith(
			"mobile_preview",
			{ actorUserId: "user-1", organizationId: null, payerUserId: null },
			expect.objectContaining({
				evidence: expect.objectContaining({
					chargedUsdMicros: 180_000,
					costStatus: "contract_rate",
					customerBillable: false,
					providerRequestId: "tok_1",
					units: 3,
				}),
				idempotencyKey: "mobile-preview:s1",
			}),
		);
	});

	it("settles a reserved hold at the minute price of the Appetize times, with the Appetize cost", async () => {
		const { billed, deps, metering } = setup(
			[
				row("s1", {
					endedMinutesAgo: 5,
					startedMinutesAgo: 10,
					token: "tok_1",
				}),
			],
			{
				tok_1: {
					closeTime: "2026-09-26T11:55:10.000Z",
					sessionToken: "tok_1",
					startTime: "2026-09-26T11:52:00.000Z",
				},
			},
			{ s1: "reserved" },
		);

		await runDeviceMinutes(deps);

		// 3 min 10 s rounds up to 4 minutes: 4 x 78 cc and 4 x $0.06.
		expect(metering.settle).toHaveBeenCalledWith(
			"hold_s1",
			expect.objectContaining({ costUsdMicros: 240_000, finalCredits: 312 }),
		);
		expect(metering.captureProviderCallEvidence).toHaveBeenCalledWith(
			"hold_s1",
			expect.objectContaining({
				chargedUsdMicros: 240_000,
				providerRequestId: "tok_1",
				units: 4,
			}),
		);
		expect(metering.recordFreeUsage).not.toHaveBeenCalled();
		expect(billed.get("s1")).toBe(4);
	});

	it("records the cost of a hold that the sweep refunded, charges nothing, and closes the row", async () => {
		const { billed, deps, metering } = setup(
			[row("s1", { endedMinutesAgo: 5, startedMinutesAgo: 10 })],
			{},
			{ s1: "refunded" },
		);

		await runDeviceMinutes(deps);

		expect(metering.captureProviderCallEvidence).toHaveBeenCalledWith(
			"hold_s1",
			expect.objectContaining({ units: 5 }),
		);
		expect(metering.settle).not.toHaveBeenCalled();
		expect(metering.recordFreeUsage).not.toHaveBeenCalled();
		expect(billed.get("s1")).toBe(5);
	});

	it("refunds a reserved hold of a zero-minute row and writes no evidence", async () => {
		const { billed, deps, metering } = setup(
			[row("s1", { endedMinutesAgo: 20, startedMinutesAgo: 20 })],
			{},
			{ s1: "reserved" },
		);

		await runDeviceMinutes(deps);

		expect(metering.refund).toHaveBeenCalledWith(
			"hold_s1",
			"mobile_preview_no_minutes",
		);
		expect(metering.captureProviderCallEvidence).not.toHaveBeenCalled();
		expect(metering.settle).not.toHaveBeenCalled();
		expect(billed.get("s1")).toBe(0);
	});

	it("bills nothing twice on a repeat run", async () => {
		const { deps, recordFreeUsage } = setup(
			[
				row("s1", {
					endedMinutesAgo: 5,
					startedMinutesAgo: 10,
					token: "tok_1",
				}),
			],
			{
				tok_1: {
					closeTime: "2026-09-26T11:55:00.000Z",
					sessionToken: "tok_1",
					startTime: "2026-09-26T11:50:00.000Z",
				},
			},
		);

		await runDeviceMinutes(deps);
		const repeat = await runDeviceMinutes(deps);

		expect(repeat.scanned).toBe(0);
		expect(recordFreeUsage).toHaveBeenCalledTimes(1);
	});

	it("waits for a missing Appetize log, then bills the own clock after one hour", async () => {
		const recent = row("recent", {
			endedMinutesAgo: 5,
			startedMinutesAgo: 10,
			token: "tok_missing",
		});
		const old = row("old", {
			endedMinutesAgo: APPETIZE_LOG_WAIT_MS / MINUTE_MS + 5,
			startedMinutesAgo: APPETIZE_LOG_WAIT_MS / MINUTE_MS + 9,
			token: "tok_lost",
		});
		const { billed, deps } = setup([recent, old], {});

		const result = await runDeviceMinutes(deps);

		expect(result).toMatchObject({ billed: 1, waiting: 1 });
		expect(billed.has("recent")).toBe(false);
		// Own clock: 4 minutes from start to end.
		expect(billed.get("old")).toBe(4);
	});

	it("retries a failed Appetize read during the wait, then settles the own clock after one hour", async () => {
		const recent = row("recent", {
			endedMinutesAgo: 5,
			startedMinutesAgo: 10,
			token: "tok_recent",
		});
		const old = row("old", {
			endedMinutesAgo: APPETIZE_LOG_WAIT_MS / MINUTE_MS + 5,
			startedMinutesAgo: APPETIZE_LOG_WAIT_MS / MINUTE_MS + 9,
			token: "tok_old",
		});
		const { billed, deps, metering } = setup(
			[recent, old],
			{},
			{
				old: "reserved",
				recent: "reserved",
			},
		);
		const outage: DeviceMinutesDeps = {
			...deps,
			appetize: {
				getSession: async () => {
					throw new AppetizeApiError(
						"Appetize GET /v2/sessions answered HTTP 503",
						503,
					);
				},
			},
		};

		const result = await runDeviceMinutes(outage);

		expect(result).toMatchObject({ billed: 1, failed: 1 });
		expect(billed.has("recent")).toBe(false);
		// Own clock: 4 minutes from start to end, 4 x 78 cc.
		expect(metering.settle).toHaveBeenCalledTimes(1);
		expect(metering.settle).toHaveBeenCalledWith(
			"hold_old",
			expect.objectContaining({
				finalCredits: 312,
				rawUsage: expect.objectContaining({
					costSource: "wandit_session_clock",
				}),
			}),
		);
	});

	it("bills the own clock, capped at the time limit, for a row without a token", async () => {
		// The browser never ended it: the stale row counts to the 15-minute cap.
		const { billed, deps, recordFreeUsage } = setup(
			[row("s1", { startedMinutesAgo: 40 })],
			{},
		);

		await runDeviceMinutes(deps);

		expect(billed.get("s1")).toBe(15);
		expect(recordFreeUsage).toHaveBeenCalledWith(
			"mobile_preview",
			expect.anything(),
			expect.objectContaining({
				evidence: expect.objectContaining({
					costStatus: "estimated",
					providerRequestId: null,
					units: 15,
				}),
			}),
		);
	});

	it("closes a zero-minute row without a usage row", async () => {
		const zero = row("s1", { endedMinutesAgo: 20, startedMinutesAgo: 20 });
		const { billed, deps, recordFreeUsage } = setup([zero], {});

		await runDeviceMinutes(deps);

		expect(billed.get("s1")).toBe(0);
		expect(recordFreeUsage).not.toHaveBeenCalled();
	});

	it("keeps billing the page after one row fails, and does nothing without a token", async () => {
		const { billed, deps, recordFreeUsage } = setup(
			[
				row("bad", { endedMinutesAgo: 5, startedMinutesAgo: 10 }),
				row("good", { endedMinutesAgo: 5, startedMinutesAgo: 10 }),
			],
			{},
		);
		recordFreeUsage.mockRejectedValueOnce(new Error("db down"));

		const result = await runDeviceMinutes(deps);
		const unconfigured = await runDeviceMinutes({ ...deps, appetize: null });

		expect(result).toMatchObject({ billed: 1, failed: 1 });
		expect(billed.has("good")).toBe(true);
		expect(unconfigured).toEqual({
			billed: 0,
			failed: 0,
			scanned: 0,
			waiting: 0,
		});
	});
});
