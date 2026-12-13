/**
 * The `enable_ai` host tool of the builder turn. `BuilderHostToolRegistry`
 * builds it per turn. It stores the per-project AI gateway key and pushes
 * it with the gateway URL to the Supabase Edge Function secrets, through
 * `AppAiKeys`. The key never reaches the agent.
 */
import {
	APP_AI_DEFAULT_MODEL,
	APP_AI_KEY_SECRET_NAME,
	APP_AI_MEDIA_MODELS,
	APP_AI_MODELS,
	APP_AI_SPEECH_VOICES,
	APP_AI_URL_SECRET_NAME,
	type EnableAiToolInput,
	type EnableAiToolOutput,
	enableAiToolInputSchema,
} from "@wandit/contracts";
import { type Tool, tool } from "ai";

import type { HostToolContext } from "../../../domain/ports/host-tools";
import { AppAiKeys } from "../../services/app-ai-keys";
import type { ProjectSecretsService } from "../../services/project-secrets.service";
import { type BackendToolDeps, runBackendTool } from "./backend-tool-deps";
import { secretActor } from "./set-secret.host-tool";

/** The backend tool deps, plus the insert-if-absent write and the read back of the key row. */
export type EnableAiToolDeps = BackendToolDeps & {
	secrets: Pick<ProjectSecretsService, "setSystemIfAbsent" | "readSystemValue">;
};

/**
 * `enable_ai`: turns the AI gateway on; a repeated call keeps the key. Keeps
 * the description compact and points to the `ai-media` skill for media details.
 */
export function createEnableAiTool(
	deps: EnableAiToolDeps,
	context: HostToolContext,
): Tool<EnableAiToolInput, EnableAiToolOutput> {
	return tool({
		description:
			"Enable the Wandit AI gateway for this app and store WANDIT_AI_API_KEY and " +
			"WANDIT_AI_GATEWAY_URL as Supabase Edge Function secrets. Call once before " +
			"deploying an AI Edge Function; repeat calls keep the key and return " +
			"defaultModel, models, mediaModels, and speechVoices. " +
			"Call the gateway only from a Supabase Edge Function with Deno.env.get " +
			"and fetch (never from browser/client code, never expose the key in VITE_ " +
			"or EXPO_PUBLIC_). Send `Authorization: Bearer <WANDIT_AI_API_KEY>` to " +
			"`<WANDIT_AI_GATEWAY_URL>/chat/completions` (OpenAI format: model, " +
			"messages, stream). Keep defaultModel unless a stronger model is needed. " +
			"Verify signed-in users with `supabase.auth.getUser()`, handle OPTIONS " +
			"CORS, and show short user messages on 402 (out of credits) and 429 " +
			"(rate limited). " +
			"Media routes under the same base URL: POST /images/generations, " +
			"POST /audio/speech, POST /audio/transcriptions, and async video jobs " +
			"(POST /videos, GET /videos/status?id=..., GET /videos/content?id=...). " +
			"Load the `ai-media` skill (.claude/skills/ai-media/SKILL.md) for media " +
			"request/response schemas, Storage signed URLs, and examples.",
		inputSchema: enableAiToolInputSchema,
		execute: (input) =>
			runBackendTool(
				deps,
				context,
				{ input, inputSchema: enableAiToolInputSchema, tool: "enable_ai" },
				async (active): Promise<EnableAiToolOutput> => {
					await new AppAiKeys({
						audit: deps.audit,
						secrets: deps.secrets,
					}).enable(active, secretActor(context));
					return {
						defaultModel: APP_AI_DEFAULT_MODEL,
						keySecretName: APP_AI_KEY_SECRET_NAME,
						mediaModels: APP_AI_MEDIA_MODELS,
						models: [...APP_AI_MODELS],
						speechVoices: [...APP_AI_SPEECH_VOICES],
						status: "enabled",
						urlSecretName: APP_AI_URL_SECRET_NAME,
					};
				},
			),
	});
}
