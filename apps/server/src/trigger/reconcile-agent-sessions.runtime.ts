/**
 * Reconcile sweep: reprices settled `agent_session` events from their
 * `llm_proxy_requests` rows, and reads the Vercel AI Gateway cost of each
 * aborted or dead stream. `reconcile-agent-sessions.task.ts` calls it every
 * 15 minutes through `createReconcileAgentSessionsRuntime`. Trigger workers
 * have no Nest, so the runtime builds its dependencies by hand.
 */
import type { createDb } from "@wandit/db";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import { createProviderMeteringGateway } from "../modules/ai-provider/infrastructure/metering-provider-gateway";
import { appAiGatewayUsdToMicros } from "../modules/app-builder/domain/app-ai-request";
import type { SandboxLogger } from "../modules/app-builder/domain/ports/sandbox-provider";
import {
	type LlmProxyModelSum,
	LlmProxyRequestsRepository,
	type LlmProxyTurnSum,
} from "../modules/app-builder/infrastructure/persistence/llm-proxy-requests.repository";
import type { MeteringService } from "../modules/metering/application/services/metering.service";
import {
	gatewayGenerationCostUsd,
	isGatewayUsagePending,
} from "../modules/metering/domain/metering";

import { createTriggerMetering } from "./metering.runtime";

type TriggerDatabase = ReturnType<typeof createDb>;

/**
 * The proxy rows land synchronously, but a settle and the last proxy row
 * can straddle the sweep; 10 minutes is far past any in-flight request.
 */
export const RECONCILE_MIN_AGE_MS = 10 * 60_000;

/**
 * Two days covers a sweep outage over a weekend; older events stay
 * `settled` and admin review owns them.
 */
export const RECONCILE_MAX_AGE_MS = 48 * 60 * 60_000;

/**
 * About 200 events × 2 queries fits the 240 s task budget. An event with
 * unpriced gateway rows adds one query and one gateway lookup per row.
 */
export const RECONCILE_BATCH_LIMIT = 200;

/**
 * 60 min after the settle. The gateway writes a usage record in seconds;
 * one hour covers an outage of its lookup API.
 */
export const GENERATION_LOOKUP_MAX_WAIT_MS = 60 * 60_000;

/** The slice of the sweep the spec fakes. */
export type ReconcileAgentSessionsDeps = {
	/** Settled-event page read plus the per-event reprice. */
	metering: Pick<
		MeteringService,
		"listSettledAgentSessions" | "reconcileAgentSession"
	>;
	/** `llm_proxy_requests` reads: the turn's real spend by model, and the rows that wait for a gateway cost. */
	proxyRows: Pick<
		LlmProxyRequestsRepository,
		"listUnpricedGatewayRows" | "sumByTurn"
	>;
	/**
	 * USD that the Vercel AI Gateway charged for one generation id (`gen_...`).
	 * It throws a pending error (see isGatewayUsagePending) while the gateway has no usage record yet.
	 */
	readGenerationCostUsd: (generationId: string) => Promise<number>;
	/** `Sentry.logger` in production; every field value is a string. */
	logger: SandboxLogger;
	/** Clock injection for specs; production reads `new Date()`. */
	now?: () => Date;
};

/** The spend of one turn after the gateway lookups of its unpriced rows. */
type GatewayPricedTurn = {
	/** USD micros: the row sum, with each looked-up row at its gateway cost. */
	costUsdMicros: number;
	/** The per-model sums with the same replacement. The event stores them as `rawUsage`. */
	rawUsage: LlmProxyModelSum[];
	/** Generation ids that the gateway does not know yet. Their rows keep the table price. */
	pendingGenerationIds: string[];
};

/**
 * Reads the gateway cost of each unpriced row of the turn. A row with no
 * gateway answer keeps its table price. It writes no row: the rows stay insert-only.
 */
async function priceUnpricedGatewayRows(
	deps: ReconcileAgentSessionsDeps,
	eventId: string,
	turnId: string,
	rows: LlmProxyTurnSum,
): Promise<GatewayPricedTurn> {
	let costUsdMicros = rows.usdMicros;
	let rawUsage = rows.byModel;
	const pendingGenerationIds: string[] = [];
	if (rows.unpricedGatewayRows === 0) {
		return { costUsdMicros, pendingGenerationIds, rawUsage };
	}
	// LIMIT: one lookup at a time. A page with many aborted streams can pass the 240 s budget. Upgrade: look up the rows of one event in parallel.
	for (const row of await deps.proxyRows.listUnpricedGatewayRows(turnId)) {
		let costUsd: number;
		try {
			costUsd = await deps.readGenerationCostUsd(row.generationId);
		} catch (error) {
			if (isGatewayUsagePending(error)) {
				pendingGenerationIds.push(row.generationId);
				continue;
			}
			// A terminal lookup error (for example a 401) keeps the table price of the row.
			deps.logger.error("reconcile.agent-session.generation-lookup-failed", {
				error: getErrorMessage(error),
				eventId,
				generationId: row.generationId,
				turnId,
			});
			continue;
		}
		// Null for a cost of 0 or above the int4 limit: the row keeps its table price.
		const lookedUpUsdMicros = appAiGatewayUsdToMicros(costUsd);
		if (lookedUpUsdMicros === null) {
			continue;
		}
		// Product rule (F5): the gateway cost replaces the table price of the partial counts.
		const deltaUsdMicros = lookedUpUsdMicros - row.usdMicros;
		costUsdMicros += deltaUsdMicros;
		rawUsage = rawUsage.map((modelSum) =>
			modelSum.model === row.model
				? { ...modelSum, usdMicros: modelSum.usdMicros + deltaUsdMicros }
				: modelSum,
		);
	}
	return { costUsdMicros, pendingGenerationIds, rawUsage };
}

/**
 * Reprices one page of settled `agent_session` events, oldest first.
 * `attemptRef` is the turn id (the reserve sets `attemptRef = turnId`). A
 * non-zero delta counts as `corrected`; the service marks every visited
 * event `reconciled`, so a zero delta is progress too. An event whose turn
 * has no proxy rows counts as `skipped` and keeps its settled charge. An
 * event with a pending gateway lookup counts as `pending` and waits for a
 * later sweep, for at most GENERATION_LOOKUP_MAX_WAIT_MS after the settle.
 */
export async function runReconcileAgentSessions(
	deps: ReconcileAgentSessionsDeps,
): Promise<{
	corrected: number;
	failed: number;
	pending: number;
	scanned: number;
	skipped: number;
	unchanged: number;
}> {
	const now = deps.now?.() ?? new Date();
	const events = await deps.metering.listSettledAgentSessions(
		new Date(now.getTime() - RECONCILE_MIN_AGE_MS),
		new Date(now.getTime() - RECONCILE_MAX_AGE_MS),
		RECONCILE_BATCH_LIMIT,
	);
	let corrected = 0;
	let failed = 0;
	let pending = 0;
	let skipped = 0;
	let unchanged = 0;
	for (const event of events) {
		const turnId = event.attemptRef;
		if (turnId === null) {
			// A null ref leaves no turn to sum, so this sweep cannot reprice
			// the event; it stays settled for admin review.
			deps.logger.warn("reconcile.agent-session.no-attempt-ref", {
				eventId: event.id,
			});
			failed += 1;
			continue;
		}
		try {
			const rows = await deps.proxyRows.sumByTurn(turnId);
			if (rows.byModel.length === 0) {
				// No billed proxy row (ok, client_aborted, or stream_failed), for example
				// a deleted turn. A reprice to zero would refund a turn that ran.
				// LIMIT: a skipped event stays settled and is re-read every 15 minutes for 48 hours. Upgrade: mark it reconcile_failed for admin review.
				deps.logger.warn("reconcile.agent-session.no-rows", {
					eventId: event.id,
					turnId,
				});
				skipped += 1;
				continue;
			}
			const priced = await priceUnpricedGatewayRows(
				deps,
				event.id,
				turnId,
				rows,
			);
			if (priced.pendingGenerationIds.length > 0) {
				const generationIds = priced.pendingGenerationIds.join(",");
				const settledAt = event.settledAt ?? event.createdAt;
				// reconcileAgentSession runs one time per event, so an early call loses the gateway cost.
				if (
					now.getTime() - settledAt.getTime() <
					GENERATION_LOOKUP_MAX_WAIT_MS
				) {
					deps.logger.info("reconcile.agent-session.generation-pending", {
						eventId: event.id,
						generationIds,
						turnId,
					});
					pending += 1;
					continue;
				}
				// The wait is over: the pending rows keep their table price.
				deps.logger.error("reconcile.agent-session.generation-lookup-gave-up", {
					eventId: event.id,
					generationIds,
					turnId,
				});
			}
			const { deltaCredits } = await deps.metering.reconcileAgentSession(
				event.id,
				{ costUsdMicros: priced.costUsdMicros, rawUsage: priced.rawUsage },
			);
			deps.logger.info("reconcile.agent-session", {
				deltaCredits: String(deltaCredits),
				eventId: event.id,
				turnId,
			});
			if (deltaCredits === 0) {
				unchanged += 1;
			} else {
				corrected += 1;
			}
		} catch (error) {
			// One bad event must not stop the batch.
			const message = error instanceof Error ? error.message : String(error);
			deps.logger.error("reconcile.agent-session.failed", {
				error: message,
				eventId: event.id,
				turnId,
			});
			failed += 1;
		}
	}
	return {
		corrected,
		failed,
		pending,
		scanned: events.length,
		skipped,
		unchanged,
	};
}

/**
 * Composes the real metering service, the proxy-rows repository, and the
 * gateway lookup for the Trigger worker. The sweep reads `llm_proxy_requests`
 * through the same repository the settle path uses.
 */
export function createReconcileAgentSessionsRuntime(db: TriggerDatabase) {
	const gateway = createProviderMeteringGateway();
	return {
		run: () =>
			runReconcileAgentSessions({
				logger: Sentry.logger,
				metering: createTriggerMetering(db),
				proxyRows: new LlmProxyRequestsRepository(db),
				// The unpriced rows hold Vercel ids only: the repository filters on the `gen_` prefix.
				readGenerationCostUsd: async (generationId) =>
					gatewayGenerationCostUsd(
						await gateway.getGenerationInfo({
							id: generationId,
							source: "vercel",
						}),
					),
			}),
	};
}
