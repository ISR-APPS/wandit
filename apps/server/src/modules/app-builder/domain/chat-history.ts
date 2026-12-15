/**
 * Pure rules of the V2 chat history and turn stream (WANDIT-204): paging
 * `ChatHistoryService` rows and stripping internal harness tool calls
 * (`Skill`, `.claude/`, `/tmp/wandit/`, agent instruction files) before
 * chunks or stored messages reach the browser. `ChatHistoryService` and
 * `runBuilderTurn` call these helpers. No database and no HTTP here.
 */
import type { MessagePart } from "@wandit/contracts";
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
 */
export type InternalToolChunkFilter = (
	chunk: UIMessageChunk,
) => UIMessageChunk[];

/** Creates a per-turn chunk filter that strips internal harness tool calls. */
export function createInternalToolChunkFilter(): InternalToolChunkFilter {
	const hiddenCallIds = new Set<string>();
	const pendingByCallId = new Map<string, UIMessageChunk[]>();

	return (chunk: UIMessageChunk): UIMessageChunk[] => {
		switch (chunk.type) {
			case "tool-input-start": {
				// Security: Skill tool calls load private prompt files and never reach clients.
				if (HIDDEN_INTERNAL_TOOL_NAMES.has(chunk.toolName)) {
					hiddenCallIds.add(chunk.toolCallId);
					return [];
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
				return pending === undefined ? [chunk] : [...pending, chunk];
			}
			case "tool-approval-request":
			case "tool-output-available":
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
			result.push(stripDoneReceiptModelId(part));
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

const donePartWithReceiptSchema = z.object({
	data: z.looseObject({
		receipt: z.looseObject({ modelId: z.string() }).optional(),
	}),
});

const errorPartWithProviderSchema = z.object({
	data: z.looseObject({
		providerLabel: z.string().nullable().optional(),
	}),
});

/** Drops `data.receipt.modelId` from a stored `data-turn-done` part. */
function stripDoneReceiptModelId(part: MessagePart): MessagePart {
	const parsed = donePartWithReceiptSchema.safeParse(part);
	if (!parsed.success || parsed.data.data.receipt === undefined) {
		return part;
	}
	const { modelId: _modelId, ...safeReceipt } = parsed.data.data.receipt;
	return {
		...part,
		data: {
			...parsed.data.data,
			receipt: safeReceipt,
		},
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
