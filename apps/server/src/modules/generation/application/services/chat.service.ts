/**
 * Read service for the chat routes of `ChatsController`.
 * It checks chat access and reads messages, usage, and the busy state.
 * It reads `ChatsRepository`, the Redis busy flag, and the V2 turns repository.
 * It does not save messages, check credits, or enqueue jobs.
 */

import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
// Shared request/response types used by both the API and frontend.
import type {
	ChatByProjectResponse,
	ChatMessagesResponse,
	ChatUsageResponse,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
// Resolved lazily through ModuleRef: the app-builder module only loads
// under `V2_BUILDER_ENABLED`, so a static import edge would be wrong.
import { BuilderTurnsRepository } from "../../../app-builder/infrastructure/persistence/builder-turns.repository";
import {
	type ProjectScope,
	projectScopeFrom,
} from "../../../projects/domain/project-scope";
import { PERSONAL_WORKSPACE_CONTEXT } from "../../../workspaces/domain/workspace-context";
import { mapMessageRow } from "../../infrastructure/mappers/chat-message.mapper";
// Repository = database helper. The service uses it instead of writing SQL here.
import { ChatsRepository } from "../../infrastructure/persistence/chats.repository";
import { GenerationActivityService } from "./generation-activity.service";

// `@Injectable()` means Nest can create this class and inject it into controllers.
@Injectable()
export class ChatService {
	constructor(
		// `@Inject(...)` means: "Nest, give me this dependency." Similar to passing
		// helpers into an Express route factory, but Nest does it automatically.
		@Inject(ChatsRepository)
		private readonly chatsRepository: ChatsRepository,
		@Inject(GenerationActivityService)
		private readonly generationActivityService: GenerationActivityService,
		// ModuleRef resolves the optional V2 turns repository at runtime.
		@Inject(ModuleRef)
		private readonly moduleRef: ModuleRef,
	) {}

	// The workspace knows `projectId`; chat endpoints need `chatId`.
	// LIVE read (used by the current editor): workspace-scoped.
	async getByProject(
		scope: ProjectScope,
		projectId: string,
	): Promise<ChatByProjectResponse> {
		// If no row is found, either it does not exist or it is out of scope.
		const chat = await this.chatsRepository.findAccessibleChatByProjectId(
			scope,
			projectId,
		);

		if (!chat) {
			throw new NotFoundException();
		}

		return {
			chatId: chat.id,
			projectId: chat.projectId,
		};
	}

	// Load saved messages and ask Redis if a generation is currently running.
	// LIVE read (used by the current editor): workspace-scoped.
	async listMessages(
		scope: ProjectScope,
		chatId: string,
	): Promise<ChatMessagesResponse> {
		const chat = await this.requireAccessibleChat(scope, chatId);
		// Postgres stores history. Redis stores temporary "busy" state.
		const builderTurns = this.builderTurns();
		const [messages, activeJobId, activeTurns] = await Promise.all([
			this.chatsRepository.listMessages(chat.id),
			this.generationActivityService.getActiveJobId(chat.id),
			builderTurns?.findActiveForChat(chat.id) ?? Promise.resolve([]),
		]);

		// A V2 turn relays its answer over SSE while it runs. The persisted
		// assistant row must not double-display until the turn is terminal.
		const activeTurnIds = new Set(activeTurns.map((turn) => turn.id));
		const visible = messages.filter(
			(message) =>
				message.role !== "assistant" ||
				message.turnId === null ||
				!activeTurnIds.has(message.turnId),
		);

		return {
			generationActive: activeJobId !== null,
			messages: visible.map(mapMessageRow),
		};
	}

	async getUsage(
		scope: ProjectScope,
		chatId: string,
	): Promise<ChatUsageResponse> {
		const chat = await this.requireAccessibleChat(scope, chatId);

		return this.chatsRepository.getUsage(chat.id);
	}

	// The stream route calls this before opening a long-lived SSE connection.
	async assertStreamAccess(userId: string, chatId: string): Promise<void> {
		await this.requireOwnedChat(userId, chatId);
	}

	// Shared "does this user own this chat?" check. Legacy generation stays
	// personal-only by design (teams-workspaces.md §0).
	private async requireOwnedChat(userId: string, chatId: string) {
		return this.requireAccessibleChat(
			projectScopeFrom(PERSONAL_WORKSPACE_CONTEXT, userId),
			chatId,
		);
	}

	private async requireAccessibleChat(scope: ProjectScope, chatId: string) {
		const chat = await this.chatsRepository.findAccessibleChatById(
			scope,
			chatId,
		);

		if (!chat) {
			throw new NotFoundException();
		}

		return chat;
	}

	/**
	 * The V2 turns repository, or null when `V2_BUILDER_ENABLED` is false.
	 * `moduleRef.get` throws for an unregistered token, so the env gate
	 * (same shape as `GenerationQueueService.getQueue`) runs first.
	 */
	private builderTurns(): BuilderTurnsRepository | null {
		if (!env.V2_BUILDER_ENABLED) {
			return null;
		}

		return this.moduleRef.get(BuilderTurnsRepository, { strict: false });
	}
}
