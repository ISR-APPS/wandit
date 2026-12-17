/**
 * Database helper for chats and messages.
 *
 * Repository means: keep SQL/database details here, not inside services.
 *
 * The API and the V2 `builder-turn` task use it. The V1 worker has its own
 * repository for writing the final assistant message. The V2 conversation
 * list also reads the locked model of each chat from `builder_turns`.
 */
// `@Injectable()` lets Nest create and inject this repository.
import { Inject, Injectable } from "@nestjs/common";
import type {
	BuilderTurnAction,
	ChatUsageResponse,
	ComposerMetadata,
	FileRef,
	PreviewTarget,
	TurnAssistantMessageMetadata,
} from "@wandit/contracts";
// Drizzle is the TypeScript SQL builder/ORM used in this project.
import {
	and,
	asc,
	desc,
	eq,
	isNull,
	lt,
	ne,
	notInArray,
	or,
	type SQL,
	sql,
	stripNulCharacters,
} from "@wandit/db";
import { builderTurns } from "@wandit/db/schema/builder-turns";
import { chats, messages } from "@wandit/db/schema/chats";
import { projects } from "@wandit/db/schema/projects";
import type { UIMessage } from "ai";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import {
	type ProjectScope,
	projectScopePredicate,
} from "../../../projects/domain/project-scope";

// Small shape returned after access checks. userId is the project creator
// (provenance) — in org scope it may differ from the acting member.
export type OwnedChatRow = {
	id: string;
	projectId: string;
	userId: string;
};

// Type of one row from the messages table.
export type InsertedMessageRow = typeof messages.$inferSelect;

/** One row of `listRecentTexts` or `listFirstTexts`: the message id, its role, and its text parts joined. */
export type ChatMessageText = Pick<InsertedMessageRow, "id" | "role"> & {
	text: string;
};

/**
 * One row of `listProjectChats`: a conversation of a V2 project.
 * The V2 conversation list maps it to the `ProjectChat` contract.
 */
export type ProjectChatRow = Pick<
	typeof chats.$inferSelect,
	"createdAt" | "id"
> & {
	/** `createdAt` of the newest message. Null while the chat has no message. */
	lastMessageAt: Date | null;
	/** Text of the first user message, at most 80 characters. Null without a user message or without text. */
	title: string | null;
	/** Locked model of the chat: the model of its newest turn that has one. Null before the first turn. */
	model: string | null;
};

// Product rule: a conversation title is the first user message, cut to 80 characters.
const CHAT_TITLE_MAX_CHARS = 80;

// The text parts of one `messages` row, joined by a line break. A row that has no text part gives ''.
const MESSAGE_TEXT_SQL = sql<string>`coalesce((select string_agg(part->>'text', E'\\n') from jsonb_array_elements(case when jsonb_typeof(${messages.parts}) = 'array' then ${messages.parts} else '[]'::jsonb end) as part where part->>'type' = 'text'), '')`;

// The `data-action` part of a user row as one line, like "[@Web search]". Null without the part.
// The labels are the English menu names: the recap reader is the agent, not the user.
const MESSAGE_ACTION_LINE_SQL = sql<
	string | null
>`(select '[@' || case part->'data'->>'kind' when 'web_search' then 'Web search' when 'deep_search' then 'Deep search' when 'clone_site' then 'Clone website: ' || (part->'data'->>'url') end || ']' from jsonb_array_elements(case when jsonb_typeof(${messages.parts}) = 'array' then ${messages.parts} else '[]'::jsonb end) as part where part->>'type' = 'data-action' limit 1)`;

type UiMessageToInsert = {
	id: string;
	metadata?: unknown;
	parts: unknown[];
	role: "user" | "assistant";
};

export type MessageFailureColumns = {
	failureKind: string | null;
	failureProvider: string | null;
	failureProviderMessage: string | null;
	failureRequestId: string | null;
	failureSource: string | null;
	sentryEventId: string | null;
};

type ChatUsageDbRow = {
	cache_read_tokens: number | string | null;
	cache_write_tokens: number | string | null;
	cost_usd_micros: number | string | null;
	credits_centi: number | string | null;
	input_tokens: number | string | null;
	output_tokens: number | string | null;
};

@Injectable()
// Database adapter around the chats/messages tables.
export class ChatsRepository {
	// DATABASE is the Nest token for the Drizzle database connection.
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	// Find a chat only if its project is accessible in this workspace scope.
	async findAccessibleChatById(
		scope: ProjectScope,
		chatId: string,
	): Promise<OwnedChatRow | null> {
		// chats -> projects -> scope predicate. This join proves access.
		const [row] = await this.db
			.select({
				id: chats.id,
				projectId: chats.projectId,
				userId: projects.userId,
			})
			.from(chats)
			.innerJoin(projects, eq(projects.id, chats.projectId))
			.where(
				and(
					eq(chats.id, chatId),
					projectScopePredicate(scope),
					isNull(projects.deletedAt),
				),
			)
			.limit(1);

		// Drizzle returns an array. No row means null.
		return row ?? null;
	}

	// Find the first chat for a project accessible in this workspace scope.
	async findAccessibleChatByProjectId(
		scope: ProjectScope,
		projectId: string,
	): Promise<OwnedChatRow | null> {
		// projectId is not unique, so choose the oldest chat if there are many.
		const [row] = await this.db
			.select({
				id: chats.id,
				projectId: chats.projectId,
				userId: projects.userId,
			})
			.from(chats)
			.innerJoin(projects, eq(projects.id, chats.projectId))
			.where(
				and(
					eq(chats.projectId, projectId),
					projectScopePredicate(scope),
					isNull(projects.deletedAt),
				),
			)
			.orderBy(asc(chats.createdAt))
			.limit(1);

		return row ?? null;
	}

	/**
	 * All conversations of one project, the most recent activity first.
	 * Activity is the date of the newest message, else the date of the chat.
	 * The caller proves the project scope first.
	 */
	listProjectChats(projectId: string): Promise<ProjectChatRow[]> {
		const firstUserMessage = this.db
			.select({
				// A message with only attachments has no text: '' becomes null.
				title: sql<
					string | null
				>`nullif(left(btrim(${MESSAGE_TEXT_SQL}), ${CHAT_TITLE_MAX_CHARS}), '')`.as(
					"title",
				),
			})
			.from(messages)
			.where(and(eq(messages.chatId, chats.id), eq(messages.role, "user")))
			.orderBy(asc(messages.seq))
			.limit(1)
			.as("first_user_message");
		const newestMessage = this.db
			.select({ createdAt: messages.createdAt })
			.from(messages)
			.where(eq(messages.chatId, chats.id))
			.orderBy(desc(messages.seq))
			.limit(1)
			.as("newest_message");
		// The same rule as `BuilderTurnsRepository.findLockedModelByChat`.
		const lockedModel = this.db
			.select({ model: builderTurns.model })
			.from(builderTurns)
			.where(
				and(
					eq(builderTurns.chatId, chats.id),
					sql`${builderTurns.model} is not null`,
				),
			)
			.orderBy(desc(builderTurns.turnNumber))
			.limit(1)
			.as("locked_model");

		// LIMIT: one answer holds all chats, with three index reads per chat. Fine for hundreds of chats per project. Upgrade: a cursor on the activity date.
		return this.db
			.select({
				createdAt: chats.createdAt,
				id: chats.id,
				lastMessageAt: newestMessage.createdAt,
				model: lockedModel.model,
				title: firstUserMessage.title,
			})
			.from(chats)
			.leftJoinLateral(firstUserMessage, sql`true`)
			.leftJoinLateral(newestMessage, sql`true`)
			.leftJoinLateral(lockedModel, sql`true`)
			.where(eq(chats.projectId, projectId))
			.orderBy(
				desc(sql`coalesce(${newestMessage.createdAt}, ${chats.createdAt})`),
			);
	}

	/**
	 * The newest chat of a project that has no message, or null. The V2
	 * "new conversation" route answers it, so a second click adds no row.
	 */
	async findEmptyProjectChat(
		projectId: string,
	): Promise<Pick<ProjectChatRow, "createdAt" | "id"> | null> {
		const anyMessage = this.db
			.select({ id: messages.id })
			.from(messages)
			.where(eq(messages.chatId, chats.id));
		const [row] = await this.db
			.select({ createdAt: chats.createdAt, id: chats.id })
			.from(chats)
			.where(
				and(eq(chats.projectId, projectId), sql`not exists (${anyMessage})`),
			)
			.orderBy(desc(chats.createdAt))
			.limit(1);

		return row ?? null;
	}

	/**
	 * Inserts one empty chat for a project. The caller proves the project
	 * scope first. Throws when the insert returns no row.
	 */
	async createProjectChat(
		projectId: string,
	): Promise<Pick<ProjectChatRow, "createdAt" | "id">> {
		const [row] = await this.db
			.insert(chats)
			.values({ projectId })
			.returning({ createdAt: chats.createdAt, id: chats.id });
		if (!row) {
			throw new Error("Chat insert did not return a row");
		}

		return row;
	}

	/**
	 * The last `limit` messages of a chat, newest first, as plain text: the
	 * @-tag line, then the text parts joined. The builder-turn task reads it for the
	 * recap of a lost agent session. Assistant rows hold 44–80 KB of parts,
	 * so the database extracts the text and the row count has a limit (X6).
	 */
	listRecentTexts(chatId: string, limit: number): Promise<ChatMessageText[]> {
		return this.db
			.select({
				id: messages.id,
				role: messages.role,
				// A clone tag can be the whole message, so the recap keeps the tag line.
				// `concat_ws` skips a null line, and gives '' when both lines are null.
				text: sql<string>`concat_ws(E'\\n', ${MESSAGE_ACTION_LINE_SQL}, nullif(${MESSAGE_TEXT_SQL}, ''))`,
			})
			.from(messages)
			.where(eq(messages.chatId, chatId))
			.orderBy(desc(messages.seq))
			.limit(limit);
	}

	/**
	 * The oldest `limit` messages of one chat, oldest first, with their text parts joined.
	 * The MCP `create_project` replay reads the first prompt, its age, and the first reply with it.
	 */
	listFirstTexts(
		chatId: string,
		limit: number,
	): Promise<(ChatMessageText & Pick<InsertedMessageRow, "createdAt">)[]> {
		return this.db
			.select({
				createdAt: messages.createdAt,
				id: messages.id,
				role: messages.role,
				text: MESSAGE_TEXT_SQL,
			})
			.from(messages)
			.where(eq(messages.chatId, chatId))
			.orderBy(asc(messages.seq))
			.limit(limit);
	}

	// Return chat messages in insertion order.
	listMessages(chatId: string): Promise<InsertedMessageRow[]> {
		return this.db
			.select()
			.from(messages)
			.where(eq(messages.chatId, chatId))
			.orderBy(asc(messages.seq));
	}

	/**
	 * Rows of the V2 history route (WANDIT-204): older than `beforeSeq`,
	 * newest first, at most `limit + 1`. The extra row tells the caller that
	 * an older page exists. The `messages_chatId_seq_idx` index serves it.
	 */
	listHistoryRows(
		chatId: string,
		options: {
			/** `seq` of the oldest row of the newer page; undefined reads the newest page. */
			beforeSeq?: number;
			/** Rows of one page, without the extra row. */
			limit: number;
			/** Ids of the `builder_turns` rows whose answer still streams. */
			hiddenTurnIds: readonly string[];
		},
	): Promise<InsertedMessageRow[]> {
		const predicates: (SQL | undefined)[] = [eq(messages.chatId, chatId)];
		if (options.beforeSeq !== undefined) {
			predicates.push(lt(messages.seq, options.beforeSeq));
		}
		if (options.hiddenTurnIds.length > 0) {
			// D20: a turn that is not terminal streams its answer over SSE, so its
			// stored row stays hidden. The filter runs before the LIMIT, so a page stays full.
			predicates.push(
				or(
					ne(messages.role, "assistant"),
					isNull(messages.turnId),
					notInArray(messages.turnId, [...options.hiddenTurnIds]),
				),
			);
		}

		return this.db
			.select()
			.from(messages)
			.where(and(...predicates))
			.orderBy(desc(messages.seq))
			.limit(options.limit + 1);
	}

	async getUsage(chatId: string): Promise<ChatUsageResponse> {
		const result = await this.db.execute<ChatUsageDbRow>(sql`
			select
				sum(e.input_tokens)::bigint as input_tokens,
				sum(e.output_tokens)::bigint as output_tokens,
				sum(e.cache_read_tokens)::bigint as cache_read_tokens,
				sum(e.cache_write_tokens)::bigint as cache_write_tokens,
				sum(
					coalesce(e.reconciled_cost_usd_micros, e.estimated_cost_usd_micros)
				)::bigint as cost_usd_micros,
				sum(coalesce(e.final_credits, e.reserved_credits))::bigint as credits_centi
			from ai_usage_events e
			where
				e.chat_id = ${chatId}::uuid
				or e.parent_event_id in (
					select parent_event.id
					from ai_usage_events parent_event
					where parent_event.chat_id = ${chatId}::uuid
				)
		`);
		const row = result.rows[0];

		return {
			inputTokens: toNullableNumber(row?.input_tokens),
			outputTokens: toNullableNumber(row?.output_tokens),
			cacheReadTokens: toNullableNumber(row?.cache_read_tokens),
			cacheWriteTokens: toNullableNumber(row?.cache_write_tokens),
			costUsdMicros: toNullableNumber(row?.cost_usd_micros),
			creditsCenti: toNullableNumber(row?.credits_centi),
		};
	}

	// Ids of already-persisted messages: server-hydrated history, as opposed
	// to new content the current request is submitting for the first time.
	async listMessageIds(chatId: string): Promise<Set<string>> {
		const rows = await this.db
			.select({ id: messages.id })
			.from(messages)
			.where(eq(messages.chatId, chatId));

		return new Set(rows.map((row) => row.id));
	}

	// Save the user's prompt before queueing the worker job.
	async insertUserMessage(input: {
		chatId: string;
		composer?: ComposerMetadata;
		text: string;
	}): Promise<InsertedMessageRow> {
		// Messages use AI SDK "parts". For now this user message has one text part.
		const [row] = await this.db
			.insert(messages)
			.values({
				chatId: input.chatId,
				metadata: input.composer ?? null,
				parts: [
					{
						state: "done",
						text: input.text,
						type: "text",
					},
				],
				role: "user",
			})
			.returning();

		// The caller needs the message id for the queue job.
		return this.expectMessage(row);
	}

	/**
	 * V2 turn user message. Same parts layout as the project-create path —
	 * file parts BEFORE the text part — plus the `builder_turns` FK so the
	 * history filter can hide its in-flight assistant answer. The @-tag goes
	 * after the text as one `data-action` part. The elements picked in the
	 * preview go last, as one `data-targets` part. The bubble shows both after a reload.
	 */
	async insertTurnUserMessage(input: {
		/** The @-tag of the sources menu, already checked by `createTurnRequestSchema`. */
		action?: BuilderTurnAction;
		attachments?: FileRef[];
		chatId: string;
		composer?: ComposerMetadata;
		id: string;
		/** Elements picked in the preview, already checked by `createTurnRequestSchema`. */
		targets?: PreviewTarget[];
		text: string;
		turnId: string;
	}): Promise<InsertedMessageRow> {
		const [row] = await this.db
			.insert(messages)
			.values({
				chatId: input.chatId,
				id: input.id,
				metadata: input.composer ?? null,
				// Attachment file parts sit BEFORE the text part (contract §10.4);
				// attachment-only turns skip the text part entirely.
				parts: [
					...(input.attachments ?? []).map((attachment) => ({
						...(attachment.filename ? { filename: attachment.filename } : {}),
						mediaType: attachment.mediaType,
						type: "file",
						url: attachment.url,
					})),
					...(input.text.trim().length > 0
						? [
								{
									state: "done",
									text: input.text,
									type: "text",
								},
							]
						: []),
					// The `turnActionDataPartSchema` shape; the web hydration parses it.
					...(input.action !== undefined
						? [{ data: input.action, id: "action", type: "data-action" }]
						: []),
					// The `turnTargetsDataPartSchema` shape; the web hydration parses it.
					...(input.targets !== undefined && input.targets.length > 0
						? [
								{
									data: { targets: input.targets },
									id: "targets",
									type: "data-targets",
								},
							]
						: []),
				],
				role: "user",
				turnId: input.turnId,
			})
			.returning();

		return this.expectMessage(row);
	}

	/**
	 * V2 turn assistant message. Same insert shape as
	 * `insertUiMessagesIfAbsent` plus `turnId`; the id-conflict drop keeps a
	 * re-run of the end step from writing a twin row. The parts hold tool
	 * output, so the write removes U+0000, which `jsonb` refuses.
	 */
	async insertTurnAssistantMessage(input: {
		chatId: string;
		id: string;
		/**
		 * `TurnAssistantMessageMetadata`. The admin conversation view reads it;
		 * the history routes drop its `usage`. Null on a failed or canceled turn.
		 */
		metadata: TurnAssistantMessageMetadata | null;
		parts: UIMessage["parts"];
		turnId: string;
	}): Promise<void> {
		await this.db
			.insert(messages)
			.values({
				chatId: input.chatId,
				...EMPTY_FAILURE_COLUMNS,
				id: input.id,
				metadata: input.metadata,
				parts: stripNulCharacters(input.parts),
				role: "assistant",
				turnId: input.turnId,
			})
			.onConflictDoNothing({ target: messages.id });
	}

	// Insert complete UI messages without changing rows already in history.
	async insertUiMessagesIfAbsent(
		chatId: string,
		inputMessages: readonly UiMessageToInsert[],
		assistantFailure: MessageFailureColumns | null,
	): Promise<void> {
		if (inputMessages.length === 0) {
			return;
		}

		await this.db
			.insert(messages)
			.values(
				inputMessages.map((message) => {
					const failure =
						message.role === "assistant" && assistantFailure
							? assistantFailure
							: EMPTY_FAILURE_COLUMNS;

					return {
						chatId,
						...failure,
						id: message.id,
						metadata: message.metadata ?? null,
						parts: message.parts,
						role: message.role,
					};
				}),
			)
			.onConflictDoNothing({ target: messages.id });
	}

	// Write a UI message even when a row with the same id already exists.
	// Needed for tray answers: the AI SDK CONTINUES the previous assistant
	// message (same id, old parts + the answer + everything after it), so the
	// insert-if-absent above would hit the id conflict and silently drop the
	// whole continuation. Here the conflict REPLACES parts/metadata instead —
	// "excluded" is Postgres for "the row we just tried to insert".
	async upsertUiMessage(
		chatId: string,
		message: UiMessageToInsert,
		assistantFailure: MessageFailureColumns | null,
	): Promise<void> {
		const failure =
			message.role === "assistant" && assistantFailure
				? assistantFailure
				: EMPTY_FAILURE_COLUMNS;

		await this.db
			.insert(messages)
			.values({
				chatId,
				...failure,
				id: message.id,
				metadata: message.metadata ?? null,
				parts: message.parts,
				role: message.role,
			})
			.onConflictDoUpdate({
				set: {
					failureKind: sql`excluded.failure_kind`,
					failureProvider: sql`excluded.failure_provider`,
					failureProviderMessage: sql`excluded.failure_provider_message`,
					failureRequestId: sql`excluded.failure_request_id`,
					failureSource: sql`excluded.failure_source`,
					metadata: sql`excluded.metadata`,
					parts: sql`excluded.parts`,
					sentryEventId: sql`excluded.sentry_event_id`,
				},
				target: messages.id,
			});
	}

	// Retry may remove only the failed assistant row it is replacing. The
	// message id, chat id, role, and terminal turn-error precondition are all
	// checked by the same DELETE statement, so a stale or cross-chat id is safe.
	async deleteTerminalFailedAssistantMessage(
		chatId: string,
		messageId: string,
	): Promise<boolean> {
		const deleted = await this.db
			.delete(messages)
			.where(
				and(
					eq(messages.id, messageId),
					eq(messages.chatId, chatId),
					eq(messages.role, "assistant"),
					sql`EXISTS (
						SELECT 1
						FROM jsonb_array_elements(
							CASE
								WHEN jsonb_typeof(${messages.parts}) = 'array'
								THEN ${messages.parts}
								ELSE '[]'::jsonb
							END
						) AS part
						WHERE part ->> 'type' = 'data-ai-error'
							AND part #>> '{data,terminal}' = 'true'
							AND part #>> '{data,toolCallId}' IS NULL
					)`,
				),
			)
			.returning({ id: messages.id });

		return deleted.length > 0;
	}

	// Cleanup used if saving succeeded but queueing failed.
	async deleteMessageById(messageId: string): Promise<void> {
		await this.db.delete(messages).where(eq(messages.id, messageId));
	}

	// Defensive guard: insert should always return one row.
	private expectMessage(row: InsertedMessageRow | undefined) {
		if (!row) {
			throw new Error("Message write did not return a row");
		}

		return row;
	}

	/**
	 * Links a turn row to a user message the create-project transaction
	 * already wrote. The `turn_id IS NULL` guard makes a retried attach a
	 * loud no-op instead of a silent move.
	 */
	async attachTurnToMessage(input: {
		chatId: string;
		messageId: string;
		turnId: string;
	}): Promise<void> {
		const [row] = await this.db
			.update(messages)
			.set({ turnId: input.turnId })
			.where(
				and(
					eq(messages.id, input.messageId),
					eq(messages.chatId, input.chatId),
					isNull(messages.turnId),
				),
			)
			.returning({ id: messages.id });

		if (!row) {
			throw new Error(
				`Message ${input.messageId} not found in chat ${input.chatId} or already attached to a turn`,
			);
		}
	}
}

const EMPTY_FAILURE_COLUMNS: MessageFailureColumns = {
	failureKind: null,
	failureProvider: null,
	failureProviderMessage: null,
	failureRequestId: null,
	failureSource: null,
	sentryEventId: null,
};

function toNullableNumber(
	value: number | string | null | undefined,
): number | null {
	return value === null || value === undefined ? null : Number(value);
}
