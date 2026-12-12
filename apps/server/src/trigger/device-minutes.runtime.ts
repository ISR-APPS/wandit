/**
 * Device-minutes runtime (WANDIT-196): bills the ended Appetize device
 * sessions. `device-minutes.task.ts` calls it every 5 minutes through
 * `createDeviceMinutesRuntime`; the spec calls `runDeviceMinutes` with
 * fakes. It reads the session times from Appetize. It settles the credit
 * hold of each session through metering, with the Appetize cost as evidence.
 * A row with no hold still records a zero-credit `mobile_preview` event.
 */
import {
	APPETIZE_USD_MICROS_PER_MINUTE,
	DEVICE_MINUTE_CENTI_CREDITS,
} from "@wandit/contracts";
import type { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import {
	APPETIZE_LOG_WAIT_MS,
	billableMinutes,
	DEVICE_SESSION_GRACE_MS,
	DEVICE_SESSION_TIME_LIMIT_SECONDS,
	deviceSessionHoldKey,
} from "../modules/app-builder/domain/device-minutes";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import { AppetizeClient } from "../modules/app-builder/infrastructure/appetize/appetize.client";
import {
	type DeviceSessionRow,
	DeviceSessionsRepository,
} from "../modules/app-builder/infrastructure/persistence/device-sessions.repository";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import type { ProviderCallEvidenceInput } from "../modules/metering/domain/provider-call-evidence";

import { createTriggerMetering } from "./metering.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

/** Rows per run: 100 Appetize reads fit the 240 s task budget. */
export const DEVICE_MINUTES_BATCH_LIMIT = 100;

const TIME_LIMIT_MS = DEVICE_SESSION_TIME_LIMIT_SECONDS * 1000;

/** The slice of the run the spec fakes. */
export type DeviceMinutesDeps = {
	sessions: Pick<DeviceSessionsRepository, "listUnbilled" | "markBilled">;
	/** Null when `APPETIZE_API_TOKEN` is unset: every row then waits. */
	appetize: Pick<AppetizeClient, "getSession"> | null;
	metering: Pick<
		MeteringService,
		| "captureProviderCallEvidence"
		| "findByIdempotencyKeyAnyPayer"
		| "recordFreeUsage"
		| "refund"
		| "settle"
	>;
	/** `Sentry.logger` in production; every field value is a string. */
	logger: SandboxLogger;
	/** Clock injection for specs; production reads `new Date()`. */
	now?: () => Date;
};

/** The measure of one row, or `wait` when Appetize has no closed log yet. */
type Measure =
	| { kind: "wait" }
	| {
			kind: "bill";
			minutes: number;
			/** End of the session; the row keeps the first end time it has. */
			closedAt: Date;
			/** `contract_rate` for Appetize times, `estimated` for the own clock. */
			costStatus: "contract_rate" | "estimated";
			costSource: "appetize_session_log" | "wandit_session_clock";
	  };

/**
 * Bills one page of unbilled rows, oldest first: it settles the hold of each
 * session at DEVICE_MINUTE_CENTI_CREDITS per minute. The queue runs one task at a time.
 * Every write is keyed on the row, so a repeat run bills nothing twice.
 */
export async function runDeviceMinutes(deps: DeviceMinutesDeps): Promise<{
	billed: number;
	failed: number;
	scanned: number;
	waiting: number;
}> {
	const { appetize } = deps;
	if (appetize === null) {
		deps.logger.warn("device-minutes.appetize-token-missing", {});
		return { billed: 0, failed: 0, scanned: 0, waiting: 0 };
	}
	const now = deps.now?.() ?? new Date();
	const rows = await deps.sessions.listUnbilled(
		new Date(now.getTime() - TIME_LIMIT_MS - DEVICE_SESSION_GRACE_MS),
		DEVICE_MINUTES_BATCH_LIMIT,
	);
	let billed = 0;
	let failed = 0;
	let waiting = 0;
	for (const row of rows) {
		try {
			const measure = await measureRow(row, appetize, now, deps.logger);
			if (measure.kind === "wait") {
				waiting += 1;
				continue;
			}
			await chargeRow(row, measure, deps);
			await deps.sessions.markBilled(row.id, measure.minutes, measure.closedAt);
			billed += 1;
		} catch (error) {
			// One bad row must not stop the page; the next run tries it again.
			deps.logger.error("device-minutes.bill-failed", {
				deviceSessionId: row.id,
				error: getErrorMessage(error),
			});
			failed += 1;
		}
	}
	return { billed, failed, scanned: rows.length, waiting };
}

/**
 * Closes the credit side of one measured row. Each write is keyed on the row.
 * A hold settles once, and a repeat of the evidence or the free event is a no-op.
 */
async function chargeRow(
	row: DeviceSessionRow,
	measure: Extract<Measure, { kind: "bill" }>,
	deps: DeviceMinutesDeps,
): Promise<void> {
	const { minutes } = measure;
	const costUsdMicros = minutes * APPETIZE_USD_MICROS_PER_MINUTE;
	const evidence = {
		chargedUsdMicros: costUsdMicros,
		costSource: measure.costSource,
		costStatus: measure.costStatus,
		// The user pays the minute price, not this cost row.
		customerBillable: false,
		idempotencyKey: `appetize:${row.id}`,
		providerRequestId: row.appetizeSessionToken,
		rateUsdMicrosPerUnit: APPETIZE_USD_MICROS_PER_MINUTE,
		transport: "appetize",
		unitKind: "device_minute",
		units: minutes,
	} satisfies ProviderCallEvidenceInput;
	const hold = await deps.metering.findByIdempotencyKeyAnyPayer(
		deviceSessionHoldKey(row.id),
	);
	// No hold: billing was off at start, or the row is older than the hold.
	if (hold === null) {
		// Evidence needs at least one unit; a zero-minute row only closes.
		if (minutes > 0) {
			await deps.metering.recordFreeUsage(
				"mobile_preview",
				{
					actorUserId: row.userId,
					organizationId: row.organizationId,
					payerUserId: row.payerUserId,
				},
				{
					attemptRef: row.id,
					evidence,
					idempotencyKey: deviceSessionHoldKey(row.id),
					projectId: row.projectId,
				},
			);
		}
		return;
	}
	if (hold.status === "reserved") {
		if (minutes === 0) {
			await deps.metering.refund(hold.id, "mobile_preview_no_minutes");
			return;
		}
		await deps.metering.captureProviderCallEvidence(hold.id, evidence);
		await deps.metering.settle(hold.id, {
			costUsdMicros,
			finalCredits: minutes * DEVICE_MINUTE_CENTI_CREDITS,
			pricing: "direct",
			pricingSnapshot: {
				creditsPerUnit: DEVICE_MINUTE_CENTI_CREDITS,
				mode: "fixed",
				operation: "mobile_preview",
				source: "operation_registry",
				unit: "minute",
				units: minutes,
			},
			provider: "appetize",
			rawUsage: {
				appetizeSessionToken: row.appetizeSessionToken,
				costSource: measure.costSource,
			},
		});
		return;
	}
	// The lease ended and the stale-hold sweep gave the hold back. The platform paid these minutes.
	// The row still closes, so the task does not loop on it.
	if (hold.status === "refunded" && minutes > 0) {
		await deps.metering.captureProviderCallEvidence(hold.id, evidence);
		deps.logger.error("device-minutes.hold-refunded", {
			deviceSessionId: row.id,
		});
	}
	// Any other state (settled, reconciled, reconcile_failed): an earlier run billed the hold.
}

/**
 * Appetize times when the log is closed. The own clock (start to the end
 * call, capped at the time limit) when the browser sent no token, or when
 * Appetize gives no closed log after one hour. The browser sends no token
 * when no Appetize session started, or after a reload.
 */
async function measureRow(
	row: DeviceSessionRow,
	appetize: Pick<AppetizeClient, "getSession">,
	now: Date,
	logger: SandboxLogger,
): Promise<Measure> {
	const ownEnd = new Date(
		Math.min(
			row.endedAt?.getTime() ?? Number.POSITIVE_INFINITY,
			row.startedAt.getTime() + TIME_LIMIT_MS,
		),
	);
	const ownClock: Measure = {
		closedAt: ownEnd,
		costSource: "wandit_session_clock",
		costStatus: "estimated",
		kind: "bill",
		minutes: billableMinutes(row.startedAt, ownEnd),
	};
	// The bill trusts the token and the end call of the browser. The public key
	// alone opens an Appetize session, so a row check cannot stop a client that cheats.
	if (row.appetizeSessionToken === null) {
		return ownClock;
	}
	const isLogWaitOver =
		now.getTime() - ownEnd.getTime() >= APPETIZE_LOG_WAIT_MS;
	const session = await appetize
		.getSession(
			row.appetizeSessionToken,
			// The UTC day of the start; Appetize searches from it to today.
			row.startedAt.toISOString().slice(0, 10),
		)
		.catch((error: unknown) => {
			// After the wait, a failed read bills the own clock. A longer wait lets the sweep refund the hold, and the minutes become free.
			if (!isLogWaitOver) {
				throw error;
			}
			logger.warn("device-minutes.appetize-read-failed", {
				deviceSessionId: row.id,
				error: getErrorMessage(error),
			});
			return null;
		});
	if (session?.startTime && session.closeTime) {
		const closedAt = new Date(session.closeTime);
		return {
			closedAt,
			costSource: "appetize_session_log",
			costStatus: "contract_rate",
			kind: "bill",
			minutes: billableMinutes(new Date(session.startTime), closedAt),
		};
	}
	if (!isLogWaitOver) {
		return { kind: "wait" };
	}
	logger.warn("device-minutes.appetize-log-missing", {
		deviceSessionId: row.id,
	});
	return ownClock;
}

/** Composes the repository, the Appetize client, and metering for the Trigger worker. */
export function createDeviceMinutesRuntime(db: TriggerDatabase) {
	const token = env.APPETIZE_API_TOKEN;
	return {
		run: () =>
			runDeviceMinutes({
				appetize: token === undefined ? null : new AppetizeClient({ token }),
				logger: Sentry.logger,
				metering: createTriggerMetering(db),
				sessions: new DeviceSessionsRepository(db),
			}),
	};
}
