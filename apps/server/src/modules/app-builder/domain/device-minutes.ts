/**
 * Rules of the Appetize device minutes (WANDIT-196): the session limits,
 * the monthly minute cap of a paid owner, the credit hold of one session,
 * the Appetize device of each platform, and the minute math.
 * `DeviceSessionsService` and the `device-minutes` runtime read it. Pure constants and math; no I/O.
 */
import {
	DEVICE_MINUTE_CENTI_CREDITS,
	type DevicePlatform,
} from "@wandit/contracts";

import type { CreditOwner } from "../../credits/domain/credit-owner";

/**
 * Longest device session in seconds: 15 minutes, the life of a preview
 * token. The upload script writes it as the Appetize `timeLimit` of both apps.
 */
export const DEVICE_SESSION_TIME_LIMIT_SECONDS = 900;

/** Idle seconds before Appetize ends a session. The upload script writes it as `timeout`. */
export const DEVICE_SESSION_IDLE_TIMEOUT_SECONDS = 120;

/**
 * Two minutes after the time limit, Appetize has ended the session for
 * sure. The user lock expires then, and the minutes task bills a row that
 * the browser never ended.
 */
export const DEVICE_SESSION_GRACE_MS = 2 * 60_000;

/** Life of the one-session-per-user lock: the time limit plus the grace. */
export const DEVICE_SESSION_LOCK_TTL_MS =
	DEVICE_SESSION_TIME_LIMIT_SECONDS * 1000 + DEVICE_SESSION_GRACE_MS;

/**
 * An Appetize session log can land late. After one hour, the minutes task
 * bills a row whose token Appetize does not list as closed from its own clock.
 */
export const APPETIZE_LOG_WAIT_MS = 60 * 60_000;

/** Credit hold of one session, in centi-credits: the full 15 minute time limit, 1080 cc. */
export const DEVICE_SESSION_HOLD_CREDITS =
	(DEVICE_SESSION_TIME_LIMIT_SECONDS / 60) * DEVICE_MINUTE_CENTI_CREDITS;

/**
 * Execution lease of the session hold: 92 minutes. The task settles after the
 * time limit, the grace, and at most one hour of wait for the log.
 * The last 15 minutes cover the 5 minute task period and one failed run.
 */
export const DEVICE_SESSION_HOLD_LEASE_MS =
	DEVICE_SESSION_LOCK_TTL_MS + APPETIZE_LOG_WAIT_MS + 15 * 60_000;

/**
 * Idempotency key of the credit hold of one session. The start route reserves the hold with it.
 * The minutes task settles or refunds the same hold, or records a free event with it when no hold exists.
 */
export function deviceSessionHoldKey(deviceSessionId: string): string {
	return `mobile-preview:${deviceSessionId}`;
}

/**
 * Most device minutes of a paid owner in one UTC calendar month, by pool kind
 * (spec section 6). Each minute costs DEVICE_MINUTE_CENTI_CREDITS. A free owner gets none.
 */
export const DEVICE_MINUTES_PER_PAID_OWNER = Object.freeze({
	user: 60,
	org: 180,
} satisfies Record<CreditOwner["type"], number>);

/** Monthly cap of device minutes of the pool of `owner`; `isPaidOwner` comes from `PaidOwnerRepository`. */
export function deviceMinutesPerMonth(
	isPaidOwner: boolean,
	owner: CreditOwner,
): number {
	return isPaidOwner ? DEVICE_MINUTES_PER_PAID_OWNER[owner.type] : 0;
}

/**
 * Appetize device and OS of each platform. The top bar labels the frames
 * "iPhone 15 · iOS 17" and "Pixel 8 · Android 14". The Expo Go 57 simulator
 * build runs only on Appetize iOS 17.2, 18.2, and 26.0.
 */
export const APPETIZE_DEVICES: Readonly<
	Record<DevicePlatform, { device: string; osVersion: string }>
> = Object.freeze({
	ios: { device: "iphone15pro", osVersion: "17.2" },
	android: { device: "pixel8", osVersion: "14.0" },
});

/**
 * Billed minutes of one Appetize session: the started minutes, rounded up.
 * A close before the start (bad vendor data) bills 0.
 */
export function billableMinutes(startTime: Date, closeTime: Date): number {
	const elapsedMs = closeTime.getTime() - startTime.getTime();
	return elapsedMs <= 0 ? 0 : Math.ceil(elapsedMs / 60_000);
}

/** Minutes the payer can still use this month; never below 0. `monthlyMinutes` comes from `deviceMinutesPerMonth`. */
export function deviceMinutesLeft(
	monthlyMinutes: number,
	usedMinutes: number,
): number {
	return Math.max(monthlyMinutes - usedMinutes, 0);
}
