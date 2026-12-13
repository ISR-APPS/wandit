/**
 * Tests for ChatService.
 *
 * ChatService is the read side of the chat routes: access checks, usage, and messages.
 */
import { NotFoundException } from "@nestjs/common";
import type { ModuleRef } from "@nestjs/core";
import { env } from "@wandit/env/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { projectScopeFrom } from "../../../projects/domain/project-scope";
import type { ChatsRepository } from "../../infrastructure/persistence/chats.repository";
import { ChatService } from "./chat.service";
import type { GenerationActivityService } from "./generation-activity.service";

const INITIAL_V2_BUILDER_ENABLED = env.V2_BUILDER_ENABLED;

afterEach(() => {
	// The env object can be process.env; restore so the V2 flag does not
	// leak into other spec files on the same worker.
	if (INITIAL_V2_BUILDER_ENABLED === undefined) {
		Reflect.deleteProperty(env, "V2_BUILDER_ENABLED");
	} else {
		// SAFETY: restores the value the process had before the suite ran.
		(env as { V2_BUILDER_ENABLED?: boolean }).V2_BUILDER_ENABLED =
			INITIAL_V2_BUILDER_ENABLED;
	}
});

// In real Nest code, dependencies are injected. In tests we pass fake objects.
function setup() {
	// Fake database helper.
	const chatsRepository = {
		findAccessibleChatById: vi.fn(),
		getUsage: vi.fn(),
		listMessages: vi.fn(),
	};
	// Fake Redis busy-flag helper.
	const activity = {
		getActiveJobId: vi.fn(),
	};
	// The V2 turns repository is resolved lazily through ModuleRef.
	const moduleRef = { get: vi.fn() };
	// Casts keep the fake objects small.
	const service = new ChatService(
		chatsRepository as unknown as ChatsRepository,
		activity as unknown as GenerationActivityService,
		moduleRef as unknown as ModuleRef,
	);

	return { activity, chatsRepository, moduleRef, service };
}

describe("ChatService", () => {
	it("checks ownership before returning conversation usage", async () => {
		const { chatsRepository, service } = setup();
		const usage = {
			inputTokens: 100,
			outputTokens: 20,
			cacheReadTokens: 10,
			cacheWriteTokens: 5,
			costUsdMicros: 130_000,
			creditsCenti: 325,
		};
		chatsRepository.findAccessibleChatById.mockResolvedValue({
			id: "chat_1",
			projectId: "project_1",
			userId: "user_1",
		});
		chatsRepository.getUsage.mockResolvedValue(usage);

		await expect(
			service.getUsage(
				{
					actorRoles: ["member"],
					kind: "org",
					organizationId: "org_1",
					actorUserId: "user_1",
					actorIsLimitExempt: false,
				},
				"chat_1",
			),
		).resolves.toEqual(usage);
		expect(chatsRepository.findAccessibleChatById).toHaveBeenCalledWith(
			{
				actorIsLimitExempt: false,
				actorRoles: ["member"],
				kind: "org",
				organizationId: "org_1",
				actorUserId: "user_1",
			},
			"chat_1",
		);
		expect(chatsRepository.getUsage).toHaveBeenCalledWith("chat_1");
	});

	it("returns 404 before reading usage when the chat is not owned", async () => {
		const { chatsRepository, service } = setup();
		chatsRepository.findAccessibleChatById.mockResolvedValue(null);

		await expect(
			service.getUsage(projectScopeFrom(undefined, "user_1"), "chat_1"),
		).rejects.toBeInstanceOf(NotFoundException);
		expect(chatsRepository.getUsage).not.toHaveBeenCalled();
	});

	// V2 only: the turn stream shows the answer live, so its persisted
	// assistant row must stay hidden until the turn goes terminal.
	it("hides the assistant message of an active builder turn", async () => {
		(env as { V2_BUILDER_ENABLED?: boolean }).V2_BUILDER_ENABLED = true;
		const { activity, chatsRepository, moduleRef, service } = setup();
		chatsRepository.findAccessibleChatById.mockResolvedValue({
			id: "chat_1",
			projectId: "project_1",
			userId: "user_1",
		});
		const row = (id: string, role: string, turnId: string | null) => ({
			chatId: "chat_1",
			createdAt: new Date(0),
			failureKind: null,
			failureProvider: null,
			failureProviderMessage: null,
			failureRequestId: null,
			failureSource: null,
			id,
			metadata: null,
			parts: [{ text: id, type: "text" }],
			role,
			sentryEventId: null,
			seq: 1,
			turnId,
		});
		chatsRepository.listMessages.mockResolvedValue([
			// The user's own turn message stays visible even while active.
			row("m-user", "user", "turn-1"),
			row("m-assistant-active", "assistant", "turn-1"),
			row("m-assistant-done", "assistant", "turn-0"),
			row("m-assistant-v1", "assistant", null),
		]);
		activity.getActiveJobId.mockResolvedValue(null);
		moduleRef.get.mockReturnValue({
			findActiveForChat: vi.fn(async () => [{ id: "turn-1" }]),
		});

		const result = await service.listMessages(
			projectScopeFrom(undefined, "user_1"),
			"chat_1",
		);

		expect(result.messages.map((message) => message.id)).toEqual([
			"m-user",
			"m-assistant-done",
			"m-assistant-v1",
		]);
	});
});
