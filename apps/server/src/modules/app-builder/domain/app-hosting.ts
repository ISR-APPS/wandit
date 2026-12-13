/**
 * Rules of the Cloudflare hosting meter of a live V2 app (founder rule F2):
 * the rate card, the cost of one project-day, the UTC days to bill, and the
 * grace rule of a payer with no credits. The hourly `app-hosting` Trigger
 * task reads it. Pure constants and math; no I/O.
 */
import { vendorCostToCentiCredits } from "@wandit/contracts";

import { maxFinalCreditsCeiling } from "../../metering/domain/operation-registry";

// Accepted platform costs (cloudflare D13). The meter does not bill them to the user.
// LIMIT: the platform pays the 25 USD Workers for Platforms base and the 5 USD Workers Paid base each month. Upgrade: a monthly fee per paid owner.
// LIMIT: the platform pays the CPU time of wandit-edge on each dispatch. Upgrade: add the edge CPU to the request price.
// LIMIT: the platform pays the requests to unknown or suspended hosts. Upgrade: a request rate limit per host at the edge.
// LIMIT: the platform pays the KV reads and writes of the host pointers. Upgrade: count the KV operations per project.
// LIMIT: the platform pays the R2 Class A and Class B operations of a publish. Upgrade: bill them on the publish event.
// LIMIT: the platform pays the stored builds of a project that is not live, at most 20 builds. Upgrade: bill the storage of every project.
// LIMIT: the platform pays the serving of V1 pages. Upgrade: a hosting meter for V1 pages.
// LIMIT: the platform pays apps/preview-proxy, the sandbox preview (founder rule F4). Upgrade: bill the preview with the sandbox compute.
// LIMIT: an app of a payer who cannot pay runs up to one day plus the settle delay before the stop. Upgrade: a request rate limit per app at the edge.
// LIMIT: the script fee uses the live state at run time, not at the end of the billed day; the error is at most the fee of the 7 day window. Upgrade: a publish state history.
// LIMIT: the usage sums come from a sampled dataset. Upgrade: Workers Logpush per script.

// The prices are in pico-USD (1 USD micro = 1_000_000 pico), so the price of one request is a whole number.
/** Cloudflare Workers for Platforms: 0.30 USD per 1M requests. */
const W4P_REQUEST_USD_PICO = 300_000n;
/** Cloudflare Workers for Platforms: 0.02 USD per 1M CPU milliseconds, here per CPU microsecond. */
const W4P_CPU_MICROSECOND_USD_PICO = 20n;
/** Cloudflare Workers for Platforms: 0.02 USD per user Worker script per month. */
const W4P_SCRIPT_MONTH_USD_PICO = 20_000_000_000n;
/** Cloudflare for SaaS: 0.10 USD per custom hostname per month. */
const CUSTOM_HOSTNAME_MONTH_USD_PICO = 100_000_000_000n;
/** Cloudflare R2: 0.015 USD per GB-month, here per byte-month (1 GB = 1e9 bytes). */
const R2_BYTE_MONTH_USD_PICO = 15n;

const PICO_PER_USD_MICRO = 1_000_000n;

/** The task never bills an earlier UTC day (cloudflare D15). Usage before the go-live stays free. */
const APP_HOSTING_FIRST_BILLED_DAY = "2026-12-01";

/** Each run bills the complete UTC days of this window that have no event yet. A short task outage then loses no day (D6). */
const APP_HOSTING_CATCH_UP_DAYS = 7;

/**
 * 3 hours. Cloudflare analytics data arrive late. A day billed too early keeps
 * partial usage, because its idempotency key makes the first debit final (D6).
 */
const APP_HOSTING_DATA_SETTLE_MS = 3 * 60 * 60_000;

/** 7 days. The grace period of a live app whose payer has a settled balance of 0 or less (D8, founder answer G4). */
const APP_HOSTING_GRACE_MS = 7 * 24 * 60 * 60_000;

/** 1 credit, in centi-credits. A newest billed day at this cost or more stops the app with no grace: the debt grows fast (D8). */
const APP_HOSTING_NO_GRACE_DAY_CC = 100;

/**
 * Largest debit of one project-day, in centi-credits: 100_000 (1,000 credits, D14).
 * It is the registry event ceiling of `app_hosting`, so `recordPostpaidUsage` never cuts the debit again.
 */
export const APP_HOSTING_DAY_CEILING_CC = maxFinalCreditsCeiling(
	"app_hosting",
	0,
);

const DAY_MS = 24 * 60 * 60_000;

/** The usage of one app on one UTC day. The counts are whole numbers: BigInt throws a RangeError on a fraction. */
export type AppHostingDayUsage = {
	/** True when the app gets the fixed lines that day: script, stored builds, and hostnames. */
	isLive: boolean;
	/** Worker invocations of the day, from the Cloudflare GraphQL Analytics API. */
	requests: number;
	/** Worker CPU time of the day in microseconds, from the Cloudflare GraphQL Analytics API. */
	cpuTimeUs: number;
	/** Sum of `app_builds.stored_bytes` of the app, in bytes of R2 storage. */
	storedBuildBytes: number;
	/** Count of the Cloudflare custom hostnames attached to the app. */
	customHostnames: number;
};

/** The cost lines of one project-day. The app-hosting task copies them into the receipt (`appHostingReceiptSchema`). */
export type AppHostingDayCost = {
	/** Cost of the requests, in USD micros (1 USD = 1_000_000). */
	requestsUsdMicros: number;
	/** Cost of the CPU time, in USD micros. */
	cpuUsdMicros: number;
	/** The daily part of the monthly script fee, in USD micros. 0 when the app is not live. */
	scriptUsdMicros: number;
	/** The daily R2 cost of the stored builds, in USD micros. 0 when the app is not live. */
	storageUsdMicros: number;
	/** The daily part of the monthly custom hostname fee, in USD micros. 0 when the app is not live. */
	hostnamesUsdMicros: number;
	/** Sum of the five lines: the vendor cost of the day, in USD micros. */
	costUsdMicros: number;
	/** Centi-credits of the cost plus the vendor markup, before the day ceiling. */
	uncappedCredits: number;
	/** Centi-credits to debit: `uncappedCredits`, at most APP_HOSTING_DAY_CEILING_CC. */
	credits: number;
};

/** `numerator / denominator`, rounded up to a whole number. BigInt math, so a large count has no float error. */
function divideRoundUp(numerator: bigint, denominator: bigint): number {
	return Number((numerator + denominator - 1n) / denominator);
}

/**
 * Cost of one app on one UTC day at the Cloudflare rate card, and its
 * centi-credits at vendor cost + 20 percent (`vendorCostToCentiCredits`).
 * Each line rounds up to a whole USD micro. An idle live app costs 661 USD micros, 1 cc.
 */
export function appHostingDayCost(
	usage: AppHostingDayUsage,
): AppHostingDayCost {
	const requestsUsdMicros = divideRoundUp(
		BigInt(usage.requests) * W4P_REQUEST_USD_PICO,
		PICO_PER_USD_MICRO,
	);
	const cpuUsdMicros = divideRoundUp(
		BigInt(usage.cpuTimeUs) * W4P_CPU_MICROSECOND_USD_PICO,
		PICO_PER_USD_MICRO,
	);
	// Converts a monthly Cloudflare price to one day: x 12 months / 365 days.
	const monthToDay = (monthUsdPico: bigint) =>
		divideRoundUp(monthUsdPico * 12n, 365n * PICO_PER_USD_MICRO);
	// Only a live app pays the fixed lines. Cloudflare usage of an app that is not live is still billed (D10).
	const scriptUsdMicros = usage.isLive
		? monthToDay(W4P_SCRIPT_MONTH_USD_PICO)
		: 0;
	const storageUsdMicros = usage.isLive
		? monthToDay(BigInt(usage.storedBuildBytes) * R2_BYTE_MONTH_USD_PICO)
		: 0;
	const hostnamesUsdMicros = usage.isLive
		? monthToDay(BigInt(usage.customHostnames) * CUSTOM_HOSTNAME_MONTH_USD_PICO)
		: 0;
	const costUsdMicros =
		requestsUsdMicros +
		cpuUsdMicros +
		scriptUsdMicros +
		storageUsdMicros +
		hostnamesUsdMicros;
	const uncappedCredits = vendorCostToCentiCredits(costUsdMicros);
	return {
		requestsUsdMicros,
		cpuUsdMicros,
		scriptUsdMicros,
		storageUsdMicros,
		hostnamesUsdMicros,
		costUsdMicros,
		uncappedCredits,
		credits: Math.min(uncappedCredits, APP_HOSTING_DAY_CEILING_CC),
	};
}

/**
 * Idempotency key of the `app_hosting` usage event of one project-day. The
 * unique index on `ai_usage_events` makes a second debit of the day a no-op.
 * `day` is the UTC day `YYYY-MM-DD`.
 */
export function appHostingKey(projectId: string, day: string): string {
	return `app-hosting:${projectId}:${day}`;
}

/** One complete UTC day that the app-hosting task can bill. */
export type BillableDay = {
	/** The UTC day, `YYYY-MM-DD`. Part of the idempotency key. */
	day: string;
	/** 00:00 UTC of the day, included in the analytics window. */
	start: Date;
	/** 00:00 UTC of the next day, excluded from the analytics window. */
	end: Date;
};

/**
 * The UTC days to bill at `now`, oldest first: at most APP_HOSTING_CATCH_UP_DAYS
 * days, each ended 3 hours ago or more, never before APP_HOSTING_FIRST_BILLED_DAY.
 */
export function billableDays(now: Date): BillableDay[] {
	// The newest billable day ends at the last UTC midnight before the settle delay.
	const newestEndMs =
		Math.floor((now.getTime() - APP_HOSTING_DATA_SETTLE_MS) / DAY_MS) * DAY_MS;
	const firstStartMs = Date.parse(`${APP_HOSTING_FIRST_BILLED_DAY}T00:00:00Z`);
	const days: BillableDay[] = [];
	for (let back = APP_HOSTING_CATCH_UP_DAYS; back >= 1; back -= 1) {
		const startMs = newestEndMs - back * DAY_MS;
		if (startMs < firstStartMs) {
			continue;
		}
		const start = new Date(startMs);
		days.push({
			day: start.toISOString().slice(0, 10),
			start,
			end: new Date(startMs + DAY_MS),
		});
	}
	return days;
}

/**
 * What the app-hosting task does with a live app after the debits:
 * `paid` clears the grace period, `start_grace` sets it to now, `wait` does
 * nothing, and `suspend` stops the app with reason `billing`.
 */
export type HostingPaymentAction = "paid" | "start_grace" | "wait" | "suspend";

/** The payment rule of a live app (cloudflare D8, founder answer G4). */
export function hostingPaymentAction(input: {
	/** Settled balance of the payer in centi-credits, from `CreditsService.getSettledBalance`. */
	settledBalance: number;
	/** `projects.hosting_unpaid_since`: the start of the grace period, or null. */
	unpaidSince: Date | null;
	now: Date;
	/** Centi-credits of the newest billed day of the app; 0 when that day has no debit. */
	lastDayCredits: number;
}): HostingPaymentAction {
	// The payer can pay: the app keeps running and a grace period ends.
	if (input.settledBalance > 0) {
		return "paid";
	}
	// An app with real traffic gets no grace: one more day adds 1 credit or more of debt.
	if (input.lastDayCredits >= APP_HOSTING_NO_GRACE_DAY_CC) {
		return "suspend";
	}
	// The first run that sees no credits starts the grace period.
	if (input.unpaidSince === null) {
		return "start_grace";
	}
	// The grace period is over: the app stops until the payer tops up.
	if (
		input.now.getTime() - input.unpaidSince.getTime() >=
		APP_HOSTING_GRACE_MS
	) {
		return "suspend";
	}
	return "wait";
}
