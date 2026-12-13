import { describe, expect, it, vi } from "vitest";

import type { BuilderTurnRow } from "../modules/app-builder/infrastructure/persistence/builder-turns.repository";
import type { LlmProxyTurnSum } from "../modules/app-builder/infrastructure/persistence/llm-proxy-requests.repository";
import { FakeLlmSpendCounters } from "../modules/app-builder/infrastructure/redis/fake-llm-spend-counters";
import { FakeTurnLock } from "../modules/app-builder/infrastructure/redis/fake-turn-lock";
import type { AiUsageEvent } from "../modules/metering/domain/metering";
import { DEFAULT_USD_MICROS_PER_CREDIT } from "../modules/metering/domain/model-pricing";
import { endLostTurn, type LostTurnDeps } from "./end-lost-turn";

const ZERO_SUM: LlmProxyTurnSum = {
	byModel: [],
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	inputTokens: 0,
	outputTokens: 0,
	unpricedGatewayRows: 0,
	usdMicros: 0,
};

function turnRow(overrides: Partial<BuilderTurnRow> = {}): BuilderTurnRow {
	return {
		cacheReadTokens: null,
		cacheWriteTokens: null,
		chatId: "chat-1",
		completedAt: null,
		computeUsdMicros: null,
		createdAt: new Date(0),
		credits: null,
		error: null,
		failureCode: null,
		failureKind: null,
		failureProvider: null,
		failureProviderMessage: null,
		failureRequestId: null,
		failureSource: null,
		harness: "claude_code",
		id: "turn-1",
		inputCommitSha: null,
		inputTokens: null,
		messageId: "message-1",
		model: "anthropic/claude-sonnet-5",
		organizationId: null,
		outputCommitSha: null,
		outputTokens: null,
		projectId: "project-1",
		requestKey: "turn-1",
		runner: "trigger",
		sentryEventId: null,
		sessionId: "session-1",
		spec: { attachments: [], composer: null, message: "hi" },
		startedAt: new Date(0),
		status: "running",
		triggerRunId: "run-1",
		turnNumber: 1,
		userId: "user-1",
		...overrides,
	};
}

function holdEvent(overrides: Partial<AiUsageEvent> = {}): AiUsageEvent {
	return {
		attemptRef: "turn-1",
		cacheReadTokens: null,
		cacheWriteTokens: null,
		chatId: "chat-1",
		createdAt: new Date(0),
		estimatedCostUsdMicros: null,
		executionLeaseExpiresAt: null,
		executionLeaseToken: null,
		finalCredits: null,
		id: "hold-1",
		idempotencyKey: "builder-turn:turn-1",
		inputTokens: null,
		liveSpendCredits: null,
		messageId: "message-1",
		model: "anthropic/claude-sonnet-5",
		nextReconcileAttemptAt: null,
		operation: "agent_session",
		organizationId: null,
		outputTokens: null,
		parentEventId: null,
		payerUserId: null,
		pricingSnapshot: null,
		projectId: "project-1",
		provider: null,
		rawUsage: null,
		reconcileAttempts: 0,
		reconciledAt: null,
		reconciledCostUsdMicros: null,
		reservedCredits: 1_400,
		settledAt: null,
		status: "reserved",
		userId: "user-1",
		...overrides,
	};
}

async function setup(sum: LlmProxyTurnSum = ZERO_SUM) {
	const lock = new FakeTurnLock();
	await lock.acquire("project-1", "turn-1", 60_000);
	const counters = new FakeLlmSpendCounters();
	const metering = {
		findByIdempotencyKeyAnyPayer: vi.fn(async () => holdEvent()),
		reconciliationUsdMicrosPerCredit: vi.fn(
			() => DEFAULT_USD_MICROS_PER_CREDIT,
		),
		refund: vi.fn(async () => holdEvent({ status: "refunded" })),
		settle: vi.fn(async () => holdEvent({ status: "settled" })),
	};
	const turns = {
		recordUsage: vi.fn(async () => undefined),
		transition: vi.fn(async () => true),
	};
	const proxyRows = {
		sumByTurn: vi.fn(async () => sum),
	};
	const deps: LostTurnDeps = {
		appendEvents: null,
		counters,
		insertAssistantMessage: vi.fn(async () => undefined),
		lock,
		logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
		metering,
		promoteNext: vi.fn(async () => undefined),
		proxyRows,
		turns,
	};
	return { counters, deps, lock, metering, proxyRows, turns };
}

describe("endLostTurn", () => {
	it("settles the real LLM spend instead of refunding when a lost turn spent tokens", async () => {
		const spent: LlmProxyTurnSum = {
			byModel: [
				{
					cacheReadTokens: 100,
					cacheWriteTokens: 200,
					inputTokens: 1_000,
					model: "anthropic/claude-sonnet-5",
					outputTokens: 500,
					usdMicros: 70_000,
				},
			],
			cacheReadTokens: 100,
			cacheWriteTokens: 200,
			inputTokens: 1_000,
			outputTokens: 500,
			unpricedGatewayRows: 0,
			usdMicros: 70_000,
		};
		const { deps, metering, turns } = await setup(spent);

		const ended = await endLostTurn(deps, turnRow(), {
			code: "run_lost",
			message: "The build stopped unexpectedly.",
			runId: "run-1",
		});

		expect(ended).toBe(true);
		// 70,000 micros / 35,000 micros per credit = 200 centi-credits.
		expect(metering.settle).toHaveBeenCalledWith(
			"hold-1",
			expect.objectContaining({
				costUsdMicros: 70_000,
				finalCredits: 200,
				model: "anthropic/claude-sonnet-5",
				pricing: "direct",
				provider: "anthropic",
				rawUsage: spent.byModel,
			}),
		);
		expect(turns.recordUsage).toHaveBeenCalledWith("turn-1", {
			cacheReadTokens: 100,
			cacheWriteTokens: 200,
			credits: 200,
			harness: "claude_code",
			inputTokens: 1_000,
			model: "anthropic/claude-sonnet-5",
			outputTokens: 500,
		});
		expect(metering.refund).not.toHaveBeenCalled();
	});

	it("settles at 0 cc instead of refunding when unpriced gateway rows exist", async () => {
		const unpriced: LlmProxyTurnSum = {
			...ZERO_SUM,
			unpricedGatewayRows: 1,
		};
		const { deps, metering } = await setup(unpriced);

		await endLostTurn(deps, turnRow(), {
			code: "run_lost",
			message: "The build stopped unexpectedly.",
			runId: "run-1",
		});

		expect(metering.settle).toHaveBeenCalledWith(
			"hold-1",
			expect.objectContaining({
				costUsdMicros: 0,
				finalCredits: 0,
				pricing: "direct",
			}),
		);
		expect(metering.refund).not.toHaveBeenCalled();
	});

	it.each([
		{ reason: "builder_turn_failed", status: "running" as const },
		{ reason: "builder_turn_canceled", status: "cancelling" as const },
	])("refunds in full when zero LLM spend occurred ($status)", async ({
		reason,
		status,
	}) => {
		const { deps, metering } = await setup(ZERO_SUM);

		await endLostTurn(deps, turnRow({ status }), {
			code: "run_lost",
			message: "The build stopped unexpectedly.",
			runId: "run-1",
		});

		expect(metering.refund).toHaveBeenCalledWith("hold-1", reason);
		expect(metering.settle).not.toHaveBeenCalled();
	});
});
