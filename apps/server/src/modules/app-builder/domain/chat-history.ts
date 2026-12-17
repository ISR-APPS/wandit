/**
 * Pure rules of the V2 chat history and turn stream (WANDIT-204): paging
 * `ChatHistoryService` rows, stripping internal harness tool calls
 * (`Skill`, `.claude/`, `/tmp/wandit/`, agent instruction files), and
 * removing token counts before chunks or stored messages reach the browser.
 * `ChatHistoryService`, `ChatService`, and `runBuilderTurn` call these pure helpers.
 */
import {
	type ChatMessage,
	HARNESS_COMPACTION_TOOL_NAME,
	type HarnessCompactionOutput,
	harnessCompactionOutputSchema,
	type MessagePart,
	type TurnContextData,
	type TurnContextFillData,
	turnContextDataSchema,
} from "@wandit/contracts";
import type { UIMessageChunk } from "ai";
import { z } from "zod";

// Internal harness tools that never reach the browser.
const HIDDEN_INTERNAL_TOOL_NAMES = new Set(["Skill"]);

// Internal harness, skill, and agent-instruction paths that must not leak to
// clients over SSE or chat history.
const INTERNAL_HARNESS_PATH_PATTERN =
	/(?:^|[\s/"'=:,])(?:\.claude(?:\/|[\s"'`;&|)]|$)|(?:CLAUDE(?:\.local)?|AGENTS|STARTER)\.md(?:[\s"'`;&|)]|$))|(?:^|[\s"'=:,])\/tmp\/wandit(?:\/|[\s"'`;&|)]|$)/;

const toolTargetInputSchema = z.object({
	command: z.string().optional(),
	filePath: z.string().optional(),
	file_path: z.string().optional(),
	notebook_path: z.string().optional(),
	path: z.string().optional(),
	pattern: z.string().optional(),
});

const storedPartHeadSchema = z.object({
	toolName: z.string().optional(),
	type: z.string(),
});

const storedPartInputSchema = z.object({
	input: toolTargetInputSchema,
});

/**
 * Tokens before the compaction point where the context ring starts its
 * warning tone. Zack's rule: on the 450,000 point it starts at 400,000.
 */
const CONTEXT_NEAR_LIMIT_MARGIN_TOKENS = 50_000;

/**
 * Converts the context size of the harness to the browser shape: a percent
 * and a warning flag, with no token count. `runBuilderTurn` calls it before
 * it writes the `data-turn-context` part; the history read converts old rows.
 */
export function toTurnContextFill(
	context: TurnContextData,
): TurnContextFillData {
	return {
		// The harness can count past the point before it compacts, so the percent stops at 100.
		percent: Math.min(
			100,
			Math.round((context.tokens / context.compactAtTokens) * 100),
		),
		// Product rule: the warning starts CONTEXT_NEAR_LIMIT_MARGIN_TOKENS before the point.
		nearLimit:
			context.tokens >=
			context.compactAtTokens - CONTEXT_NEAR_LIMIT_MARGIN_TOKENS,
	};
}

/**
 * The browser copy of a compaction tool output: only the trigger. The
 * vendor output also holds the token counts and the summary text. Null when
 * the output has no known trigger, so the chat then shows no compaction line.
 */
function compactionOutputForBrowser(
	rawOutput: unknown,
): HarnessCompactionOutput | null {
	const parsed = harnessCompactionOutputSchema.safeParse(rawOutput);
	return parsed.success ? parsed.data : null;
}

/** True when any path, pattern, or command field targets internal harness or skill files. */
function targetsInternalHarnessPath(
	input: z.infer<typeof toolTargetInputSchema>,
): boolean {
	const fields = [
		input.file_path,
		input.filePath,
		input.notebook_path,
		input.path,
		input.pattern,
		input.command,
	];
	return fields.some(
		(value) => value !== undefined && INTERNAL_HARNESS_PATH_PATTERN.test(value),
	);
}

/** True when a tool call loads an internal skill or touches internal harness paths. */
function isInternalToolCall(toolName: string, rawInput: unknown): boolean {
	if (HIDDEN_INTERNAL_TOOL_NAMES.has(toolName)) {
		return true;
	}
	const parsed = toolTargetInputSchema.safeParse(rawInput);
	return parsed.success && targetsInternalHarnessPath(parsed.data);
}

/**
 * Stateful chunk filter for one turn stream. Buffers `tool-input-start` and
 * `tool-input-delta` per `toolCallId` until the input arrives, then drops all
 * chunks of internal skill or harness-path tool calls before SSE or storage.
 * It also removes the token counts from the output of the compaction tool.
 */
export type InternalToolChunkFilter = (
	chunk: UIMessageChunk,
) => UIMessageChunk[];

/** Creates a per-turn chunk filter that strips internal harness tool calls. */
export function createInternalToolChunkFilter(): InternalToolChunkFilter {
	const hiddenCallIds = new Set<string>();
	const pendingByCallId = new Map<string, UIMessageChunk[]>();
	// The output chunk names only the call id, so the filter keeps the ids of compaction calls.
	const compactionCallIds = new Set<string>();

	return (chunk: UIMessageChunk): UIMessageChunk[] => {
		switch (chunk.type) {
			case "tool-input-start": {
				// Security: Skill tool calls load private prompt files and never reach clients.
				if (HIDDEN_INTERNAL_TOOL_NAMES.has(chunk.toolName)) {
					hiddenCallIds.add(chunk.toolCallId);
					return [];
				}
				if (chunk.toolName === HARNESS_COMPACTION_TOOL_NAME) {
					compactionCallIds.add(chunk.toolCallId);
				}
				pendingByCallId.set(chunk.toolCallId, [chunk]);
				return [];
			}
			case "tool-input-delta": {
				if (hiddenCallIds.has(chunk.toolCallId)) {
					return [];
				}
				const pending = pendingByCallId.get(chunk.toolCallId);
				if (pending !== undefined) {
					pending.push(chunk);
					return [];
				}
				return [chunk];
			}
			case "tool-input-available":
			case "tool-input-error": {
				const pending = pendingByCallId.get(chunk.toolCallId);
				pendingByCallId.delete(chunk.toolCallId);
				if (
					hiddenCallIds.has(chunk.toolCallId) ||
					isInternalToolCall(chunk.toolName, chunk.input)
				) {
					hiddenCallIds.add(chunk.toolCallId);
					return [];
				}
				if (chunk.toolName === HARNESS_COMPACTION_TOOL_NAME) {
					compactionCallIds.add(chunk.toolCallId);
				}
				return pending === undefined ? [chunk] : [...pending, chunk];
			}
			case "tool-output-available": {
				if (hiddenCallIds.has(chunk.toolCallId)) {
					return [];
				}
				// Product rule: the browser gets no token counts.
				return compactionCallIds.has(chunk.toolCallId)
					? [{ ...chunk, output: compactionOutputForBrowser(chunk.output) }]
					: [chunk];
			}
			case "tool-approval-request":
			case "tool-output-error":
			case "tool-output-denied":
				return hiddenCallIds.has(chunk.toolCallId) ? [] : [chunk];
			default:
				return [chunk];
		}
	};
}

/**
 * Removes stored tool parts that target internal harness or skill files and
 * strips model/provider identifiers from stored turn-done and turn-error parts
 * so historical chat messages never expose internal tech stack on reload.
 * It also removes the token counts that old rows keep in their parts.
 */
export function filterInternalMessageParts(
	parts: readonly MessagePart[],
): MessagePart[] {
	const result: MessagePart[] = [];
	for (const part of parts) {
		const head = storedPartHeadSchema.safeParse(part);
		if (!head.success) {
			result.push(part);
			continue;
		}
		if (head.data.type === "data-turn-done") {
			result.push(dropDoneReceipt(part));
			continue;
		}
		if (head.data.type === "data-turn-context") {
			result.push(toBrowserContextPart(part));
			continue;
		}
		if (head.data.type === "data-turn-error") {
			result.push(stripErrorProviderLabel(part));
			continue;
		}
		const toolName =
			head.data.type === "dynamic-tool"
				? head.data.toolName
				: head.data.type.startsWith("tool-")
					? head.data.type.slice("tool-".length)
					: undefined;
		if (toolName === undefined) {
			result.push(part);
			continue;
		}
		if (HIDDEN_INTERNAL_TOOL_NAMES.has(toolName)) {
			continue;
		}
		// Product rule: the browser gets no token counts. A pending call has no output yet.
		if (toolName === HARNESS_COMPACTION_TOOL_NAME) {
			result.push(
				"output" in part
					? { ...part, output: compactionOutputForBrowser(part.output) }
					: part,
			);
			continue;
		}
		const parsedInput = storedPartInputSchema.safeParse(part);
		if (
			parsedInput.success &&
			targetsInternalHarnessPath(parsedInput.data.input)
		) {
			continue;
		}
		result.push(part);
	}
	return result;
}

const donePartDataSchema = z.object({
	data: z.looseObject({}),
});

// The shape of a `data-turn-context` part stored before the browser shape had no token counts.
const tokenContextPartSchema = z.object({
	data: turnContextDataSchema,
});

const errorPartWithProviderSchema = z.object({
	data: z.looseObject({
		providerLabel: z.string().nullable().optional(),
	}),
});

/**
 * Drops `data.receipt` from a stored `data-turn-done` part. An old receipt
 * holds the model id, the token counts, and the payer balance.
 */
function dropDoneReceipt(part: MessagePart): MessagePart {
	const parsed = donePartDataSchema.safeParse(part);
	if (!parsed.success || !("receipt" in parsed.data.data)) {
		return part;
	}
	const { receipt: _receipt, ...data } = parsed.data.data;
	return { ...part, data };
}

/** Converts an old stored `data-turn-context` part with token counts to the browser shape. */
function toBrowserContextPart(part: MessagePart): MessagePart {
	const parsed = tokenContextPartSchema.safeParse(part);
	if (!parsed.success) {
		return part;
	}
	return { ...part, data: toTurnContextFill(parsed.data.data) };
}

/**
 * The browser copy of one stored V2 message: internal parts filtered and
 * internal metadata (`usage`, `harness`, `model`, `provider`, `gatewayGenerationId`,
 * `rawFinishReason`) removed. Usage holds token counts and turn cost; the
 * other fields expose internal stack details.
 */
export function toV2HistoryMessage(message: ChatMessage): ChatMessage {
	if (message.metadata === null) {
		return { ...message, parts: filterInternalMessageParts(message.parts) };
	}
	// Security: never expose harness, model, provider, or token usage on V2 history reload.
	const {
		gatewayGenerationId: _gatewayGenerationId,
		harness: _harness,
		model: _model,
		provider: _provider,
		rawFinishReason: _rawFinishReason,
		usage: _usage,
		...metadata
	} = message.metadata;
	return {
		...message,
		metadata,
		parts: filterInternalMessageParts(message.parts),
	};
}

/** Drops `data.providerLabel` from a stored `data-turn-error` part. */
function stripErrorProviderLabel(part: MessagePart): MessagePart {
	const parsed = errorPartWithProviderSchema.safeParse(part);
	if (!parsed.success || !("providerLabel" in parsed.data.data)) {
		return part;
	}
	const { providerLabel: _providerLabel, ...safeError } = parsed.data.data;
	return {
		...part,
		data: safeError,
	};
}

/**
 * Cuts one page from rows read newest first, plus one extra row when an
 * older page exists. Answers the page in chat order, the oldest row first.
 * The `seq` of that oldest row is the cursor of the next older page.
 */
export function toChatHistoryPage<Row extends { seq: number }>(
	rowsNewestFirst: readonly Row[],
	limit: number,
): { items: Row[]; nextCursor: string | null } {
	const page = rowsNewestFirst.slice(0, limit);
	const oldest = page.at(-1);
	// Only the extra row proves that an older page exists. The next page
	// reads the rows below the oldest row of this page.
	const hasOlderPage = rowsNewestFirst.length > limit;

	return {
		items: page.reverse(),
		nextCursor: hasOlderPage && oldest ? String(oldest.seq) : null,
	};
}
