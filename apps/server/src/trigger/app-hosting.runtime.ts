/**
 * App-hosting runtime: bills each live V2 app one `app_hosting` debit per
 * UTC day at the Cloudflare cost + 20 percent (founder rule F2). It starts the
 * grace period of a payer with no credits, suspends the app when the grace
 * ends, and queues the `credit-recovery` task of a payer with credits again.
 * That task wakes the backend, then lifts the suspension. `app-hosting.task.ts`
 * calls it every hour; the spec calls `runAppHosting` with fakes.
 */
import {
	type AppHostingReceipt,
	appWorkerName,
	uuidSchema,
	VENDOR_MARKUP_PERCENT,
} from "@wandit/contracts";
import type { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import {
	PublicationSuspensionService,
	r2DesktopReleaseObjects,
} from "../modules/admin/application/services/publication-suspension.service";
import { AdminRepository } from "../modules/admin/infrastructure/persistence/admin.repository";
import { AuditEventsService } from "../modules/app-builder/application/services/audit-events.service";
import {
	type AppHostingDayUsage,
	appHostingDayCost,
	appHostingKey,
	type BillableDay,
	billableDays,
	hostingPaymentAction,
} from "../modules/app-builder/domain/app-hosting";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import {
	type WorkersAnalyticsClient,
	workersAnalyticsClientFromEnv,
} from "../modules/app-builder/infrastructure/cloudflare/workers-analytics.client";
import {
	AppHostingRepository,
	type HostingOwner,
	type LiveAppRow,
} from "../modules/app-builder/infrastructure/persistence/app-hosting.repository";
import { AuditEventsRepository } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { DesktopBuildsRepository } from "../modules/app-builder/infrastructure/persistence/desktop-builds.repository";
import { CreditsService } from "../modules/credits/application/services/credits.service";
import {
	type CreditOwner,
	creditOwnerKey,
	ownerFromIds,
} from "../modules/credits/domain/credit-owner";
import { CreditsRepository } from "../modules/credits/infrastructure/persistence/credits.repository";
import { CreditRecoveryDispatcher } from "../modules/credits/infrastructure/trigger/credit-recovery-dispatcher.service";
import { DomainRoutingService } from "../modules/domains/infrastructure/cloudflare/domain-routing.service";
import { DomainsRepository } from "../modules/domains/infrastructure/persistence/domains.repository";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import { createTriggerMetering } from "./metering.runtime";
import { NAMESPACE_OF_ENVIRONMENT } from "./w4p-orphan-sweep.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

/** The slice of the meter that the spec fakes. `createAppHostingRuntime` wires the real ones. */
export type AppHostingDeps = {
	/** The GraphQL usage client; null when a Cloudflare analytics env value is unset. */
	analytics: Pick<WorkersAnalyticsClient, "listScriptUsage"> | null;
	/** Live apps, the owners of usage rows, the grace column, and the apps that the meter suspended. */
	hosting: Pick<
		AppHostingRepository,
		| "listLiveApps"
		| "findOwners"
		| "setUnpaidSince"
		| "listBillingSuspended"
		| "listCreditPausedLiveApps"
	>;
	/** Writes the daily debit and finds the days that already have one. */
	metering: Pick<MeteringService, "recordPostpaidUsage" | "findChargesByKeys">;
	/** Reads the settled balance of a payer, in centi-credits. */
	credits: Pick<CreditsService, "getSettledBalance">;
	/** Stops an app with reason `billing`. */
	suspension: Pick<PublicationSuspensionService, "suspendForBilling">;
	/** Queues the `credit-recovery` task of a payer with credits; it never throws. */
	recovery: Pick<CreditRecoveryDispatcher, "dispatchIfFunded">;
	/** `Sentry.logger` in production; every field value is a string. */
	logger: SandboxLogger;
	/** `ctx.environment.type` of the run: PRODUCTION, STAGING, PREVIEW, or DEVELOPMENT. */
	environmentType: string;
	/** `CLOUDFLARE_W4P_NAMESPACE` of the run; undefined when unset. */
	namespace: string | undefined;
	/** The clock of the billed days and of the grace period. */
	now: () => Date;
};

/** Outcome of one hourly run. */
export type AppHostingResult = {
	/**
	 * Why the run did nothing: "environment" outside PRODUCTION and STAGING,
	 * or when the namespace is not the one of that environment;
	 * "unconfigured" without the Cloudflare env values. Null when it ran.
	 */
	skipped: "environment" | "unconfigured" | null;
	/** Project-days that this run debited. A replayed key does not count. */
	billed: number;
	/** Projects whose debit, lift, or payment step threw. The next hour tries them again. */
	failed: number;
	/** Usage rows whose script name is not `app-<uuid>`. They debit nothing. */
	ignoredScripts: number;
	/** Usage rows of a project id with no `projects` row. They debit nothing. */
	orphanUsage: number;
	/** Days whose usage read failed. Nothing of such a day is billed; the next hour reads it again. */
	daysFailed: number;
	/** Apps whose grace period started in this run. */
	graceStarted: number;
	/** Apps that this run suspended with reason `billing`. */
	suspended: number;
	/** Payers with a billing stop or a credit-paused live app whose recovery this run asked for. The dispatcher starts a run only when the payer has credits. */
	recoveryChecks: number;
};

/** One project to bill for one day: its payer and the usage that `appHostingDayCost` prices. */
type DayCandidate = AppHostingDayUsage & {
	projectId: string;
	owner: HostingOwner;
};

/**
 * Lifts the paid billing suspensions, bills every billable UTC day that has
 * no debit yet, then applies the payment rule to each live app. It runs only
 * in PRODUCTION and STAGING, on the namespace of that environment. A failed
 * day or a failed project logs and the run continues.
 */
export async function runAppHosting(
	deps: AppHostingDeps,
): Promise<AppHostingResult> {
	const result: AppHostingResult = {
		billed: 0,
		daysFailed: 0,
		failed: 0,
		graceStarted: 0,
		ignoredScripts: 0,
		orphanUsage: 0,
		recoveryChecks: 0,
		skipped: null,
		suspended: 0,
	};
	const expectedNamespace = NAMESPACE_OF_ENVIRONMENT[deps.environmentType];
	if (expectedNamespace === undefined) {
		deps.logger.info("hosting.environment-skipped", {
			environmentType: deps.environmentType,
		});
		return { ...result, skipped: "environment" };
	}
	// Security check: the account is the same in both environments, so the
	// namespace name is the only wall between staging and production billing.
	if (deps.namespace !== undefined && deps.namespace !== expectedNamespace) {
		deps.logger.warn("hosting.namespace-mismatch", {
			environmentType: deps.environmentType,
			namespace: deps.namespace,
		});
		return { ...result, skipped: "environment" };
	}
	if (deps.analytics === null || deps.namespace === undefined) {
		deps.logger.error("hosting.unconfigured", {});
		return { ...result, skipped: "unconfigured" };
	}

	const now = deps.now();
	await recoverPaidSuspensions(deps, now, result);

	// A suspended app pays no fixed fee (D10). The recovery run lifts it, and the next hour bills it again.
	const live = new Map(
		(await deps.hosting.listLiveApps()).map((app) => [app.projectId, app]),
	);
	const days = billableDays(now);
	// Centi-credits of the newest billed day per project. The payment rule reads it.
	const lastDayCredits = new Map<string, number>();
	for (const billableDay of days) {
		try {
			await billDay({
				analytics: deps.analytics,
				billableDay,
				deps,
				// The newest day is the last one: `billableDays` answers oldest first.
				lastDayCredits: billableDay === days.at(-1) ? lastDayCredits : null,
				live,
				namespace: deps.namespace,
				result,
			});
		} catch (error) {
			// Fail closed: a day that the task cannot read gets no debit, never a debit of 0 usage.
			result.daysFailed += 1;
			deps.logger.error("hosting.day-failed", {
				day: billableDay.day,
				error: getErrorMessage(error),
			});
		}
	}

	// Before the first billed day, hosting is free (D15), so no app owes anything.
	if (days.length > 0) {
		await applyPaymentRule(deps, live, lastDayCredits, now, result);
	}
	return result;
}

/**
 * Asks for the recovery of each payer whose app the meter suspended, or whose live app
 * has a credit-paused backend. It covers a lost dispatch at the top-up. The recovery run
 * wakes the backend before it lifts the app, so the site never serves while its backend sleeps.
 */
async function recoverPaidSuspensions(
	deps: AppHostingDeps,
	now: Date,
	result: AppHostingResult,
): Promise<void> {
	// One dispatch per payer: an org can own many suspended apps, and one recovery run handles them all.
	const payers = new Map<string, CreditOwner>();
	for (const row of [
		...(await deps.hosting.listBillingSuspended()),
		...(await deps.hosting.listCreditPausedLiveApps()),
	]) {
		const payer = ownerFromIds(row.userId, row.organizationId);
		payers.set(creditOwnerKey(payer), payer);
	}
	// The UTC hour, `YYYY-MM-DDTHH`, is the cause: each hour can start one new run per payer.
	const hour = now.toISOString().slice(0, 13);
	for (const payer of payers.values()) {
		await deps.recovery.dispatchIfFunded(payer, `app-hosting:${hour}`);
		result.recoveryChecks += 1;
	}
}

/**
 * Bills one UTC day: the fixed fees of each live app that is not suspended
 * and was published before the day ended, plus the Cloudflare usage of every
 * app. A failed usage, owner, or charge read rejects before any debit.
 */
async function billDay(input: {
	deps: AppHostingDeps;
	analytics: Pick<WorkersAnalyticsClient, "listScriptUsage">;
	/** The dispatch namespace of the usage, for the receipt. */
	namespace: string;
	/** The live apps of the run, by project id. */
	live: Map<string, LiveAppRow>;
	billableDay: BillableDay;
	/** The map to fill with the debit of each project; null when this day is not the newest. */
	lastDayCredits: Map<string, number> | null;
	result: AppHostingResult;
}): Promise<void> {
	const { deps, billableDay, live, result } = input;
	const usage = await input.analytics.listScriptUsage({
		start: billableDay.start,
		end: billableDay.end,
	});

	// The script names come from the Cloudflare API, a trust boundary. Only
	// `appWorkerName(<uuid>)`, `app-<uuid>`, names a project; the uuid check
	// also keeps a bad value out of the Postgres IN list.
	const usageByProject = new Map<
		string,
		{ requests: number; cpuTimeUs: number }
	>();
	for (const row of usage) {
		const projectId = row.scriptName.slice("app-".length);
		if (
			appWorkerName(projectId) !== row.scriptName ||
			!uuidSchema.safeParse(projectId).success
		) {
			result.ignoredScripts += 1;
			deps.logger.info("hosting.script-ignored", {
				day: billableDay.day,
				scriptName: row.scriptName,
			});
			continue;
		}
		// The query groups by script name, but nothing checks it: two rows of one script add up, so no usage is lost.
		const prior = usageByProject.get(projectId);
		usageByProject.set(projectId, {
			cpuTimeUs: (prior?.cpuTimeUs ?? 0) + row.cpuTimeUs,
			requests: (prior?.requests ?? 0) + row.requests,
		});
	}

	const candidates: DayCandidate[] = [];
	for (const app of live.values()) {
		// A suspended app pays no fixed fee (D10), and an app pays none for a day before its first publish.
		const isLive =
			app.suspendedReasonCode === null &&
			app.firstPublishedAt.getTime() < billableDay.end.getTime();
		const used = usageByProject.get(app.projectId);
		if (!isLive && used === undefined) {
			continue;
		}
		candidates.push({
			customHostnames: isLive ? app.customHostnames : 0,
			cpuTimeUs: used?.cpuTimeUs ?? 0,
			isLive,
			owner: { organizationId: app.organizationId, userId: app.userId },
			projectId: app.projectId,
			requests: used?.requests ?? 0,
			storedBuildBytes: isLive ? app.storedBuildBytes : 0,
		});
	}

	// Usage of an app that is not live now (unpublished or deleted) is a real cost of its payer.
	const owners = await deps.hosting.findOwners(
		[...usageByProject.keys()].filter((projectId) => !live.has(projectId)),
	);
	for (const [projectId, used] of usageByProject) {
		if (live.has(projectId)) {
			continue;
		}
		const owner = owners.get(projectId);
		if (owner === undefined) {
			// LIMIT: usage of a purged project has no payer, so the platform pays it. Upgrade: keep the payer ids of a purged project.
			result.orphanUsage += 1;
			deps.logger.warn("hosting.orphan-usage", {
				day: billableDay.day,
				projectId,
			});
			continue;
		}
		candidates.push({
			customHostnames: 0,
			cpuTimeUs: used.cpuTimeUs,
			isLive: false,
			owner,
			projectId,
			requests: used.requests,
			storedBuildBytes: 0,
		});
	}

	const charges = new Map(
		(
			await deps.metering.findChargesByKeys(
				candidates.map((candidate) =>
					appHostingKey(candidate.projectId, billableDay.day),
				),
			)
		).map((charge) => [charge.idempotencyKey, charge.finalCredits]),
	);

	for (const candidate of candidates) {
		const idempotencyKey = appHostingKey(candidate.projectId, billableDay.day);
		// A billed day is final: the first debit of a key is the only one (D6).
		if (charges.has(idempotencyKey)) {
			input.lastDayCredits?.set(
				candidate.projectId,
				charges.get(idempotencyKey) ?? 0,
			);
			continue;
		}
		try {
			const credits = await billCandidate({
				candidate,
				day: billableDay.day,
				deps,
				idempotencyKey,
				namespace: input.namespace,
				result,
			});
			input.lastDayCredits?.set(candidate.projectId, credits);
		} catch (error) {
			result.failed += 1;
			deps.logger.error("hosting.bill-failed", {
				day: billableDay.day,
				error: getErrorMessage(error),
				projectId: candidate.projectId,
			});
		}
	}
}

/** Writes the debit of one project-day and answers its centi-credits; 0 when the day costs nothing. */
async function billCandidate(input: {
	deps: AppHostingDeps;
	candidate: DayCandidate;
	/** The UTC day, `YYYY-MM-DD`. */
	day: string;
	/** `appHostingKey` of the project-day. */
	idempotencyKey: string;
	/** The dispatch namespace of the usage, for the receipt. */
	namespace: string;
	result: AppHostingResult;
}): Promise<number> {
	const { candidate, day, deps } = input;
	const cost = appHostingDayCost(candidate);
	// `recordPostpaidUsage` refuses 0 credits. An app with no fixed fee and a usage row of 0 owes nothing.
	if (cost.credits === 0) {
		return 0;
	}
	if (cost.uncappedCredits > cost.credits) {
		deps.logger.error("hosting.day-ceiling", {
			day,
			projectId: candidate.projectId,
			uncappedCredits: String(cost.uncappedCredits),
		});
	}
	const scriptName = appWorkerName(candidate.projectId);
	const usage = {
		cpuTimeUs: candidate.cpuTimeUs,
		customHostnames: candidate.customHostnames,
		requests: candidate.requests,
		storedBuildBytes: candidate.storedBuildBytes,
	};
	const receipt = {
		...usage,
		...cost,
		day,
		isLive: candidate.isLive,
		namespace: input.namespace,
		scriptName,
	} satisfies AppHostingReceipt;

	const { replayed } = await deps.metering.recordPostpaidUsage(
		"app_hosting",
		{
			actorUserId: candidate.owner.userId,
			organizationId: candidate.owner.organizationId,
		},
		{
			attemptRef: day,
			credits: cost.credits,
			evidence: {
				chargedUsdMicros: cost.costUsdMicros,
				costSource: "cloudflare_graphql_rate_card",
				costStatus: "contract_rate",
				customerBillable: true,
				idempotencyKey: `cloudflare:app-hosting:${candidate.projectId}:${day}`,
				providerRequestId: scriptName,
				rawReceipt: receipt,
				transport: "cloudflare",
				unitKind: "app_hosting_day",
				units: 1,
			},
			idempotencyKey: input.idempotencyKey,
			model: null,
			projectId: candidate.projectId,
			snapshot: { ...usage, ...cost, markupPercent: VENDOR_MARKUP_PERCENT },
			vendorRefs: { workerScriptName: scriptName },
		},
	);
	if (!replayed) {
		input.result.billed += 1;
	}
	return cost.credits;
}

/**
 * The payment rule of each live app that is not suspended (D8, founder answer G4):
 * clear, start, or wait out the grace period, or suspend the app.
 * It reads the balance after the debits of this run.
 */
async function applyPaymentRule(
	deps: AppHostingDeps,
	live: Map<string, LiveAppRow>,
	lastDayCredits: Map<string, number>,
	now: Date,
	result: AppHostingResult,
): Promise<void> {
	// One balance read per payer: an org can own many apps.
	const balances = new Map<string, number>();
	for (const app of live.values()) {
		// A staff reason stays, and the `credit-recovery` task lifts a billing stop.
		if (app.suspendedReasonCode !== null) {
			continue;
		}
		try {
			const owner = ownerFromIds(app.userId, app.organizationId);
			const payerKey = creditOwnerKey(owner);
			let settledBalance = balances.get(payerKey);
			if (settledBalance === undefined) {
				settledBalance = (await deps.credits.getSettledBalance(owner))
					.settledBalance;
				balances.set(payerKey, settledBalance);
			}
			const action = hostingPaymentAction({
				lastDayCredits: lastDayCredits.get(app.projectId) ?? 0,
				now,
				settledBalance,
				unpaidSince: app.hostingUnpaidSince,
			});
			switch (action) {
				case "paid":
					if (app.hostingUnpaidSince !== null) {
						await deps.hosting.setUnpaidSince(app.projectId, null);
					}
					break;
				case "start_grace":
					await deps.hosting.setUnpaidSince(app.projectId, now);
					result.graceStarted += 1;
					break;
				case "wait":
					break;
				case "suspend": {
					// The recovery selects only rows with the column set, so it is set before the stop.
					if (app.hostingUnpaidSince === null) {
						await deps.hosting.setUnpaidSince(app.projectId, now);
					}
					const unpaidSince = app.hostingUnpaidSince ?? now;
					if (
						await deps.suspension.suspendForBilling(
							app.projectId,
							`auto: hosting unpaid since ${unpaidSince.toISOString()}`,
						)
					) {
						result.suspended += 1;
					}
					break;
				}
			}
		} catch (error) {
			result.failed += 1;
			deps.logger.error("hosting.payment-failed", {
				error: getErrorMessage(error),
				projectId: app.projectId,
			});
		}
	}
}

/**
 * Composes the analytics client, the hosting repository, metering, credits,
 * and the suspension service for the Trigger worker. The caller ends the
 * `db` pool in its `finally`.
 */
export function createAppHostingRuntime(
	db: TriggerDatabase,
	/** `ctx.environment.type` of the run. */
	environmentType: string,
): { run: () => Promise<AppHostingResult> } {
	const credits = new CreditsService(new CreditsRepository(db));
	return {
		run: () =>
			runAppHosting({
				analytics: workersAnalyticsClientFromEnv(env),
				credits,
				environmentType,
				hosting: new AppHostingRepository(db),
				logger: Sentry.logger,
				metering: createTriggerMetering(db),
				namespace: env.CLOUDFLARE_W4P_NAMESPACE,
				now: () => new Date(),
				recovery: new CreditRecoveryDispatcher(credits),
				suspension: new PublicationSuspensionService(
					new AdminRepository(db),
					new DomainRoutingService(new DomainsRepository(db)),
					new AuditEventsService(new AuditEventsRepository(db), Sentry.logger),
					r2DesktopReleaseObjects,
					new DesktopBuildsRepository(db),
				),
			}),
	};
}
