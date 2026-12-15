import { describe, expect, it } from "vitest";

import { type MessageRow, mapMessageRow } from "./chat-message.mapper";

function messageRow(overrides: Partial<MessageRow> = {}): MessageRow {
	return {
		chatId: "chat-1",
		createdAt: new Date("2026-10-01T12:00:00.000Z"),
		failureKind: null,
		failureProvider: null,
		failureProviderMessage: null,
		failureRequestId: null,
		failureSource: null,
		id: "msg-1",
		metadata: null,
		parts: [],
		role: "assistant",
		sentryEventId: null,
		seq: 1,
		turnId: null,
		...overrides,
	};
}

describe("mapMessageRow", () => {
	it("strips raw model, provider, gatewayGenerationId, and tool builderModel from returned messages", () => {
		const mapped = mapMessageRow(
			messageRow({
				metadata: {
					gatewayGenerationId: "gen_123",
					model: "anthropic/claude-opus-5.5",
					provider: "anthropic",
					usage: { totalTokens: 500 },
				},
				parts: [
					{ text: "Built your page.", type: "text" },
					{
						output: {
							attemptId: "attempt-1",
							builderModel: "openai/gpt-5.6-luna",
							status: "queued",
							versionNumber: 1,
						},
						state: "output-available",
						toolCallId: "call-1",
						type: "tool-generate_page",
					},
				],
			}),
		);

		expect(mapped.metadata).toEqual({ usage: { totalTokens: 500 } });
		expect(mapped.parts).toEqual([
			{ text: "Built your page.", type: "text" },
			{
				output: {
					attemptId: "attempt-1",
					status: "queued",
					versionNumber: 1,
				},
				state: "output-available",
				toolCallId: "call-1",
				type: "tool-generate_page",
			},
		]);
	});
});
