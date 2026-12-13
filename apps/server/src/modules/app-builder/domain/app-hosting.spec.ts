import { describe, expect, it } from "vitest";

import {
	APP_HOSTING_DAY_CEILING_CC,
	type AppHostingDayCost,
	type AppHostingDayUsage,
	appHostingDayCost,
	billableDays,
	type HostingPaymentAction,
	hostingPaymentAction,
} from "./app-hosting";

const NO_USAGE: AppHostingDayUsage = {
	isLive: true,
	requests: 0,
	cpuTimeUs: 0,
	storedBuildBytes: 0,
	customHostnames: 0,
};

const DAY_MS = 24 * 60 * 60_000;

describe("appHostingDayCost", () => {
	it.each<{
		name: string;
		usage: Partial<AppHostingDayUsage>;
		cost: Partial<AppHostingDayCost>;
	}>([
		{
			name: "an idle live app with 5 MB stored",
			usage: { storedBuildBytes: 5_000_000 },
			cost: { costUsdMicros: 661, credits: 1 },
		},
		{
			name: "a live app with 1M requests at 5 ms CPU each",
			usage: { requests: 1_000_000, cpuTimeUs: 5_000_000_000 },
			cost: {
				requestsUsdMicros: 300_000,
				cpuUsdMicros: 100_000,
				costUsdMicros: 400_658,
				credits: 521,
			},
		},
		{
			name: "an app that is not live with no usage",
			usage: { isLive: false },
			cost: { costUsdMicros: 0, credits: 0 },
		},
		{
			name: "an app that is not live with 10 requests",
			usage: { isLive: false, requests: 10 },
			cost: { scriptUsdMicros: 0, costUsdMicros: 3, credits: 1 },
		},
		{
			name: "a live app with 2 custom hostnames",
			usage: { customHostnames: 2 },
			cost: { hostnamesUsdMicros: 6_576, costUsdMicros: 7_234, credits: 10 },
		},
		{
			name: "400M requests",
			usage: { isLive: false, requests: 400_000_000 },
			cost: { uncappedCredits: 156_000, credits: APP_HOSTING_DAY_CEILING_CC },
		},
	])("bills $name", ({ usage, cost }) => {
		expect(appHostingDayCost({ ...NO_USAGE, ...usage })).toMatchObject(cost);
	});
});

describe("hostingPaymentAction", () => {
	const now = new Date("2026-12-10T05:17:00Z");
	const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);

	it.each<{
		name: string;
		settledBalance: number;
		unpaidSince: Date | null;
		lastDayCredits: number;
		action: HostingPaymentAction;
	}>([
		{
			name: "a payer with credits",
			settledBalance: 1,
			unpaidSince: null,
			lastDayCredits: 1,
			action: "paid",
		},
		{
			name: "the first run with no credits",
			settledBalance: 0,
			unpaidSince: null,
			lastDayCredits: 1,
			action: "start_grace",
		},
		{
			name: "day 6 of the grace period",
			settledBalance: -5,
			unpaidSince: daysAgo(6),
			lastDayCredits: 1,
			action: "wait",
		},
		{
			name: "the end of the grace period",
			settledBalance: -5,
			unpaidSince: daysAgo(7),
			lastDayCredits: 1,
			action: "suspend",
		},
		{
			name: "a day of 1 credit with no credits",
			settledBalance: 0,
			unpaidSince: null,
			lastDayCredits: 100,
			action: "suspend",
		},
	])("answers $action for $name", ({ action, ...input }) => {
		expect(hostingPaymentAction({ ...input, now })).toBe(action);
	});
});

describe("billableDays", () => {
	it.each([
		["2026-12-03T02:59:00Z", ["2026-12-01"]],
		["2026-12-03T03:00:00Z", ["2026-12-01", "2026-12-02"]],
		["2026-12-01T12:00:00Z", []],
		[
			"2026-12-20T05:00:00Z",
			[
				"2026-12-13",
				"2026-12-14",
				"2026-12-15",
				"2026-12-16",
				"2026-12-17",
				"2026-12-18",
				"2026-12-19",
			],
		],
	])("at %s bills %j", (now, days) => {
		expect(billableDays(new Date(now)).map((entry) => entry.day)).toEqual(days);
	});

	it("gives each day a window from its UTC midnight to the next one", () => {
		expect(billableDays(new Date("2026-12-02T03:00:00Z"))).toEqual([
			{
				day: "2026-12-01",
				start: new Date("2026-12-01T00:00:00Z"),
				end: new Date("2026-12-02T00:00:00Z"),
			},
		]);
	});
});
