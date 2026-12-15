import type { MessagePart } from "@wandit/contracts";
import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";

import {
	createInternalToolChunkFilter,
	filterInternalMessageParts,
	toChatHistoryPage,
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

	it("strips modelId from stored data-turn-done receipts and providerLabel from data-turn-error parts", () => {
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
				data: {
					receipt: {
						cacheReadTokens: 10,
						cacheWriteTokens: 0,
						credits: 5,
						inputTokens: 100,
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
					retryable: true,
				},
				id: "turn-error",
				type: "data-turn-error",
			},
		]);
	});
});
