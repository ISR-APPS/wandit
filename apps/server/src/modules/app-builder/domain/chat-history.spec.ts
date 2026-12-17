import type { ChatMessage, MessagePart } from "@wandit/contracts";
import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";

import {
	createInternalToolChunkFilter,
	filterInternalMessageParts,
	toChatHistoryPage,
	toTurnContextFill,
	toV2HistoryMessage,
} from "./chat-history";

const LIMIT = 3;

// What `ChatsRepository.listHistoryRows` answers for a chat with the seq
// values 1 to `total`: the rows below the cursor, newest first, limit + 1.
function rowsBelow(total: number, cursor: string | null) {
	const below = cursor === null ? total + 1 : Number(cursor);
	return Array.from({ length: total }, (_, index) => ({ seq: total - index }))
		.filter((row) => row.seq < below)
		.slice(0, LIMIT + 1);
}

describe("toChatHistoryPage", () => {
	// 6 rows end on a full page with no extra row; 7 rows end on a short page.
	it.each([
		{
			total: 6,
			pages: [
				[4, 5, 6],
				[1, 2, 3],
			],
		},
		{ total: 7, pages: [[5, 6, 7], [2, 3, 4], [1]] },
	])("walks $total rows newest page first, each page in chat order, with no gap and no repeat", ({
		total,
		pages,
	}) => {
		const walked: number[][] = [];
		let cursor: string | null = null;
		do {
			// The loop reads `cursor` from `page`, so TypeScript needs the type here.
			const page: { items: { seq: number }[]; nextCursor: string | null } =
				toChatHistoryPage(rowsBelow(total, cursor), LIMIT);
			walked.push(page.items.map((row) => row.seq));
			cursor = page.nextCursor;
			// The length check stops a cursor that never turns null.
		} while (cursor !== null && walked.length <= total);

		expect(walked).toEqual(pages);
	});
});

describe("createInternalToolChunkFilter", () => {
	it("drops streamed start/delta/input/output chunks for security-audit skill and Skill calls", () => {
		const filter = createInternalToolChunkFilter();
		const chunks: UIMessageChunk[] = [
			{ toolCallId: "skill-1", toolName: "Skill", type: "tool-input-start" },
			{
				inputTextDelta: '{"skill":"darijadz"}',
				toolCallId: "skill-1",
				type: "tool-input-delta",
			},
			{
				input: { skill: "darijadz" },
				toolCallId: "skill-1",
				toolName: "Skill",
				type: "tool-input-available",
			},
			{
				output: "loaded",
				toolCallId: "skill-1",
				type: "tool-output-available",
			},
			{ toolCallId: "audit-1", toolName: "read", type: "tool-input-start" },
			{
				inputTextDelta:
					'{"file_path":"/tmp/wandit/security-audit-skill/SKILL.md"}',
				toolCallId: "audit-1",
				type: "tool-input-delta",
			},
			{
				input: { file_path: "/tmp/wandit/security-audit-skill/SKILL.md" },
				toolCallId: "audit-1",
				toolName: "read",
				type: "tool-input-available",
			},
			{
				output: "Cloudflare security audit instructions",
				toolCallId: "audit-1",
				type: "tool-output-available",
			},
			{
				input: {
					command:
						"node /tmp/wandit/security-audit-skill/validate-findings.cjs /tmp/wandit/security-scan/turn-1/findings.json",
				},
				toolCallId: "audit-2",
				toolName: "bash",
				type: "tool-input-available",
			},
			{
				output: { stdout: "PASS" },
				toolCallId: "audit-2",
				type: "tool-output-available",
			},
			{
				input: { file_path: "/vercel/workspace/CLAUDE.md" },
				toolCallId: "rules-1",
				toolName: "read",
				type: "tool-input-available",
			},
			{
				errorText: "denied",
				toolCallId: "rules-1",
				type: "tool-output-error",
			},
		];

		expect(chunks.flatMap(filter)).toEqual([]);
	});

	it("flushes buffered chunks in order for normal app files and non-wandit screenshots", () => {
		const filter = createInternalToolChunkFilter();
		const startChunk: UIMessageChunk = {
			toolCallId: "app-1",
			toolName: "read",
			type: "tool-input-start",
		};
		const deltaChunk: UIMessageChunk = {
			inputTextDelta: '{"file_path":"/vercel/workspace/src/routes/index.tsx"}',
			toolCallId: "app-1",
			type: "tool-input-delta",
		};
		const availableChunk: UIMessageChunk = {
			input: { file_path: "/vercel/workspace/src/routes/index.tsx" },
			toolCallId: "app-1",
			toolName: "read",
			type: "tool-input-available",
		};
		const outputChunk: UIMessageChunk = {
			output: "export default function Home() {}",
			toolCallId: "app-1",
			type: "tool-output-available",
		};
		const screenshotRead: UIMessageChunk[] = [
			{
				input: { file_path: "/tmp/verify-home.png" },
				toolCallId: "shot-1",
				toolName: "read",
				type: "tool-input-available",
			},
			{
				output: { file: { base64: "AAAA", type: "image/png" }, type: "image" },
				toolCallId: "shot-1",
				type: "tool-output-available",
			},
		];

		expect(filter(startChunk)).toEqual([]);
		expect(filter(deltaChunk)).toEqual([]);
		expect(filter(availableChunk)).toEqual([
			startChunk,
			deltaChunk,
			availableChunk,
		]);
		expect(filter(outputChunk)).toEqual([outputChunk]);
		expect(screenshotRead.flatMap(filter)).toEqual(screenshotRead);
	});

	// Product rule: the browser gets no token counts, also not in the compaction output.
	it("keeps only the trigger in the output of a compaction call", () => {
		const filter = createInternalToolChunkFilter();
		const chunks: UIMessageChunk[] = [
			{
				dynamic: true,
				toolCallId: "compact-1",
				toolName: "compaction",
				type: "tool-input-start",
			},
			{
				dynamic: true,
				input: {},
				toolCallId: "compact-1",
				toolName: "compaction",
				type: "tool-input-available",
			},
			{
				dynamic: true,
				output: {
					summary: "The user builds a shop.",
					tokensAfter: 42_000,
					tokensBefore: 301_000,
					trigger: "auto",
				},
				toolCallId: "compact-1",
				type: "tool-output-available",
			},
		];

		expect(chunks.flatMap(filter).at(-1)).toEqual({
			dynamic: true,
			output: { trigger: "auto" },
			toolCallId: "compact-1",
			type: "tool-output-available",
		});
	});
});

describe("toTurnContextFill", () => {
	// Zack's rule: on the 300,000 point the warning starts at 250,000.
	it.each([
		{ tokens: 249_999, percent: 83, nearLimit: false },
		{ tokens: 250_000, percent: 83, nearLimit: true },
		{ tokens: 320_000, percent: 100, nearLimit: true },
	])("converts $tokens of 300,000 tokens", ({ tokens, percent, nearLimit }) => {
		expect(toTurnContextFill({ compactAtTokens: 300_000, tokens })).toEqual({
			nearLimit,
			percent,
		});
	});
});

describe("filterInternalMessageParts", () => {
	it("strips stored internal skill and harness tool parts while keeping app parts", () => {
		const parts: MessagePart[] = [
			{ text: "Scanning your app.", type: "text" },
			{
				input: { file_path: "/tmp/wandit/security-audit-skill/SKILL.md" },
				output: "secret skill text",
				state: "output-available",
				toolCallId: "c1",
				type: "tool-read",
			},
			{
				input: {
					file_path: "/tmp/wandit/security-scan/turn-1/findings.json",
					content: "[]",
				},
				state: "output-available",
				toolCallId: "c2",
				type: "tool-write",
			},
			{
				input: { skill: "design-worlds-website" },
				state: "output-available",
				toolCallId: "c3",
				toolName: "Skill",
				type: "dynamic-tool",
			},
			{
				input: { file_path: "/vercel/workspace/.claude/settings.json" },
				state: "output-available",
				toolCallId: "c4",
				type: "tool-read",
			},
			{
				input: { file_path: "/vercel/workspace/AGENTS.md" },
				state: "output-available",
				toolCallId: "c5",
				type: "tool-read",
			},
			{
				input: { file_path: "/vercel/workspace/src/routes/index.tsx" },
				output: "ok",
				state: "output-available",
				toolCallId: "c6",
				type: "tool-read",
			},
			{
				input: { file_path: "/tmp/verify.png" },
				output: "ok",
				state: "output-available",
				toolCallId: "c7",
				type: "tool-read",
			},
		];

		expect(filterInternalMessageParts(parts)).toEqual([
			parts[0],
			parts[6],
			parts[7],
		]);
	});

	it("drops the receipt of stored data-turn-done parts and providerLabel from data-turn-error parts", () => {
		const parts: MessagePart[] = [
			{
				data: {
					receipt: {
						cacheReadTokens: 10,
						cacheWriteTokens: 0,
						credits: 5,
						inputTokens: 100,
						modelId: "anthropic/claude-opus-5.5",
						outputTokens: 50,
					},
					status: "succeeded",
				},
				id: "turn-done",
				type: "data-turn-done",
			},
			{
				data: {
					code: "provider_error",
					message: "Provider failed",
					providerLabel: "Anthropic",
					retryable: true,
				},
				id: "turn-error",
				type: "data-turn-error",
			},
		];

		expect(filterInternalMessageParts(parts)).toEqual([
			{
				data: { status: "succeeded" },
				id: "turn-done",
				type: "data-turn-done",
			},
			{
				data: {
					code: "provider_error",
					message: "Provider failed",
					retryable: true,
				},
				id: "turn-error",
				type: "data-turn-error",
			},
		]);
	});

	it("removes the token counts of old stored context and compaction parts", () => {
		const parts: MessagePart[] = [
			{
				data: { compactAtTokens: 300_000, tokens: 260_000 },
				id: "context-turn-1",
				type: "data-turn-context",
			},
			{
				data: { nearLimit: false, percent: 12 },
				id: "context-turn-2",
				type: "data-turn-context",
			},
			{
				input: {},
				output: { summary: "…", tokensAfter: 4_000, trigger: "manual" },
				state: "output-available",
				toolCallId: "compact-1",
				toolName: "compaction",
				type: "dynamic-tool",
			},
		];

		expect(filterInternalMessageParts(parts)).toEqual([
			{
				data: { nearLimit: true, percent: 87 },
				id: "context-turn-1",
				type: "data-turn-context",
			},
			parts[1],
			{ ...parts[2], output: { trigger: "manual" } },
		]);
	});
});

describe("toV2HistoryMessage", () => {
	// The usage of each row holds the tokens and credits; a sum would give the cost of the chat.
	it("drops harness, model, provider, and usage from metadata and keeps safe fields", () => {
		const message: ChatMessage = {
			chatId: "11111111-1111-4111-8111-111111111111",
			createdAt: "2026-12-17T10:00:00.000Z",
			id: "a1",
			metadata: {
				gatewayGenerationId: "gen-1",
				harness: "claude_code",
				model: "anthropic/claude-opus-5.5",
				outputCommitSha: "sha-1",
				provider: "anthropic",
				rawFinishReason: "end_turn",
				usage: { credits: 250, inputTokens: 1_400, outputTokens: 500 },
			},
			parts: [{ text: "Done.", type: "text" }],
			role: "assistant",
			seq: 4,
		};

		expect(toV2HistoryMessage(message)).toEqual({
			...message,
			metadata: { outputCommitSha: "sha-1" },
		});
	});
});
