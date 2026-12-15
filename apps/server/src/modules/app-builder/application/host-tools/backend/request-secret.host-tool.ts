/**
 * The `request_secret` host tool of a build turn. `BuilderHostToolRegistry`
 * builds it for web and mobile builds. It has no execute: the harness pauses
 * the turn, and the chat shows an inline encrypted secret tray above the
 * composer. The browser writes secret values directly to the encrypted Secrets
 * API (`PUT /api/v2/projects/:id/secrets/:name`) and resumes with names only;
 * plaintext values never enter chat or reach the model.
 */
import {
	type RequestSecretHostToolInput,
	requestSecretHostToolInputSchema,
} from "@wandit/contracts";
import { type Tool, tool } from "ai";

/** The tool name the harness adapter and the registry share. */
export const REQUEST_SECRET_TOOL_NAME = "request_secret";

/**
 * Builds the AI SDK tool the harness sees. The output type is `never` because
 * no execute runs: the turn pauses until the user submits or skips the tray.
 */
export function createRequestSecretTool(): Tool<
	RequestSecretHostToolInput,
	never
> {
	return tool({
		description:
			"Ask the user to enter 1 to 4 API keys or secrets in Wandit's encrypted " +
			"inline form. First explain in plain words where to get the key and how " +
			"the integration works, then call this tool as the last call of your " +
			"reply. Never ask the user to paste a secret or API key in chat. " +
			"Each item needs `name` (UPPER_SNAKE_CASE, A-Z, 0-9, _, starting with " +
			"a letter; names starting with `SUPABASE_` or `WANDIT_` are reserved — " +
			"use `enable_ai` for AI keys and `set_secret` with `source: generate` " +
			"for app-generated signing keys), plus an optional short `label` and " +
			"`helper` hint. The user's values are encrypted with AES-256-GCM and " +
			"saved directly to Cloud → Secrets without ever entering chat. When " +
			"resumed, the result lists each secret with `status` (`saved` or " +
			"`skipped`) and `synced` (`true` when already pushed to Supabase Edge " +
			"Functions as `Deno.env.get(name)`).",
		inputSchema: requestSecretHostToolInputSchema,
	});
}
