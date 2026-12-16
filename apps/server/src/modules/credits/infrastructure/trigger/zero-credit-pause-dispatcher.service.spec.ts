import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	captureException: vi.fn(),
	createKey: vi.fn(async (key: string) => `global:${key}`),
	trigger: vi.fn(async () => ({ id: "run_1" })),
}));

vi.mock("@trigger.dev/sdk", () => ({
	idempotencyKeys: { create: mocks.createKey },
	tasks: { trigger: mocks.trigger },
}));
vi.mock("@sentry/node", () => ({ captureException: mocks.captureException }));

import type { SettledCreditBalance } from "../../application/services/credits.service";
import { orgOwner } from "../../domain/credit-owner";
import { ZeroCreditPauseDispatcher } from "./zero-credit-pause-dispatcher.service";

const PAYER = orgOwner("org-1");

/** A dispatcher whose balance read answers `settledBalance`, or throws when it is null. */
function dispatcherAt(settledBalance: number | null) {
	return new ZeroCreditPauseDispatcher({
		getSettledBalance: async (): Promise<SettledCreditBalance> => {
			if (settledBalance === null) {
				throw new Error("database down");
			}
			return {
				// An in-flight hold of 500 makes the spendable balance lower than the settled one.
				balance: settledBalance - 500,
				plan: 0,
				promo: 0,
				settledBalance,
				settledPlan: 0,
				settledPromo: 0,
				settledTopup: settledBalance,
				starterPassRequired: false,
				topup: settledBalance - 500,
			};
		},
	});
}

describe("ZeroCreditPauseDispatcher", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("TRIGGER_SECRET_KEY", "tr_dev_test");
		vi.stubEnv("GENERATION_BILLING_MODE", "enforced");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	// Product rule: only settled spend stops the hosting. An open hold does not.
	it.each([
		{ runs: 0, settledBalance: 1 },
		{ runs: 1, settledBalance: 0 },
		{ runs: 1, settledBalance: -1 },
	])("starts $runs runs at a settled balance of $settledBalance", async ({
		runs,
		settledBalance,
	}) => {
		await dispatcherAt(settledBalance).dispatchIfOutOfCredits(
			PAYER,
			"settle:event-1",
		);

		expect(mocks.trigger).toHaveBeenCalledTimes(runs);
	});

	it("gives a later debit of the same payer its own run, one run at a time", async () => {
		const dispatcher = dispatcherAt(0);

		await dispatcher.dispatchIfOutOfCredits(PAYER, "settle:event-1");
		await dispatcher.dispatchIfOutOfCredits(PAYER, "settle:event-2");

		const options = (cause: string) => ({
			concurrencyKey: "org:org-1",
			idempotencyKey: `global:zero-credit-pause:org:org-1:${cause}`,
			tags: ["payer:org:org-1"],
		});
		expect(mocks.trigger.mock.calls).toEqual([
			["zero-credit-pause", { payer: PAYER }, options("settle:event-1")],
			["zero-credit-pause", { payer: PAYER }, options("settle:event-2")],
		]);
	});

	it("starts nothing when billing is off", async () => {
		vi.stubEnv("GENERATION_BILLING_MODE", "off");

		await dispatcherAt(0).dispatchIfOutOfCredits(PAYER, "settle:event-1");

		expect(mocks.trigger).not.toHaveBeenCalled();
	});

	// Without the key, no payer is ever stopped. A developer without Trigger must get no alert.
	it.each([
		{ alerts: 1, nodeEnv: "production" },
		{ alerts: 0, nodeEnv: "development" },
	])("sends $alerts alerts without TRIGGER_SECRET_KEY in $nodeEnv, and does not throw", async ({
		alerts,
		nodeEnv,
	}) => {
		vi.stubEnv("TRIGGER_SECRET_KEY", undefined);
		vi.stubEnv("NODE_ENV", nodeEnv);

		await expect(
			dispatcherAt(0).dispatchIfOutOfCredits(PAYER, "settle:event-1"),
		).resolves.toBeUndefined();

		expect(mocks.trigger).not.toHaveBeenCalled();
		expect(mocks.captureException).toHaveBeenCalledTimes(alerts);
	});

	// The debit is final before this call. A throw would make the caller report a paid turn as failed.
	it("does not throw when the balance read or the Trigger call fails", async () => {
		mocks.trigger.mockRejectedValueOnce(new Error("trigger down"));

		await expect(
			dispatcherAt(0).dispatchIfOutOfCredits(PAYER, "settle:event-1"),
		).resolves.toBeUndefined();
		await expect(
			dispatcherAt(null).dispatchIfOutOfCredits(PAYER, "settle:event-1"),
		).resolves.toBeUndefined();
	});
});
