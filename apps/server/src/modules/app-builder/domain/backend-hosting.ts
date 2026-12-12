/**
 * Rules and prices of the hosting of a V2 Supabase backend (founder rule F2):
 * the rate card, the billed windows of the row clock, the cost of one window,
 * and the new auth users of the month. `trigger/backend-hosting-meter.ts`
 * reads it. Pure constants and math; no I/O.
 */
import type { BackendLifecycleFacts } from "./backend-lifecycle";

/** Supabase rate card, Nano compute: 0.030 USD per project-hour, here in USD micros per minute. */
export const BACKEND_COMPUTE_USD_MICROS_PER_MINUTE = 500;

/** Supabase rate card, storage: 0.021 USD per GB-month, in USD micros. */
const BACKEND_STORAGE_USD_MICROS_PER_GB_MONTH = 21_000;

/** Supabase rate card, Edge Functions: 2 USD per 1M invocations, so 2 USD micros per call. */
const BACKEND_FUNCTION_CALL_USD_MICROS = 2;

/** Supabase rate card, auth: 0.00325 USD per monthly active user, in USD micros. */
const BACKEND_AUTH_USER_USD_MICROS = 3_250;

/** At most this many UTC-day windows per backend and run. A longer backlog continues at the next run. */
export const HOSTING_WINDOWS_PER_RUN = 7;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** The `app_backends` facts that decide when the hosting of a backend stops. */
export type BackendHostingFacts = Pick<
	BackendLifecycleFacts,
	"status" | "deletingAt" | "projectDeletedAt"
> & {
	/** When the sweep paused the project; on an `error` or `deleting` row, when it paused or found the project stopped. */
	pausedAt: Date | null;
	/** The hosting cursor `compute_billed_through`: the row is billed up to this time. */
	computeBilledThrough: Date;
};

/**
 * The end of the billable time of a backend, or null while it runs on a
 * live project. The hosting meter bills up to this time and then clears
 * the cursor.
 */
export function hostingCloseTime(facts: BackendHostingFacts): Date | null {
	// A deleted project pays up to its delete, a paused one up to its pause.
	// The earliest mark wins, so a paused project pays nothing after a delete.
	if (facts.status === "active") {
		return facts.projectDeletedAt;
	}
	if (facts.status === "paused" || facts.status === "deleting") {
		const marks = [facts.pausedAt, facts.deletingAt, facts.projectDeletedAt]
			.filter((mark) => mark !== null)
			.map((mark) => mark.getTime());
		return marks.length > 0
			? new Date(Math.min(...marks))
			: facts.computeBilledThrough;
	}
	// Time in `creating`, `restoring`, and `error` is a platform cost (D3):
	// the open window closes with no minutes.
	return facts.computeBilledThrough;
}

/** One window of the hosting meter: one debit and one cursor move. */
export type BackendHostingWindow = {
	/** The cursor before the debit; part of the idempotency key. */
	start: Date;
	/** The cursor after the debit, at most the first UTC midnight after `start`. */
	end: Date;
	/** Billed compute minutes, `end - start` rounded up to a whole minute. */
	minutes: number;
	/** True when the window reaches the close time: the cursor then moves to null. */
	closes: boolean;
};

/**
 * The next window to bill from `cursor`, or null when the UTC day of a
 * running backend is not complete at `now`. The end is a pure function of
 * the cursor, so a repeat run gets the same window and the same key.
 */
export function nextHostingWindow(
	cursor: Date,
	/** From `hostingCloseTime`; null while the backend runs. */
	closeTime: Date | null,
	now: Date,
): BackendHostingWindow | null {
	const dayEnd = new Date((Math.floor(cursor.getTime() / DAY_MS) + 1) * DAY_MS);
	let end: Date;
	let closes: boolean;
	if (closeTime === null) {
		// A running backend pays whole UTC days only.
		if (dayEnd.getTime() > now.getTime()) {
			return null;
		}
		end = dayEnd;
		closes = false;
	} else {
		// A close time before the cursor gives an empty window that clears the cursor.
		end = new Date(
			Math.min(
				dayEnd.getTime(),
				Math.max(closeTime.getTime(), cursor.getTime()),
			),
		);
		closes = closeTime.getTime() <= dayEnd.getTime();
	}
	return {
		start: cursor,
		end,
		minutes: Math.ceil((end.getTime() - cursor.getTime()) / MINUTE_MS),
		closes,
	};
}

/** The usage of one window besides compute. Null means the meter did not read the value. */
export type BackendHostingUsage = {
	/** Bytes of the database plus the Storage objects. */
	storageBytes: number | null;
	/** Edge Function invocations in the window, from the logs count. */
	functionCalls: number | null;
	/** Auth users of the month that no earlier event billed, from `newAuthUsers`. */
	newAuthUsers: number | null;
};

/** The cost lines of one window, in USD micros (1 USD = 1_000_000). */
export type BackendHostingCost = {
	computeUsdMicros: number;
	storageUsdMicros: number;
	functionsUsdMicros: number;
	authUsdMicros: number;
	/** Sum of the four lines: the vendor cost of the window. */
	totalUsdMicros: number;
};

/**
 * The vendor cost of one window at the Supabase rate card. A usage value
 * that is null costs 0. `minutes` and `storageBytes` must be whole numbers:
 * BigInt throws a RangeError on a fraction.
 */
export function hostingCostUsdMicros(
	minutes: number,
	usage: BackendHostingUsage,
): BackendHostingCost {
	const computeUsdMicros = minutes * BACKEND_COMPUTE_USD_MICROS_PER_MINUTE;
	// Prorates the GB-month price by minute: 1 GB = 10^9 bytes, and a 30-day
	// month has 43_200 minutes. BigInt keeps the product exact; it rounds up.
	const storageDenominator = 1_000_000_000n * 43_200n;
	const storageUsdMicros = Number(
		(BigInt(usage.storageBytes ?? 0) *
			BigInt(BACKEND_STORAGE_USD_MICROS_PER_GB_MONTH) *
			BigInt(minutes) +
			storageDenominator -
			1n) /
			storageDenominator,
	);
	const functionsUsdMicros =
		(usage.functionCalls ?? 0) * BACKEND_FUNCTION_CALL_USD_MICROS;
	const authUsdMicros =
		(usage.newAuthUsers ?? 0) * BACKEND_AUTH_USER_USD_MICROS;
	return {
		computeUsdMicros,
		storageUsdMicros,
		functionsUsdMicros,
		authUsdMicros,
		totalUsdMicros:
			computeUsdMicros + storageUsdMicros + functionsUsdMicros + authUsdMicros,
	};
}

/**
 * The auth users of `month` that no earlier event billed. Supabase bills a
 * monthly active user once per month, so the meter bills the month-to-date
 * delta. A lower read than the billed count gives 0. A row with no billed
 * month gives 0, and the meter stores the read as the baseline.
 */
export function newAuthUsers(
	/** `app_backends.mau_month` and `mau_billed` of the row. */
	billed: { mauMonth: string | null; mauBilled: number },
	/** The UTC month `yyyy-mm` of the read. */
	month: string,
	/** Auth users of `month` that the usage SQL counted. */
	monthToDateUsers: number,
): number {
	// Migration 0106 leaves `mau_month` null. The users of that month signed in
	// before go-live, and no debit covers time before go-live (D17).
	// LIMIT: a new backend does not pay for its users before its first sweep, at most one day. Upgrade: set mau_month in markActive.
	if (billed.mauMonth === null) {
		return 0;
	}
	const alreadyBilled = billed.mauMonth === month ? billed.mauBilled : 0;
	return Math.max(0, monthToDateUsers - alreadyBilled);
}

/**
 * Idempotency key of the `backend_hosting` usage event of one window. The
 * unique index on `ai_usage_events` makes a second debit of the window a no-op.
 */
export function backendHostingKey(ref: string, windowStart: Date): string {
	return `backend-hosting:${ref}:${windowStart.toISOString()}`;
}
