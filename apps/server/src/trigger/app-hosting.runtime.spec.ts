import { describe, expect, it, vi } from "vitest";

import type { WorkerScriptUsage } from "../modules/app-builder/infrastructure/cloudflare/workers-analytics.client";
import type {
	HostingOwner,
	LiveAppRow,
} from "../modules/app-builder/infrastructure/persistence/app-hosting.repository";
import type { SettledCreditBalance } from "../modules/credits/application/services/credits.service";
import { creditOwnerKey } from "../modules/credits/domain/credit-owner";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import { type AppHostingDeps, runAppHosting } from "./app-hosting.runtime";

const APP = "2b8e1d7c-4f7a-4a51-9f4e-0f7d6c1b2a3e";
const OTHER = "9c1f0e2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const UNKNOWN = "4d5e6f70-8192-4a3b-9c4d-5e6f7a8b9c0d";
// 05:17 UTC on 2 December: 1 December is the only billable day.
const NOW = new Date("2026-12-02T05:17:00.000Z");
const DAY = "2026-12-01";
const DAY_MS = 24 * 60 * 60_000;

const key = (projectId: string, day = DAY) => `app-hosting:${projectId}:${day}`;

function liveApp(
	projectId: string,
	fields: Partial<LiveAppRow> = {},
): LiveAppRow {
	return {
		customHostnames: 0,
		firstPublishedAt: new Date("2026-11-01T00:00:00.000Z"),
		hostingUnpaidSince: null,
		organizationId: null,
		projectId,
		storedBuildBytes: 0,
		suspendedReasonCode: null,
		userId: "user-1",
		...fields,
	};
}

function settled(settledBalance: number): SettledCreditBalance {
	return {
		balance: settledBalance,
		plan: settledBalance,
		promo: 0,
		settledBalance,
		settledPlan: settledBalance,
		settledPromo: 0,
		settledTopup: 0,
		starterPassRequired: false,
		topup: 0,
	};
}

/**
 * Fakes with the unique event key of the real metering. `writes` records the
 * grace column writes, the suspends, and the lifts in call order.
 */
function setup(
	options: {
		live?: LiveAppRow[];
		/** Usage rows by UTC day `YYYY-MM-DD`. A day not in the record has no usage. */
		usage?: Record<string, WorkerScriptUsage[]>;
		/** The UTC day whose usage read throws. */
		failingDay?: string;
		/** `findOwners` answers, by project id. */
		owners?: Record<string, HostingOwner>;
		billingSuspended?: ({ projectId: string } & HostingOwner)[];
		/** Live apps whose backend a `no_credits` pause stopped. */
		creditPaused?: ({ projectId: string } & HostingOwner)[];
		/** Settled balance by payer key, in centi-credits. 100 when absent. */
		balances?: Record<string, number>;
		/** Debits that exist before the run: centi-credits by idempotency key. */
		charges?: Record<string, number>;
		now?: Date;
	} = {},
) {
	const charges = new Map(Object.entries(options.charges ?? {}));
	const writes: string[] = [];
	const recordPostpaidUsage = vi.fn<MeteringService["recordPostpaidUsage"]>(
		async (_operation, _subject, usage) => {
			const replayed = charges.has(usage.idempotencyKey);
			if (!replayed) {
				charges.set(usage.idempotencyKey, usage.credits);
			}
			// SAFETY: the runtime reads only `replayed` from the answer.
			return { event: {} as AiUsageEvent, replayed };
		},
	);
	const deps: AppHostingDeps = {
		analytics: {
			listScriptUsage: async (window) => {
				const day = window.start.toISOString().slice(0, 10);
				if (day === options.failingDay) {
					throw new Error("cloudflare graphql answered 502");
				}
				return options.usage?.[day] ?? [];
			},
		},
		credits: {
			getSettledBalance: async (owner) =>
				settled(options.balances?.[creditOwnerKey(owner)] ?? 100),
		},
		environmentType: "PRODUCTION",
		hosting: {
			findOwners: async (projectIds) => {
				const found = new Map<string, HostingOwner>();
				for (const projectId of projectIds) {
					const owner = options.owners?.[projectId];
					if (owner !== undefined) {
						found.set(projectId, owner);
					}
				}
				return found;
			},
			listBillingSuspended: async () => options.billingSuspended ?? [],
			listCreditPausedLiveApps: async () => options.creditPaused ?? [],
			listLiveApps: async () => options.live ?? [],
			setUnpaidSince: async (projectId, value) => {
				writes.push(`unpaid ${projectId} ${value?.toISOString() ?? "null"}`);
			},
		},
		logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
		metering: {
			findChargesByKeys: async (keys) =>
				keys.flatMap((idempotencyKey) => {
					const finalCredits = charges.get(idempotencyKey);
					return finalCredits === undefined
						? []
						: [{ finalCredits, idempotencyKey }];
				}),
			recordPostpaidUsage,
		},
		namespace: "production",
		now: () => options.now ?? NOW,
		recovery: {
			dispatchIfFunded: async (payer, cause) => {
				writes.push(`recover ${creditOwnerKey(payer)} ${cause}`);
			},
		},
		suspension: {
			suspendForBilling: async (projectId) => {
				writes.push(`suspend ${projectId}`);
				return true;
			},
		},
	};
	return { deps, recordPostpaidUsage, writes };
}

describe("runAppHosting", () => {
	it("debits a live app one time per day, with its hostname and stored-build lines, at the Cloudflare cost + 30 percent", async () => {
		const { deps, recordPostpaidUsage } = setup({
			live: [liveApp(APP, { customHostnames: 1, storedBuildBytes: 5_000_000 })],
			usage: {
				[DAY]: [
					{
						cpuTimeUs: 5_000_000_000,
						requests: 1_000_000,
						scriptName: `app-${APP}`,
					},
				],
			},
		});

		const first = await runAppHosting(deps);
		const second = await runAppHosting(deps);

		expect(first.billed).toBe(1);
		expect(second.billed).toBe(0);
		expect(recordPostpaidUsage).toHaveBeenCalledTimes(1);
		// USD micros: requests 300_000 + CPU 100_000 + script 658 + storage 3 + hostname 3_288 = 403_949.
		// x 1.3 markup x 10 credits per USD = 525.13 credits, rounded up to 526 cc.
		expect(recordPostpaidUsage).toHaveBeenCalledWith(
			"app_hosting",
			{ actorUserId: "user-1", organizationId: null },
			expect.objectContaining({
				attemptRef: DAY,
				credits: 526,
				evidence: expect.objectContaining({
					chargedUsdMicros: 403_949,
					providerRequestId: `app-${APP}`,
					rawReceipt: expect.objectContaining({
						customHostnames: 1,
						hostnamesUsdMicros: 3_288,
						isLive: true,
						storageUsdMicros: 3,
						storedBuildBytes: 5_000_000,
					}),
					transport: "cloudflare",
				}),
				idempotencyKey: key(APP),
				vendorRefs: { workerScriptName: `app-${APP}` },
			}),
		);
	});

	it("bills no fixed fee before the first publish or during a suspension, but bills the usage", async () => {
		const { deps, recordPostpaidUsage } = setup({
			live: [
				// First published after the end of 1 December.
				liveApp(APP, { firstPublishedAt: new Date("2026-12-02T01:00:00Z") }),
				liveApp(OTHER, {
					customHostnames: 1,
					storedBuildBytes: 5_000_000,
					suspendedReasonCode: "tos_violation",
				}),
			],
			usage: {
				[DAY]: [{ cpuTimeUs: 0, requests: 10, scriptName: `app-${OTHER}` }],
			},
		});

		const result = await runAppHosting(deps);

		expect(result.billed).toBe(1);
		expect(recordPostpaidUsage).toHaveBeenCalledTimes(1);
		// 10 requests cost 3 USD micros: no script, storage, or hostname line.
		expect(recordPostpaidUsage.mock.calls[0]?.[2]).toMatchObject({
			credits: 1,
			evidence: {
				chargedUsdMicros: 3,
				rawReceipt: {
					customHostnames: 0,
					isLive: false,
					requests: 10,
					scriptUsdMicros: 0,
					storedBuildBytes: 0,
				},
			},
			idempotencyKey: key(OTHER),
		});
	});

	it("debits only usage rows that name a known project, and bills the owner of a project that is not live", async () => {
		const { deps, recordPostpaidUsage } = setup({
			owners: { [OTHER]: { organizationId: "org-2", userId: "user-2" } },
			usage: {
				[DAY]: [
					{ cpuTimeUs: 0, requests: 500, scriptName: "wandit-edge" },
					{ cpuTimeUs: 0, requests: 500, scriptName: "app-not-a-uuid" },
					{ cpuTimeUs: 0, requests: 500, scriptName: `app-${UNKNOWN}` },
					// Two rows of one script: the receipt holds their sum.
					{ cpuTimeUs: 0, requests: 4, scriptName: `app-${OTHER}` },
					{ cpuTimeUs: 0, requests: 6, scriptName: `app-${OTHER}` },
				],
			},
		});

		const result = await runAppHosting(deps);

		expect(result).toMatchObject({
			billed: 1,
			ignoredScripts: 2,
			orphanUsage: 1,
		});
		expect(recordPostpaidUsage).toHaveBeenCalledTimes(1);
		expect(recordPostpaidUsage).toHaveBeenCalledWith(
			"app_hosting",
			{ actorUserId: "user-2", organizationId: "org-2" },
			expect.objectContaining({
				evidence: expect.objectContaining({
					rawReceipt: expect.objectContaining({
						isLive: false,
						requests: 10,
						scriptUsdMicros: 0,
					}),
				}),
				idempotencyKey: key(OTHER),
			}),
		);
	});

	it("bills nothing for a day whose usage read fails and bills the other days", async () => {
		const { deps, recordPostpaidUsage } = setup({
			failingDay: "2026-12-02",
			live: [liveApp(APP)],
			// 05:17 UTC on 4 December: 1, 2, and 3 December are billable.
			now: new Date("2026-12-04T05:17:00.000Z"),
		});

		const result = await runAppHosting(deps);

		expect(result).toMatchObject({ billed: 2, daysFailed: 1 });
		expect(
			recordPostpaidUsage.mock.calls.map(([, , usage]) => usage.idempotencyKey),
		).toEqual([key(APP, "2026-12-01"), key(APP, "2026-12-03")]);
	});

	it.each<{
		name: string;
		settledBalance: number;
		unpaidSince: Date | null;
		/** Debits of 1 December that exist before the run, in centi-credits by idempotency key. */
		charges?: Record<string, number>;
		writes: string[];
	}>([
		{
			name: "clears the grace period of a payer with credits",
			settledBalance: 10,
			unpaidSince: new Date(NOW.getTime() - 3 * DAY_MS),
			writes: [`unpaid ${APP} null`],
		},
		{
			name: "starts the grace period at the first run with no credits",
			settledBalance: 0,
			unpaidSince: null,
			writes: [`unpaid ${APP} ${NOW.toISOString()}`],
		},
		{
			name: "suspends the app when the grace period is over",
			settledBalance: -1,
			unpaidSince: new Date(NOW.getTime() - 8 * DAY_MS),
			writes: [`suspend ${APP}`],
		},
		{
			name: "suspends the app at once after a day of 150 cc",
			settledBalance: 0,
			unpaidSince: null,
			charges: { [key(APP)]: 150 },
			writes: [`unpaid ${APP} ${NOW.toISOString()}`, `suspend ${APP}`],
		},
	])("$name", async ({ settledBalance, unpaidSince, charges, writes }) => {
		const setupResult = setup({
			balances: { "user-1": settledBalance },
			charges,
			live: [liveApp(APP, { hostingUnpaidSince: unpaidSince })],
		});

		await runAppHosting(setupResult.deps);

		expect(setupResult.writes).toEqual(writes);
	});

	// Bug fix: the hourly run lifted the app while its backend still slept, so sign-in and data calls failed.
	it("asks for one recovery per payer with a billing stop or a credit-paused live app, and lifts no app itself", async () => {
		const { deps, writes } = setup({
			billingSuspended: [
				{ organizationId: "org-1", projectId: APP, userId: "user-1" },
				{ organizationId: "org-1", projectId: OTHER, userId: "user-2" },
			],
			creditPaused: [
				{ organizationId: "org-1", projectId: "p3", userId: "user-1" },
				{ organizationId: null, projectId: "p4", userId: "user-3" },
			],
		});

		const result = await runAppHosting(deps);

		expect(result.recoveryChecks).toBe(2);
		expect(writes).toEqual([
			"recover org:org-1 app-hosting:2026-12-02T05",
			"recover user-3 app-hosting:2026-12-02T05",
		]);
	});

	it.each([
		{ environmentType: "DEVELOPMENT", namespace: "staging" },
		{ environmentType: "STAGING", namespace: "production" },
	])("skips $environmentType on the namespace $namespace with no dependency call", async ({
		environmentType,
		namespace,
	}) => {
		const unexpected = async (): Promise<never> => {
			throw new Error("no dependency call expected");
		};

		const result = await runAppHosting({
			analytics: { listScriptUsage: unexpected },
			credits: { getSettledBalance: unexpected },
			environmentType,
			hosting: {
				findOwners: unexpected,
				listBillingSuspended: unexpected,
				listCreditPausedLiveApps: unexpected,
				listLiveApps: unexpected,
				setUnpaidSince: unexpected,
			},
			logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
			metering: {
				findChargesByKeys: unexpected,
				recordPostpaidUsage: unexpected,
			},
			namespace,
			now: () => {
				throw new Error("no dependency call expected");
			},
			recovery: { dispatchIfFunded: unexpected },
			suspension: { suspendForBilling: unexpected },
		});

		expect(result).toEqual({
			billed: 0,
			daysFailed: 0,
			failed: 0,
			graceStarted: 0,
			ignoredScripts: 0,
			orphanUsage: 0,
			recoveryChecks: 0,
			skipped: "environment",
			suspended: 0,
		});
	});
});
