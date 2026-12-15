/**
 * Repository for the `builder_turns` table.
 * `turns.service.ts` and `turn-promotion.ts` call it in the API process;
 * the `builder-turn` task (WANDIT-166) calls the CAS methods inside a run.
 * The `reconcile-builder-turns` task and the host recovery read stuck rows.
 * The partial unique index `builder_turns_active_project_uq` is the last
 * guard of the one-active-turn-per-project rule; every status mutator is a
 * CAS so a stale writer can never overwrite a newer state. `findCardParts` reads the
 * cards of a paused turn from `messages` for the MCP `get_turn` tool.
 */
import { Inject, Injectable } from "@nestjs/common";
import {
	type BuilderThinking,
	type BuilderTurnAction,
	type BuilderTurnMode,
	type BuilderTurnStatus,
	type ComposerMetadata,
	type FileRef,
	type PreviewTarget,
	type SecurityFixTarget,
	type TurnQuestionAnswer,
	type TurnSecretAnswer,
	turnApprovalDataPartSchema,
	turnPlanDataPartSchema,
	turnQuestionDataPartSchema,
} from "@wandit/contracts";
import {
	alias,
	and,
	asc,
	desc,
	eq,
	inArray,
	isNull,
	lt,
	notInArray,
	sql,
} from "@wandit/db";
import { builderTurns } from "@wandit/db/schema/builder-turns";
import { messages } from "@wandit/db/schema/chats";
import { projects } from "@wandit/db/schema/projects";
import { z } from "zod";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import { BuilderTurnActiveError } from "../../domain/errors/builder-turn-active.error";
import type { HarnessKind } from "../../domain/ports/builder-harness";
import {
	CHAT_ACTIVE_TURN_STATUSES,
	PROJECT_ACTIVE_TURN_STATUSES,
	TERMINAL_TURN_STATUSES,
} from "../../domain/turn-queue";

/** One `builder_turns` row. */
export type BuilderTurnRow = typeof builderTurns.$inferSelect;

/** The process that owns a turn run; see `builderTurnRunner` in the schema. */
export type BuilderTurnRunner = BuilderTurnRow["runner"];

/** Page size for cursor-paged active-turn reconciliation queries. */
export const RECONCILE_ACTIVE_PAGE_SIZE = 100;

/** Cursor of the last row returned by a paged active-turn query, ordered by `(createdAt, id)`. */
export type ActiveTurnCursor = {
	/** `created_at` of the last row on the previous page. */
	createdAt: Date;
	/** `id` of the last row on the previous page, tie-breaker for equal timestamps. */
	id: string;
};

// The card parts that pause a turn. The builder-turn task writes them into the assistant message.
const turnCardPartSchema = z.discriminatedUnion("type", [
	turnQuestionDataPartSchema,
	turnApprovalDataPartSchema,
	turnPlanDataPartSchema,
]);

/** One card of a turn: a `data-question`, a `data-approval`, or a `data-plan` part. */
export type TurnCardPart = z.infer<typeof turnCardPartSchema>;

/**
 * The frozen request snapshot stored in `spec` at queue time. The task
 * reads it back; later edits of the chat never change what a turn meant.
 */
export type BuilderTurnSpec = {
	/** The answer to a `data-approval` card. */
	approval?: { approvalId: string; approved: boolean };
	/**
	 * The answers to the `data-question` cards, one per question. Empty when
	 * the user sent a plain message; the message then answers the cards.
	 */
	answers: TurnQuestionAnswer[];
	/** The answer to an open `data-secret-request` card (names only, never values). */
	secretAnswer?: TurnSecretAnswer;
	/** Attachment refs the user sent with the prompt, in composer order. */
	attachments: FileRef[];
	/** Composer metadata (mode, skills); null when the user sent none. */
	composer: ComposerMetadata | null;
	/** The user prompt text; may be empty when attachments carry the turn. */
	message: string;
	/** Elements the user picked in the preview, in pick order. Empty without a pick. */
	targets: PreviewTarget[];
	/** `plan` for a Plan Mode turn (interview and plan, no file change), else `build`. */
	mode: BuilderTurnMode;
	/** Thinking level of the turn. The runtime puts it in the proxy token, and the proxy maps it to an effort. */
	thinking: BuilderThinking;
	/** The @-tag of the sources menu. The runtime forces that action. Absent without a tag. */
	action?: BuilderTurnAction;
	/** Security findings targeted by a fix turn from the Security panel. Absent on normal turns. */
	securityFix?: SecurityFixTarget;
};

/** Mutable columns `transition` may patch besides `status` itself. */
export type BuilderTurnPatch = Partial<
	Pick<
		BuilderTurnRow,
		| "cacheReadTokens"
		| "cacheWriteTokens"
		| "completedAt"
		| "credits"
		| "error"
		| "failureCode"
		| "failureKind"
		| "failureProvider"
		| "failureProviderMessage"
		| "failureRequestId"
		| "failureSource"
		| "harness"
		| "inputCommitSha"
		| "inputTokens"
		| "model"
		| "outputCommitSha"
		| "outputTokens"
		| "sentryEventId"
		| "sessionId"
		| "startedAt"
		| "triggerRunId"
	>
>;

/** Failure details the task records when a turn dies. */
export type BuilderTurnFailure = {
	/** Human-readable reason shown on the turn card. */
	error: string;
	failureCode: string | null;
	failureKind: string | null;
	failureProvider: string | null;
	failureProviderMessage: string | null;
	failureRequestId: string | null;
	failureSource: string | null;
	sentryEventId: string | null;
};

/** Usage numbers the task reports back for settlement (WANDIT-174). */
export type BuilderTurnUsage = {
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Settled cost so far, in centi-credits (1 credit = 100 cc). */
	credits: number;
	harness: HarnessKind;
	inputTokens: number;
	model: string | null;
	outputTokens: number;
};

@Injectable()
export class BuilderTurnsRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/**
	 * Inserts one turn row and allocates `turnNumber = max + 1` per project.
	 * The `SELECT ... FOR UPDATE` on the project row serializes allocation:
	 * two concurrent creates of one project cannot read the same max.
	 * `replayed` is true when `(chatId, requestKey)` already existed — a
	 * retried submit adopts the earlier row instead of making a twin.
	 * Throws `BuilderTurnActiveError` when the active-slot index rejects a
	 * `queued` insert.
	 */
	async create(input: {
		chatId: string;
		harness: HarnessKind;
		/** Server-generated uuid; the caller needs it before the row exists
		 * for the metering idempotency key. */
		id: string;
		messageId: string;
		model: string | null;
		organizationId: string | null;
		projectId: string;
		/** Dedupe key of the submit: the generated turn id, or `mcp:<clientId>:<userId>:<requestKey>` from the MCP `send_prompt` tool. */
		requestKey: string;
		sessionId: string;
		spec: BuilderTurnSpec;
		status: "queued" | "waiting";
		userId: string;
	}): Promise<{ replayed: boolean; turn: BuilderTurnRow }> {
		try {
			const turn = await this.db.transaction(async (tx) => {
				// Serialize turn-number allocation per project on the project row.
				await tx
					.select({ id: projects.id })
					.from(projects)
					.where(eq(projects.id, input.projectId))
					.for("update");

				const [maxRow] = await tx
					.select({
						max: sql<number>`coalesce(max(${builderTurns.turnNumber}), 0)::int`,
					})
					.from(builderTurns)
					.where(eq(builderTurns.projectId, input.projectId));

				const [row] = await tx
					.insert(builderTurns)
					.values({
						chatId: input.chatId,
						harness: input.harness,
						id: input.id,
						messageId: input.messageId,
						model: input.model,
						organizationId: input.organizationId,
						projectId: input.projectId,
						requestKey: input.requestKey,
						sessionId: input.sessionId,
						spec: input.spec,
						status: input.status,
						turnNumber: (maxRow?.max ?? 0) + 1,
						userId: input.userId,
					})
					.returning();

				if (!row) {
					throw new Error("Builder turn insert did not return a row");
				}

				return row;
			});

			return { replayed: false, turn };
		} catch (error) {
			if (!isUniqueViolation(error)) {
				throw error;
			}

			// The (chatId, requestKey) index proves this submit ran before:
			// adopt the existing row so a retried POST is idempotent.
			const existing = await this.findByRequestKey(
				input.chatId,
				input.requestKey,
			);
			if (existing) {
				return { replayed: true, turn: existing };
			}

			// The only remaining unique write the insert touches is the
			// active-project index: a queued row landed while the slot was
			// taken (or a promotion raced us).
			throw new BuilderTurnActiveError();
		}
	}

	/** The row, or null. Callers check `projectId` for cross-project access. */
	async findById(turnId: string): Promise<BuilderTurnRow | null> {
		const [row] = await this.db
			.select()
			.from(builderTurns)
			.where(eq(builderTurns.id, turnId))
			.limit(1);

		return row ?? null;
	}

	/**
	 * The card parts of the newest assistant message of the turn, answered or not.
	 * The jsonb column has no type, so each part is parsed. Other parts and old card shapes are skipped.
	 */
	async findCardParts(turnId: string): Promise<TurnCardPart[]> {
		const [row] = await this.db
			.select({ parts: messages.parts })
			.from(messages)
			.where(and(eq(messages.turnId, turnId), eq(messages.role, "assistant")))
			.orderBy(desc(messages.createdAt))
			.limit(1);
		const parts = z.array(z.unknown()).safeParse(row?.parts);
		if (!parts.success) {
			return [];
		}
		return parts.data.flatMap((part) => {
			const card = turnCardPartSchema.safeParse(part);
			return card.success ? [card.data] : [];
		});
	}

	/** The row holding a Trigger.dev run id, used by run-side callbacks. */
	async findByTriggerRunId(runId: string): Promise<BuilderTurnRow | null> {
		const [row] = await this.db
			.select()
			.from(builderTurns)
			.where(eq(builderTurns.triggerRunId, runId))
			.limit(1);

		return row ?? null;
	}

	/** The row a retried submit produced, or null. */
	async findByRequestKey(
		chatId: string,
		requestKey: string,
	): Promise<BuilderTurnRow | null> {
		const [row] = await this.db
			.select()
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.chatId, chatId),
					eq(builderTurns.requestKey, requestKey),
				),
			)
			.limit(1);

		return row ?? null;
	}

	/** The single active row of a project (queued/running/cancelling). */
	async findActiveForProject(
		projectId: string,
	): Promise<BuilderTurnRow | null> {
		const [row] = await this.db
			.select()
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.projectId, projectId),
					inArray(builderTurns.status, [...PROJECT_ACTIVE_TURN_STATUSES]),
				),
			)
			.limit(1);

		return row ?? null;
	}

	/**
	 * The rows of one chat whose answer still streams: the active slot plus
	 * parked `waiting` rows. The history filter hides their assistant rows.
	 */
	async findActiveForChat(chatId: string): Promise<BuilderTurnRow[]> {
		return this.db
			.select()
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.chatId, chatId),
					inArray(builderTurns.status, [...CHAT_ACTIVE_TURN_STATUSES]),
				),
			);
	}

	/**
	 * The locked model of a chat: the model of its newest turn that has one,
	 * or null before the first turn. `TurnsService.create` refuses a model
	 * of another tier with it (baseModelIdOf). The chat list reads the same rule in SQL.
	 */
	async findLockedModelByChat(chatId: string): Promise<string | null> {
		const [row] = await this.db
			.select({ model: builderTurns.model })
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.chatId, chatId),
					sql`${builderTurns.model} is not null`,
				),
			)
			.orderBy(desc(builderTurns.turnNumber))
			.limit(1);

		return row?.model ?? null;
	}

	/**
	 * The oldest parked `waiting` row of a project, or null. `create` reads
	 * it before the lock so a new submit parks behind a stranded queue
	 * instead of jumping it.
	 */
	async findOldestWaiting(projectId: string): Promise<BuilderTurnRow | null> {
		const [row] = await this.db
			.select()
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.projectId, projectId),
					eq(builderTurns.status, "waiting"),
				),
			)
			.orderBy(asc(builderTurns.turnNumber))
			.limit(1);

		return row ?? null;
	}

	/**
	 * The oldest row of a project paused on a user answer (`data-question`
	 * or `data-approval` card) whose chat still exists, or null. The API
	 * reads it to block a new turn with a 409 while an approval card waits.
	 * The task moves it to `succeeded` when the answer turn starts.
	 */
	async findWaitingForUser(projectId: string): Promise<BuilderTurnRow | null> {
		const [row] = await this.db
			.select()
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.projectId, projectId),
					inArray(builderTurns.status, [
						"waiting_for_answer",
						"waiting_for_approval",
					]),
					// Deleting a chat nulls `chat_id`; an orphan paused card must not brick the project.
					sql`${builderTurns.chatId} is not null`,
				),
			)
			.orderBy(asc(builderTurns.turnNumber))
			.limit(1);

		return row ?? null;
	}

	/**
	 * The conversation that holds a project, or null. It holds the project
	 * while one of its turns is queued, parked, running, cancelling, or paused
	 * on a card. `TurnsService` refuses another conversation with it.
	 */
	async findBusyChatId(projectId: string): Promise<string | null> {
		const [row] = await this.db
			.select({ chatId: builderTurns.chatId })
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.projectId, projectId),
					notInArray(builderTurns.status, [...TERMINAL_TURN_STATUSES]),
					sql`${builderTurns.chatId} is not null`,
				),
			)
			.orderBy(asc(builderTurns.turnNumber))
			.limit(1);

		return row?.chatId ?? null;
	}

	/**
	 * CAS `queued` → `running`; also binds the Trigger run id. The run id
	 * clause accepts the API-written id so a claim after `setTriggerRunId`
	 * still lands; a foreign run id can never claim the row. A row the API
	 * gave to the harness host is not the Trigger run's to claim.
	 */
	async claimRunning(turnId: string, triggerRunId: string): Promise<boolean> {
		const [row] = await this.db
			.update(builderTurns)
			.set({
				startedAt: new Date(),
				status: "running",
				triggerRunId,
			})
			.where(
				and(
					eq(builderTurns.id, turnId),
					eq(builderTurns.status, "queued"),
					eq(builderTurns.runner, "trigger"),
					sql`(${builderTurns.triggerRunId} is null or ${builderTurns.triggerRunId} = ${triggerRunId})`,
				),
			)
			.returning({ id: builderTurns.id });

		return row !== undefined;
	}

	/**
	 * CAS `queued` → `running` for a row the API gave to the harness host.
	 * The host runs it in its own process, so no run id is bound.
	 */
	async claimRunningOnHost(turnId: string): Promise<boolean> {
		const [row] = await this.db
			.update(builderTurns)
			.set({ startedAt: new Date(), status: "running" })
			.where(
				and(
					eq(builderTurns.id, turnId),
					eq(builderTurns.status, "queued"),
					eq(builderTurns.runner, "host"),
				),
			)
			.returning({ id: builderTurns.id });

		return row !== undefined;
	}

	/**
	 * CAS of the runner of a `queued` row that no run claimed yet. The API
	 * moves it to `host` before the host call, and back to `trigger` when the
	 * host call fails. False means the other path already claimed the row.
	 */
	async assignRunner(
		turnId: string,
		from: BuilderTurnRunner,
		to: BuilderTurnRunner,
	): Promise<boolean> {
		const [row] = await this.db
			.update(builderTurns)
			.set({ runner: to })
			.where(
				and(
					eq(builderTurns.id, turnId),
					eq(builderTurns.status, "queued"),
					eq(builderTurns.runner, from),
					isNull(builderTurns.triggerRunId),
				),
			)
			.returning({ id: builderTurns.id });

		return row !== undefined;
	}

	/**
	 * Host-owned rows that still hold the project slot, oldest first.
	 * Without `olderThan`, the host recovery sweep reads every live row.
	 * With `olderThan`, `reconcile-builder-turns` pages rows older than that
	 * cutoff with `cursor`, up to `RECONCILE_ACTIVE_PAGE_SIZE` per page.
	 */
	async findHostOwnedActive(
		olderThan?: Date,
		cursor?: ActiveTurnCursor,
	): Promise<BuilderTurnRow[]> {
		const predicates = [
			eq(builderTurns.runner, "host"),
			inArray(builderTurns.status, [...PROJECT_ACTIVE_TURN_STATUSES]),
		];
		if (olderThan !== undefined) {
			predicates.push(
				sql`coalesce(${builderTurns.startedAt}, ${builderTurns.createdAt}) < ${olderThan.toISOString()}::timestamptz`,
			);
		}
		if (cursor !== undefined) {
			predicates.push(
				sql`(${builderTurns.createdAt}, ${builderTurns.id}) > (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id})`,
			);
		}
		const query = this.db
			.select()
			.from(builderTurns)
			.where(and(...predicates))
			.orderBy(asc(builderTurns.createdAt), asc(builderTurns.id));
		return olderThan === undefined && cursor === undefined
			? query
			: query.limit(RECONCILE_ACTIVE_PAGE_SIZE);
	}

	/**
	 * Trigger-owned rows that hold the project slot since before `olderThan`,
	 * oldest first, up to `RECONCILE_ACTIVE_PAGE_SIZE` per page.
	 * `reconcile-builder-turns` pages through them with `cursor` to end turns
	 * whose run died. The age counts from the claim, or from the create.
	 */
	async findTriggerOwnedActive(
		olderThan: Date,
		cursor?: ActiveTurnCursor,
	): Promise<BuilderTurnRow[]> {
		const predicates = [
			eq(builderTurns.runner, "trigger"),
			inArray(builderTurns.status, [...PROJECT_ACTIVE_TURN_STATUSES]),
			sql`coalesce(${builderTurns.startedAt}, ${builderTurns.createdAt}) < ${olderThan.toISOString()}::timestamptz`,
		];
		if (cursor !== undefined) {
			predicates.push(
				sql`(${builderTurns.createdAt}, ${builderTurns.id}) > (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id})`,
			);
		}
		return this.db
			.select()
			.from(builderTurns)
			.where(and(...predicates))
			.orderBy(asc(builderTurns.createdAt), asc(builderTurns.id))
			.limit(RECONCILE_ACTIVE_PAGE_SIZE);
	}

	/**
	 * Projects with a `waiting` row older than `olderThan` and no active row,
	 * oldest first. A failed promotion leaves them so; `reconcile-builder-turns`
	 * promotes them. A row parked behind an open card (X1) is not stranded.
	 */
	async findProjectsWithStrandedWaiting(olderThan: Date): Promise<string[]> {
		const active = alias(builderTurns, "active");
		const activeRow = this.db
			.select({ id: active.id })
			.from(active)
			.where(
				and(
					eq(active.projectId, builderTurns.projectId),
					inArray(active.status, [...PROJECT_ACTIVE_TURN_STATUSES]),
				),
			);
		const rows = await this.db
			.select({ projectId: builderTurns.projectId })
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.status, "waiting"),
					lt(builderTurns.createdAt, olderThan),
					sql`not exists (${activeRow})`,
					sql`not exists (${this.openCardSentAfter()})`,
				),
			)
			.groupBy(builderTurns.projectId)
			.orderBy(sql`min(${builderTurns.createdAt})`)
			// LIMIT: 100 projects per sweep. Upgrade: page with a cursor.
			.limit(100);

		return rows.map((row) => row.projectId);
	}

	/**
	 * Generic CAS: sets `to` and `patch` only while the row sits in `from`.
	 * Returns false when the row moved on — the caller then re-reads truth.
	 * A move into an active status can hit `builder_turns_active_project_uq`
	 * when another row took the slot first. That 23505 is a lost CAS, so
	 * the method answers false instead of a 500.
	 */
	async transition(
		turnId: string,
		from: BuilderTurnStatus[],
		to: BuilderTurnStatus,
		patch?: BuilderTurnPatch,
	): Promise<boolean> {
		try {
			const [row] = await this.db
				.update(builderTurns)
				.set({ ...patch, status: to })
				.where(
					and(eq(builderTurns.id, turnId), inArray(builderTurns.status, from)),
				)
				.returning({ id: builderTurns.id });

			return row !== undefined;
		} catch (error) {
			if (isUniqueViolation(error)) {
				return false;
			}
			throw error;
		}
	}

	/** Stores the run id the trigger call returned. No CAS: the API writes
	 * this once, right after `tasks.trigger` answers. */
	async setTriggerRunId(turnId: string, runId: string): Promise<void> {
		await this.db
			.update(builderTurns)
			.set({ triggerRunId: runId })
			.where(eq(builderTurns.id, turnId));
	}

	/**
	 * Usage payload write. Unconditional on purpose: a canceled turn still
	 * reports real usage for settlement. Lifecycle fencing lives in the CAS
	 * methods and in `assertCurrentTurn`, which the task runs before writes.
	 */
	async recordUsage(turnId: string, usage: BuilderTurnUsage): Promise<void> {
		await this.db
			.update(builderTurns)
			.set({
				cacheReadTokens: usage.cacheReadTokens,
				cacheWriteTokens: usage.cacheWriteTokens,
				credits: usage.credits,
				harness: usage.harness,
				inputTokens: usage.inputTokens,
				model: usage.model,
				outputTokens: usage.outputTokens,
			})
			.where(eq(builderTurns.id, turnId));
	}

	/**
	 * Stores the Trigger.dev cost of the run in USD micros. The cleanup tail
	 * of the turn runtime calls it; no credit debit reads the column.
	 */
	async recordComputeCost(
		turnId: string,
		computeUsdMicros: number,
	): Promise<void> {
		await this.db
			.update(builderTurns)
			.set({ computeUsdMicros })
			.where(eq(builderTurns.id, turnId));
	}

	/**
	 * Terminal write of a finished run. CAS from `running` or `cancelling`
	 * (a cancel may still let the task commit its wip state first).
	 */
	async complete(
		turnId: string,
		input: {
			completedAt: Date;
			outputCommitSha: string | null;
			status: BuilderTurnStatus;
		},
	): Promise<boolean> {
		const [row] = await this.db
			.update(builderTurns)
			.set({
				completedAt: input.completedAt,
				outputCommitSha: input.outputCommitSha,
				status: input.status,
			})
			.where(
				and(
					eq(builderTurns.id, turnId),
					inArray(builderTurns.status, ["running", "cancelling"]),
				),
			)
			.returning({ id: builderTurns.id });

		return row !== undefined;
	}

	/**
	 * Terminal write of a dead run. CAS from any non-terminal status so a
	 * late `fail` can never resurrect a settled row.
	 */
	async fail(turnId: string, failure: BuilderTurnFailure): Promise<boolean> {
		const [row] = await this.db
			.update(builderTurns)
			.set({
				completedAt: new Date(),
				error: failure.error,
				failureCode: failure.failureCode,
				failureKind: failure.failureKind,
				failureProvider: failure.failureProvider,
				failureProviderMessage: failure.failureProviderMessage,
				failureRequestId: failure.failureRequestId,
				failureSource: failure.failureSource,
				sentryEventId: failure.sentryEventId,
				status: "failed",
			})
			.where(
				and(
					eq(builderTurns.id, turnId),
					notInArray(builderTurns.status, [...TERMINAL_TURN_STATUSES]),
				),
			)
			.returning({ id: builderTurns.id });

		return row !== undefined;
	}

	/**
	 * Moves the oldest `waiting` row of a project to `queued` and returns it.
	 * Returns null when no row waits or when the active slot is still taken —
	 * the 23505 of `builder_turns_active_project_uq` then lands here. A row
	 * sent before an open question or approval card stays parked (X1).
	 */
	async promoteOldestWaiting(
		projectId: string,
	): Promise<BuilderTurnRow | null> {
		try {
			const oldestWaiting = this.db
				.select({ id: builderTurns.id })
				.from(builderTurns)
				.where(
					and(
						eq(builderTurns.projectId, projectId),
						eq(builderTurns.status, "waiting"),
						sql`not exists (${this.openCardSentAfter()})`,
					),
				)
				.orderBy(asc(builderTurns.turnNumber))
				.limit(1);

			// The extra status='waiting' clause re-checks under the subquery:
			// a row that flipped between the read and the write stays put.
			const [row] = await this.db
				.update(builderTurns)
				.set({ status: "queued" })
				.where(
					and(
						eq(builderTurns.id, oldestWaiting),
						eq(builderTurns.status, "waiting"),
					),
				)
				.returning();

			return row ?? null;
		} catch (error) {
			if (isUniqueViolation(error)) {
				// An active row exists: the slot was not free after all.
				return null;
			}
			throw error;
		}
	}

	/**
	 * Subquery: an open card of the same project paused at or after the outer
	 * `builder_turns` row was sent. Wrap it in `not exists` to skip that row.
	 */
	private openCardSentAfter() {
		// X1: the next turn after a card pause answers the card. A row the
		// user sent before the card existed must not become that answer, so
		// it stays parked until the card is answered or canceled. A row sent
		// after the pause is the answer and goes first. The pause time is the
		// `completed_at` of the paused row.
		const paused = alias(builderTurns, "paused");
		return this.db
			.select({ id: paused.id })
			.from(paused)
			.where(
				and(
					eq(paused.projectId, builderTurns.projectId),
					inArray(paused.status, [
						"waiting_for_answer",
						"waiting_for_approval",
					]),
					sql`(${paused.completedAt} is null or ${paused.completedAt} >= ${builderTurns.createdAt})`,
				),
			);
	}

	/**
	 * Turn number of the row that holds the project slot; 0 when the slot
	 * is free. A `waiting` row never counts: `create` gives it `max + 1`
	 * while an older turn still runs, and that turn must keep its fence.
	 */
	async currentTurnNumber(projectId: string): Promise<number> {
		const [row] = await this.db
			.select({
				max: sql<number>`coalesce(max(${builderTurns.turnNumber}), 0)::int`,
			})
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.projectId, projectId),
					inArray(builderTurns.status, [...PROJECT_ACTIVE_TURN_STATUSES]),
				),
			);

		return row?.max ?? 0;
	}

	/**
	 * The chat of the newest turn of a project that a runner claimed before
	 * turn `turnNumber`, or null. A turn of a deleted chat also answers null.
	 * The `builder-turn` task reads it: that chat owns the one sandbox bridge.
	 */
	async findPreviousRunChatId(
		projectId: string,
		turnNumber: number,
	): Promise<string | null> {
		const [row] = await this.db
			.select({ chatId: builderTurns.chatId })
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.projectId, projectId),
					lt(builderTurns.turnNumber, turnNumber),
					// A row with no start time never ran: it was canceled or
					// failed while it waited, so it started no bridge.
					sql`${builderTurns.startedAt} is not null`,
				),
			)
			.orderBy(desc(builderTurns.turnNumber))
			.limit(1);

		return row?.chatId ?? null;
	}
}

/**
 * Postgres unique_violation (23505) probe. Drizzle wraps the driver error,
 * so the check walks the cause chain rather than trusting one shape.
 * Shared with `turns.service.ts` for the session-create race.
 */
export function isUniqueViolation(error: unknown): boolean {
	let current: unknown = error;

	// LIMIT: 5 causes. Upgrade: loop until no cause.
	for (let depth = 0; depth < 5 && current; depth += 1) {
		if (
			typeof current === "object" &&
			current !== null &&
			"code" in current &&
			current.code === "23505"
		) {
			return true;
		}
		current =
			typeof current === "object" && current !== null && "cause" in current
				? current.cause
				: undefined;
	}

	return false;
}
