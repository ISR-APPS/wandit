import { describe, expect, it } from "vitest";

import {
	type BackendHostingFacts,
	hostingCloseTime,
	hostingCostUsdMicros,
	newAuthUsers,
	nextHostingWindow,
} from "./backend-hosting";

const at = (iso: string) => new Date(iso);

describe("nextHostingWindow", () => {
	it.each([
		{
			name: "an active backend bills up to the first midnight",
			cursor: "2026-11-20T14:25:00Z",
			closeTime: null,
			now: "2026-11-21T03:00:00Z",
			window: { end: "2026-11-21T00:00:00.000Z", minutes: 575, closes: false },
		},
		{
			name: "an active backend waits for a complete day",
			cursor: "2026-11-21T00:00:00Z",
			closeTime: null,
			now: "2026-11-21T03:00:00Z",
			window: null,
		},
		{
			name: "a pause closes the window at the pause",
			cursor: "2026-11-21T00:00:00Z",
			closeTime: "2026-11-21T03:05:00Z",
			now: "2026-11-22T03:00:00Z",
			window: { end: "2026-11-21T03:05:00.000Z", minutes: 185, closes: true },
		},
		{
			name: "a close time before the cursor gives an empty closing window",
			cursor: "2026-11-21T00:00:00Z",
			closeTime: "2026-11-20T22:00:00Z",
			now: "2026-11-22T03:00:00Z",
			window: { end: "2026-11-21T00:00:00.000Z", minutes: 0, closes: true },
		},
		{
			name: "a close time two days later bills the first day only",
			cursor: "2026-11-21T00:00:00Z",
			closeTime: "2026-11-23T00:00:00Z",
			now: "2026-11-24T03:00:00Z",
			window: { end: "2026-11-22T00:00:00.000Z", minutes: 1440, closes: false },
		},
	])("$name", ({ cursor, closeTime, now, window }) => {
		const answer = nextHostingWindow(
			at(cursor),
			closeTime === null ? null : at(closeTime),
			at(now),
		);

		expect(
			answer === null
				? null
				: {
						end: answer.end.toISOString(),
						minutes: answer.minutes,
						closes: answer.closes,
					},
		).toEqual(window);
	});
});

describe("hostingCloseTime", () => {
	const CURSOR = at("2026-11-21T00:00:00Z");
	const FACTS: BackendHostingFacts = {
		computeBilledThrough: CURSOR,
		deletingAt: null,
		pausedAt: null,
		projectDeletedAt: null,
		status: "active",
	};

	it.each<{
		name: string;
		facts: Partial<BackendHostingFacts>;
		closeTime: Date | null;
	}>([
		{ name: "an active backend runs", facts: {}, closeTime: null },
		{
			name: "a paused backend stops at the pause",
			facts: { pausedAt: at("2026-11-21T03:00:00Z"), status: "paused" },
			closeTime: at("2026-11-21T03:00:00Z"),
		},
		{
			name: "a deleting backend with a later stop mark stops at the delete",
			facts: {
				deletingAt: at("2026-11-21T05:00:00Z"),
				pausedAt: at("2026-11-21T05:10:00Z"),
				status: "deleting",
			},
			closeTime: at("2026-11-21T05:00:00Z"),
		},
		{
			name: "a backend paused and then deleted stops at the pause",
			facts: {
				deletingAt: at("2026-11-21T09:00:00Z"),
				pausedAt: at("2026-11-21T03:00:00Z"),
				projectDeletedAt: at("2026-11-21T09:00:00Z"),
				status: "deleting",
			},
			closeTime: at("2026-11-21T03:00:00Z"),
		},
		{
			name: "an active backend of a deleted project stops at the project delete",
			facts: { projectDeletedAt: at("2026-11-21T07:00:00Z") },
			closeTime: at("2026-11-21T07:00:00Z"),
		},
		{
			name: "an error backend with a stop mark bills nothing more",
			facts: { pausedAt: at("2026-11-21T08:00:00Z"), status: "error" },
			closeTime: CURSOR,
		},
	])("$name", ({ facts, closeTime }) => {
		expect(hostingCloseTime({ ...FACTS, ...facts })).toEqual(closeTime);
	});
});

describe("hostingCostUsdMicros", () => {
	it("prices one day of compute, 1 GB, 1M function calls, and 100 auth users", () => {
		expect(
			hostingCostUsdMicros(1440, {
				functionCalls: 1_000_000,
				newAuthUsers: 100,
				storageBytes: 1e9,
			}),
		).toEqual({
			authUsdMicros: 325_000,
			computeUsdMicros: 720_000,
			functionsUsdMicros: 2_000_000,
			storageUsdMicros: 700,
			totalUsdMicros: 3_045_700,
		});
	});

	it("bills compute only when no usage was read", () => {
		expect(
			hostingCostUsdMicros(1440, {
				functionCalls: null,
				newAuthUsers: null,
				storageBytes: null,
			}).totalUsdMicros,
		).toBe(720_000);
	});
});

describe("newAuthUsers", () => {
	it.each([
		{
			name: "the same month bills the delta",
			mauMonth: "2026-11",
			read: 55,
			expected: 15,
		},
		{
			name: "a new month bills every user",
			mauMonth: "2026-10",
			read: 55,
			expected: 55,
		},
		{
			name: "a lower read bills nobody",
			mauMonth: "2026-11",
			read: 30,
			expected: 0,
		},
		{
			name: "a row with no billed month bills nobody, so no debit covers users before go-live",
			mauMonth: null,
			read: 55,
			expected: 0,
		},
	])("$name", ({ mauMonth, read, expected }) => {
		expect(newAuthUsers({ mauBilled: 40, mauMonth }, "2026-11", read)).toBe(
			expected,
		);
	});
});
