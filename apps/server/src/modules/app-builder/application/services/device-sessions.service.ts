/**
 * Starts and ends the Appetize device sessions of the V2 mobile preview
 * (WANDIT-196). `DeviceSessionsController` calls it. It checks the project,
 * the month minutes of the payer, and the one-session-per-user lock. Then
 * it mints a phone link through `PreviewTokenService` and the preview Worker.
 * It holds the credits of the full session through `MeteringService`; the `device-minutes` task settles them.
 */
import { randomUUID } from "node:crypto";

import {
	ConflictException,
	HttpException,
	HttpStatus,
	Inject,
	Injectable,
	Logger,
	NotFoundException,
} from "@nestjs/common";
import {
	APPETIZE_USD_MICROS_PER_MINUTE,
	type DevicePlatform,
	type StartDeviceSessionResponse,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";

import { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import {
	subjectPayer,
	subjectPayerUserId,
} from "../../../credits/domain/credit-owner";
import { MeteringService } from "../../../metering/application/services/metering.service";
import {
	meteringSubjectFrom,
	type ProjectScope,
} from "../../../projects/domain/project-scope";
import {
	APPETIZE_DEVICES,
	DEVICE_SESSION_HOLD_CREDITS,
	DEVICE_SESSION_HOLD_LEASE_MS,
	DEVICE_SESSION_LOCK_TTL_MS,
	DEVICE_SESSION_TIME_LIMIT_SECONDS,
	deviceMinutesLeft,
	deviceMinutesPerMonth,
	deviceSessionHoldKey,
} from "../../domain/device-minutes";
import {
	DEVICE_SESSION_LOCK,
	type DeviceSessionLock,
} from "../../domain/ports/device-session-lock";
import { monthStartUtc } from "../../domain/turn-caps";
import {
	requireV2Env,
	V2_ENV,
	type V2EnvSource,
} from "../../infrastructure/env/v2-env";
import { AppCommitsRepository } from "../../infrastructure/persistence/app-commits.repository";
import { isUniqueViolation } from "../../infrastructure/persistence/builder-turns.repository";
import { DeviceSessionsRepository } from "../../infrastructure/persistence/device-sessions.repository";
import { PreviewProxyClient } from "../../infrastructure/preview-proxy/preview-proxy.client";
import { TEMPLATE_PROFILES } from "../../infrastructure/sandbox/template-profiles";
import { PreviewTokenService } from "./preview-token.service";

/** Expo Go launch params: both skip the Expo Go onboarding, like Expo Snack. */
const EXPO_GO_LAUNCH_PARAMS = {
	EXDevMenuDisableAutoLaunch: true,
	EXKernelDisableNuxDefaultsKey: true,
} as const;

/** 402 `DEVICE_MINUTES_EXHAUSTED`: the payer has no device minute left this month. */
function minutesExhausted(): HttpException {
	return new HttpException(
		{
			code: "DEVICE_MINUTES_EXHAUSTED",
			message: "No device minutes are left this month",
		},
		HttpStatus.PAYMENT_REQUIRED,
	);
}

/** Application service behind the two device-session routes. */
@Injectable()
export class DeviceSessionsService {
	private readonly logger = new Logger(DeviceSessionsService.name);

	constructor(
		// The Pick types keep each seam at the methods the service needs.
		// A spec passes plain fakes. Nest still injects by the class token.
		@Inject(AppCommitsRepository)
		private readonly appCommits: Pick<
			AppCommitsRepository,
			"findScopedProject"
		>,
		@Inject(DeviceSessionsRepository)
		private readonly sessions: Pick<
			DeviceSessionsRepository,
			"insertOpenWithinAllowance" | "findStartedBy" | "end" | "usedMinutesSince"
		>,
		@Inject(DEVICE_SESSION_LOCK)
		private readonly lock: DeviceSessionLock,
		@Inject(PreviewTokenService)
		private readonly previewTokens: Pick<PreviewTokenService, "mint">,
		@Inject(PreviewProxyClient)
		private readonly previewProxy: Pick<
			PreviewProxyClient,
			"mintPhoneLink" | "isMetroRunning"
		>,
		/** Decides if the payer is a paid owner; that decides the month minutes. */
		@Inject(PaidOwnerRepository)
		private readonly paidOwners: Pick<PaidOwnerRepository, "isPaidOwner">,
		/** Holds the credits of one session at start, and refunds them when the start fails. */
		@Inject(MeteringService)
		private readonly metering: Pick<
			MeteringService,
			"acquireExecutionLease" | "refund" | "reserve"
		>,
		@Inject(V2_ENV)
		private readonly v2Env: V2EnvSource,
	) {}

	/**
	 * Starts one device session, holds its credits, and answers the Appetize client config.
	 * 404 for a project that is missing, out of scope, or not a V2 mobile
	 * app. 402 `DEVICE_MINUTES_EXHAUSTED`, 402 insufficient credits, 409 `DEVICE_SESSION_OPEN`,
	 * 409 `SANDBOX_NOT_RUNNING`, and 409 `METRO_NOT_READY` refuse the start.
	 */
	async start(
		scope: ProjectScope,
		projectId: string,
		platform: DevicePlatform,
	): Promise<StartDeviceSessionResponse> {
		const pid = projectId.toLowerCase();
		const project = await this.appCommits.findScopedProject(scope, pid);
		// Only a V2 mobile project runs Expo Go; any other project is a 404.
		if (
			project?.engine !== "v2_app" ||
			project.framework !== TEMPLATE_PROFILES.mobile.framework
		) {
			throw new NotFoundException();
		}
		const publicKey = requireV2Env(
			platform === "ios"
				? "APPETIZE_IOS_PUBLIC_KEY"
				: "APPETIZE_ANDROID_PUBLIC_KEY",
			this.v2Env,
		);

		// Product rule (spec section 6): a paid owner can use device minutes up to a monthly cap, a free owner none.
		// Each minute costs credits. The cap belongs to the payer, the owner of the pool.
		// This read only fails fast; the insert checks again under the payer lock.
		// Each session holds its full time limit in credits, so parallel sessions of one pool cannot run unpaid.
		const now = new Date();
		const subject = meteringSubjectFrom(scope);
		const payer = subjectPayer(subject);
		const monthlyMinutes = deviceMinutesPerMonth(
			await this.paidOwners.isPaidOwner(payer),
			payer,
		);
		const usedMinutes = await this.sessions.usedMinutesSince(
			payer,
			monthStartUtc(now),
			now,
		);
		if (deviceMinutesLeft(monthlyMinutes, usedMinutes) <= 0) {
			throw minutesExhausted();
		}

		const deviceSessionId = randomUUID();
		// Appetize bills each device minute, so one user runs one device at a time.
		const locked = await this.lock.acquire(
			scope.actorUserId,
			deviceSessionId,
			DEVICE_SESSION_LOCK_TTL_MS,
		);
		if (!locked) {
			throw new ConflictException({
				code: "DEVICE_SESSION_OPEN",
				message: "A device session is already open",
			});
		}
		// Id of the credit hold of this session; null before the reserve and when billing is off.
		let holdEventId: string | null = null;
		try {
			// The phone link lives 60 minutes, longer than the 15-minute session.
			const token = await this.previewTokens.mint(scope, pid, {
				client: "phone",
			});
			const link = await this.previewProxy.mintPhoneLink(
				token.previewUrl,
				token.token,
			);
			if (!(await this.previewProxy.isMetroRunning(link.expoUrl))) {
				throw new ConflictException({
					code: "METRO_NOT_READY",
					message: "The app server is not ready yet",
				});
			}
			// GENERATION_BILLING_MODE=off is the local dev bypass: no hold.
			// InsufficientCreditsError passes through unchanged (402).
			if (env.GENERATION_BILLING_MODE !== "off") {
				const hold = await this.metering.reserve("mobile_preview", subject, {
					attemptRef: deviceSessionId,
					credits: DEVICE_SESSION_HOLD_CREDITS,
					// The time limit converts from seconds to minutes.
					estimatedCostUsdMicros:
						(DEVICE_SESSION_TIME_LIMIT_SECONDS / 60) *
						APPETIZE_USD_MICROS_PER_MINUTE,
					idempotencyKey: deviceSessionHoldKey(deviceSessionId),
					projectId: pid,
					provider: "appetize",
				});
				holdEventId = hold.id;
				// Lock: the lease keeps the 40 minute stale-hold sweep away until the minutes task settles.
				// The session id is the token, because the lease column is a uuid.
				// The lease comes before the insert, so a failed lease leaves no open row.
				const leased = await this.metering.acquireExecutionLease(
					hold.id,
					deviceSessionId,
					DEVICE_SESSION_HOLD_LEASE_MS,
				);
				if (leased === null) {
					throw new Error(`Device session hold ${hold.id} got no lease`);
				}
			}
			const inserted = await this.sessions.insertOpenWithinAllowance(
				{
					id: deviceSessionId,
					organizationId: project.organizationId,
					// The minutes runtime bills this pool, and the allowance counts it.
					payerUserId: subjectPayerUserId(subject),
					platform,
					projectId: pid,
					// The actor: end and the per-person lock read this column.
					userId: scope.actorUserId,
				},
				payer,
				monthlyMinutes,
				monthStartUtc(now),
			);
			// Another member of the pool took the last minute after the first read.
			if (inserted === null) {
				throw minutesExhausted();
			}
			return {
				deviceSessionId,
				...APPETIZE_DEVICES[platform],
				launchUrl: link.expoUrl,
				params: EXPO_GO_LAUNCH_PARAMS,
				publicKey,
				timeLimitSeconds: DEVICE_SESSION_TIME_LIMIT_SECONDS,
			};
		} catch (error) {
			// No row exists, so the lock must not block the user until it expires.
			await this.lock
				.release(scope.actorUserId, deviceSessionId)
				.catch((releaseError: unknown) => {
					this.logger.error("device-session.lock-release-failed", {
						deviceSessionId,
						error: getErrorMessage(releaseError),
					});
				});
			// No session runs, so the payer owes nothing. After the lease ends, the stale-hold sweep refunds a hold that this refund misses.
			if (holdEventId !== null) {
				await this.metering
					.refund(holdEventId, "mobile_preview_start_failed")
					.catch((refundError: unknown) => {
						this.logger.error("device-session.hold-refund-failed", {
							deviceSessionId,
							error: getErrorMessage(refundError),
						});
					});
			}
			throw error;
		}
	}

	/**
	 * Ends a device session of the caller, stores its Appetize token, and
	 * frees the user lock. A repeat is a no-op. 404 for a row of another user
	 * or project; 409 `APPETIZE_SESSION_TAKEN` when another row holds the token.
	 */
	async end(
		scope: ProjectScope,
		projectId: string,
		deviceSessionId: string,
		appetizeSessionToken: string | undefined,
	): Promise<{ ended: true }> {
		const row = await this.sessions.findStartedBy(
			deviceSessionId,
			scope.actorUserId,
			projectId.toLowerCase(),
		);
		if (row === null) {
			throw new NotFoundException();
		}
		try {
			await this.sessions.end(row.id, appetizeSessionToken ?? null, new Date());
		} catch (error) {
			// The unique index keeps one row per Appetize session: one bill per session.
			if (isUniqueViolation(error)) {
				throw new ConflictException({
					code: "APPETIZE_SESSION_TAKEN",
					message: "Another device session holds this Appetize session",
				});
			}
			throw error;
		}
		await this.lock.release(scope.actorUserId, row.id);
		return { ended: true };
	}
}
