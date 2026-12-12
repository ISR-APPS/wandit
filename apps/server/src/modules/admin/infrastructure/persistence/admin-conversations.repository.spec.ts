import {
	adminAiFailuresResponseSchema,
	adminChatCallsResponseSchema,
	adminChatMessagesResponseSchema,
	adminGenerationAttemptDetailSchema,
} from "@wandit/contracts";
import { PgDialect } from "@wandit/db";
import { describe, expect, it, vi } from "vitest";

import type { Database } from "../../../../infrastructure/database/database.constants";
import { AdminConversationsRepository } from "./admin-conversations.repository";

const CHAT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_ID = "33333333-3333-4333-8333-333333333333";
const USAGE_EVENT_ID = "44444444-4444-4444-8444-444444444444";
const CREATED_AT = new Date("2026-08-30T10:00:00.000Z");

type SqlQuery = Parameters<PgDialect["sqlToQuery"]>[0];

function compile(query: unknown) {
	return new PgDialect().sqlToQuery(query as SqlQuery);
}

function setup(...results: unknown[][]) {
	const execute = vi.fn();
	for (const rows of results) execute.mockResolvedValueOnce({ rows });

	return {
		execute,
		repository: new AdminConversationsRepository({
			execute,
		} as unknown as Database),
	};
}

/** One row of the fake usage log query: a settled chat event with no vendor ids. */
const EVENT_ROW = {
	id: USAGE_EVENT_ID,
	row_kind: 0,
	operation: "chat",
	status: "settled",
	model: "anthropic/claude-sonnet",
	provider: "anthropic",
	input_tokens: 100,
	output_tokens: 20,
	cache_read_tokens: 80,
	cache_write_tokens: 5,
	total_tokens: 120,
	cost_usd_micros: 2_000,
	cost_provenance: "contract",
	message_id: "message-1",
	gateway_generation_id: null,
	provider_request_id: null,
	raw_usage: null,
	final_credits: 125,
	step_usage: null,
	project_id: PROJECT_ID,
	project_name: "Project",
	chat_id: CHAT_ID,
	turn_id: null,
	trigger_run_id: null,
	created_at: CREATED_AT,
	usage_event_id: USAGE_EVENT_ID,
};

describe("AdminConversationsRepository", () => {
	it("maps persisted data-ai-error parts and conservative column fallbacks", async () => {
		const fullFailure = {
			kind: "rate_limited",
			source: "gateway",
			providerLabel: "Vercel AI Gateway",
			retryable: true,
			terminal: true,
			refunded: null,
			moderationStage: null,
			providerMessage: null,
			requestId: "gateway-1",
		};
		const { repository } = setup(
			[{ total: 2 }],
			[
				{
					id: "message-1",
					role: "assistant",
					seq: 1,
					created_at: CREATED_AT,
					parts: [{ type: "data-ai-error", data: fullFailure }],
					metadata: null,
					failure_kind: "rate_limited",
					failure_source: "gateway",
					failure_provider: "Vercel AI Gateway",
					failure_provider_message: null,
					failure_request_id: "gateway-1",
					sentry_event_id: "event-1",
				},
				{
					id: "message-2",
					role: "assistant",
					seq: "2",
					created_at: CREATED_AT,
					parts: [],
					metadata: null,
					failure_kind: "timeout",
					failure_source: "ours",
					failure_provider: null,
					failure_provider_message: null,
					failure_request_id: null,
					sentry_event_id: null,
				},
			],
		);

		const response = await repository.listChatMessages(CHAT_ID, {
			page: 1,
			pageSize: 20,
		});

		expect(adminChatMessagesResponseSchema.parse(response)).toEqual(response);
		expect(response.items[0]?.failure).toEqual(fullFailure);
		expect(response.items[0]?.sentryEventId).toBe("event-1");
		expect(response.items[1]?.failure).toMatchObject({
			kind: "timeout",
			source: "ours",
			retryable: false,
			terminal: true,
		});
	});

	it("builds the five-source failures union with partial-index predicates and filters", async () => {
		const { execute, repository } = setup(
			[{ total: "1" }],
			[
				{
					surface: "chat",
					id: "message-1",
					chat_id: CHAT_ID,
					project_id: PROJECT_ID,
					user_id: "user-1",
					kind: "timeout",
					source: "ours",
					provider: null,
					provider_message: null,
					request_id: null,
					sentry_event_id: "event-1",
					created_at: CREATED_AT,
				},
			],
		);

		const response = await repository.listAiFailures({
			page: 2,
			pageSize: 10,
			kind: "timeout",
			source: "ours",
			surface: ["chat", "connector"],
			since: "2026-08-01T00:00:00.000Z",
		});

		expect(adminAiFailuresResponseSchema.parse(response)).toEqual(response);
		const listQuery = compile(execute.mock.calls[1]?.[0]);
		for (const table of [
			"messages",
			"image_generation_attempts",
			"marketing_assets",
			"connector_generation_attempts",
			"page_generation_attempts",
		]) {
			expect(listQuery.sql).toContain(table);
		}
		expect(listQuery.sql.match(/failure_kind is not null/gu)).toHaveLength(5);
		expect(listQuery.sql).toContain("order by f.created_at desc");
		expect(listQuery.params).toEqual(
			expect.arrayContaining(["timeout", "ours", "chat", "connector", 10]),
		);
	});

	it("returns only the connector attempt safe scalar subset", async () => {
		const { execute, repository } = setup([
			{
				id: ATTEMPT_ID,
				status: "failed",
				error: "Generation failed.",
				failure_kind: "provider_error",
				failure_source: "higgsfield",
				failure_provider: "higgsfield",
				failure_provider_message: null,
				failure_request_id: "request-1",
				sentry_event_id: "event-1",
				created_at: CREATED_AT,
				updated_at: CREATED_AT,
				project_id: PROJECT_ID,
				user_id: "user-1",
				raw: {
					triggerRunId: "run-1",
					connectorSlug: "higgsfield",
					toolName: "generate_video",
				},
			},
		]);

		const response = await repository.getGenerationAttempt(
			"connector",
			ATTEMPT_ID,
		);

		expect(adminGenerationAttemptDetailSchema.parse(response)).toEqual(
			response,
		);
		const query = compile(execute.mock.calls[0]?.[0]);
		expect(query.sql).toContain("a.connector_slug");
		expect(query.sql).toContain("a.tool_name");
		expect(query.sql).not.toContain("a.args");
		expect(query.sql).not.toContain("raw_receipt");
		expect(query.sql).not.toContain("a.spec");
		expect(query.sql).not.toContain("a.prompt");
	});

	it("emits event and generation rows with per-generation usage", async () => {
		const { repository } = setup(
			[{ total: 2 }],
			[
				EVENT_ROW,
				{
					...EVENT_ROW,
					id: ATTEMPT_ID,
					row_kind: 1,
					// Event aggregates must never leak into a generation-ref row.
					input_tokens: 100,
					output_tokens: 200,
					cache_read_tokens: 90,
					cache_write_tokens: 10,
					total_tokens: 300,
					step_usage: {
						inputTokens: 3,
						inputTokenDetails: {
							cacheReadTokens: 2,
							cacheWriteTokens: 1,
						},
						outputTokens: 4,
						outputTokenDetails: { reasoningTokens: 3 },
						totalTokens: 7,
					},
					raw_usage: {
						outputTokenDetails: { reasoningTokens: 99 },
					},
					final_credits: 75,
					cost_usd_micros: 1_200,
					gateway_generation_id: "gen-1",
				},
			],
		);

		const response = await repository.listChatCalls(CHAT_ID, {
			page: 1,
			pageSize: 20,
		});

		expect(adminChatCallsResponseSchema.parse(response)).toEqual(response);
		expect(response.items[0]).toMatchObject({
			id: USAGE_EVENT_ID,
			rowKind: "event",
			inputTokens: 100,
			cacheReadTokens: 80,
			creditsCenti: 125,
			gatewayGenerationId: null,
		});
		expect(response.items[1]).toMatchObject({
			id: ATTEMPT_ID,
			rowKind: "generation",
			inputTokens: 3,
			outputTokens: 4,
			cacheReadTokens: 2,
			cacheWriteTokens: 1,
			reasoningTokens: 3,
			totalTokens: 7,
			costUsd: 0.0012,
			creditsCenti: null,
			providerRefs: [{ kind: "gateway_generation", id: "gen-1" }],
		});
	});

	it("parses reasoning from object and array event usage without throwing", async () => {
		const { repository } = setup(
			[{ total: 2 }],
			[
				{
					...EVENT_ROW,
					raw_usage: {
						outputTokenDetails: { reasoningTokens: 9 },
					},
				},
				{
					...EVENT_ROW,
					id: ATTEMPT_ID,
					raw_usage: [
						{ outputTokenDetails: { reasoningTokens: 4 } },
						{ outputTokenDetails: { reasoningTokens: 6 } },
						{ outputTokenDetails: { reasoningTokens: "invalid" } },
					],
				},
			],
		);

		const response = await repository.listChatCalls(CHAT_ID, {
			page: 1,
			pageSize: 20,
		});

		expect(response.items.map((call) => call.reasoningTokens)).toEqual([9, 10]);
	});

	it.each([
		// A hold is not a charge until the settle.
		{ status: "reserved", finalCredits: null, creditsCenti: null },
		// A refund gives the whole hold back.
		{ status: "refunded", finalCredits: null, creditsCenti: 0 },
	])("maps a $status event with final_credits $finalCredits to creditsCenti $creditsCenti", async ({
		status,
		finalCredits,
		creditsCenti,
	}) => {
		const { repository } = setup(
			[{ total: 1 }],
			[
				{
					...EVENT_ROW,
					status,
					reserved_credits: 500,
					final_credits: finalCredits,
				},
			],
		);

		const response = await repository.listChatCalls(CHAT_ID, {
			page: 1,
			pageSize: 20,
		});

		expect(response.items[0]?.creditsCenti).toBe(creditsCenti);
	});

	it("maps raw_usage vendor ids to provider refs and gives none for token steps", async () => {
		const { repository } = setup(
			[{ total: 2 }],
			[
				{
					...EVENT_ROW,
					operation: "web_search",
					raw_usage: { exaRequestId: "exa_1", resultCount: 3 },
				},
				{
					...EVENT_ROW,
					id: ATTEMPT_ID,
					raw_usage: [{ outputTokenDetails: { reasoningTokens: 4 } }],
				},
			],
		);

		const response = await repository.listChatCalls(CHAT_ID, {
			page: 1,
			pageSize: 20,
		});

		expect(adminChatCallsResponseSchema.parse(response)).toEqual(response);
		expect(response.items.map((call) => call.providerRefs)).toEqual([
			[{ kind: "exa_request", id: "exa_1" }],
			[],
		]);
	});

	it("maps a provider receipt row to a provider_call row with no charge", async () => {
		const { repository } = setup(
			[{ total: 1 }],
			[
				{
					...EVENT_ROW,
					id: ATTEMPT_ID,
					row_kind: 2,
					provider: "higgsfield",
					cost_usd_micros: 40_000,
					cost_provenance: "measured",
					final_credits: null,
					provider_request_id: "job_1",
				},
			],
		);

		const response = await repository.listChatCalls(CHAT_ID, {
			page: 1,
			pageSize: 20,
		});

		expect(adminChatCallsResponseSchema.parse(response)).toEqual(response);
		expect(response.items[0]).toMatchObject({
			rowKind: "provider_call",
			creditsCenti: null,
			costProvenance: "measured",
			providerRefs: [{ kind: "provider_request", id: "job_1" }],
		});
	});
});
