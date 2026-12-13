/**
 * Trigger.dev queues for `builder-turn` and `reconcile-builder-turns`.
 * `builder-turn.task.ts` consumes `builderTurnQueue`; `reconcile-builder-turns.task.ts`
 * consumes `reconcileBuilderTurnsQueue`. Calls `@trigger.dev/sdk` `queue`.
 */
import { type Queue, queue } from "@trigger.dev/sdk";

/** One run per project at a time; the starter's `concurrencyKey` scopes it. */
// LIMIT: Trigger.dev v4 scopes `concurrencyLimit` per `concurrencyKey`, so there is no global cap across projects here. Upgrade: drop `concurrencyKey` in the starter and raise this limit, or cap environment concurrency.
export const builderTurnQueue: Queue = queue({
	concurrencyLimit: 1,
	name: "builder-turn",
});

/** Dedicated queue for turn reconciliation so builder turns or billing maintenance never starve it. */
export const reconcileBuilderTurnsQueue: Queue = queue({
	concurrencyLimit: 1,
	name: "reconcile-builder-turns",
});
