/**
 * Shared contract for the V2 builder harness lifecycle.
 * The `builder-turn` task parses stored harness state and the turn spec
 * with these schemas. The task writes the assistant message metadata with them.
 */
import { z } from "zod";

import { askUserKindSchema } from "../v1/ai-chat";
import { fileRefSchema } from "../v1/attachments";
import { composerMetadataSchema } from "../v1/chats";
import {
	presentPlanHostToolInputSchema,
	requestSecretItemSchema,
} from "./host-tools";
import { PREVIEW_TARGETS_MAX, previewTargetSchema } from "./preview";
import { securityFixTargetSchema } from "./security-scan";
import {
	builderThinkingSchema,
	builderTurnActionSchema,
	builderTurnModeSchema,
	turnApprovalAnswerSchema,
	turnQuestionAnswerSchema,
	turnSecretAnswerSchema,
} from "./turns";

/** The `builder_harness` db enum values, for JSON fields that carry one. */
export const harnessKindSchema = z.enum(["claude_code", "opencode"]);

/** One of the two `builder_harness` enum values; the task writes it on the row. */
export type HarnessKindContract = z.infer<typeof harnessKindSchema>;

/**
 * One paused harness interaction the user must answer before the turn
 * can continue. `question` mirrors a pending `ask_user` call (or a
 * built-in `askUserQuestions` call); `approval` mirrors a pending
 * host-tool approval; `plan` mirrors a pending `present_plan` call.
 * `suspendTurn` writes them into the resume envelope so a later turn can
 * answer each by id.
 */
export const harnessPendingInteractionSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("question"),
		// The tool that asked. Envelopes saved before `ask_user` existed have
		// no value; only the built-in tool asked then.
		tool: z.enum(["ask_user", "askUserQuestions"]).default("askUserQuestions"),
		// Harness call id of the pending tool call.
		toolCallId: z.string().min(1),
		questions: z.array(
			z.object({
				id: z.string().min(1),
				question: z.string(),
				// Old envelopes have no kind; their questions were single choices.
				kind: askUserKindSchema.default("single-choice"),
				helper: z.string().optional(),
				maxFiles: z.int().min(1).max(6).optional(),
				options: z.array(
					z.object({
						id: z.string().min(1),
						label: z.string(),
						description: z.string().optional(),
						// Design world skill id; the task adds the world card.
						worldId: z.string().optional(),
						// True on the option the agent advises.
						recommended: z.boolean().optional(),
					}),
				),
				// The theme question of `ask_user`. The task adds the 3 theme
				// cards to `options`; the answer turn writes the picked theme.
				theme: z.object({ business: z.string() }).optional(),
			}),
		),
	}),
	z.object({
		kind: z.literal("approval"),
		// Approval id the harness issued for the pending call.
		approvalId: z.string().min(1),
		toolCallId: z.string().min(1),
		toolName: z.string().min(1),
		// JSON text of the tool call input, as the harness reported it.
		input: z.string(),
	}),
	z.object({
		kind: z.literal("plan"),
		// Harness call id of the pending `present_plan` call.
		toolCallId: z.string().min(1),
		// The plan, cut to the card limits by the harness adapter.
		plan: presentPlanHostToolInputSchema,
	}),
	z.object({
		kind: z.literal("secret_request"),
		// Harness call id of the pending `request_secret` call.
		toolCallId: z.string().min(1),
		// Optional short heading; UI defaults to "Add secret" / "Update secret".
		title: z.string().optional(),
		// Validated, deduplicated secret entries cut to card limits.
		secrets: z.array(requestSecretItemSchema).min(1).max(4),
	}),
]);

/** One paused interaction; the union of the question, approval, and plan cards. */
export type HarnessPendingInteraction = z.infer<
	typeof harnessPendingInteractionSchema
>;

/**
 * The `builder_sessions.resumeState` envelope the task writes and reads:
 * the harness kind plus the opaque adapter payload as a JSON string.
 * `saveResumeState` is the writer.
 */
export const harnessResumeEnvelopeSchema = z.object({
	harness: harnessKindSchema,
	/** `JSON.stringify(session.detach())` output; the API never reads it. */
	payload: z.string(),
	/**
	 * The question/approval cards a suspended turn waits on. A plain
	 * detach writes `[]`; `suspendTurn` fills it from the harness state.
	 */
	pending: z.array(harnessPendingInteractionSchema).default([]),
	/**
	 * The mode of the turn that wrote the envelope. A paused call continues
	 * only in the same mode: the harness fixes the tool list per session.
	 * Envelopes saved before Plan Mode existed came from build turns.
	 */
	mode: builderTurnModeSchema.default("build"),
});

/** The `builder_sessions.resumeState` column after the envelope parse. */
export type HarnessResumeEnvelope = z.infer<typeof harnessResumeEnvelopeSchema>;

/**
 * The lifecycle payload stored inside the envelope. Two shapes exist:
 * `resume-session` is a detached session, `continue-turn` is a turn
 * suspended on a question or an approval. `data`, `pendingToolResults`,
 * `pendingToolApprovals`, and `turnSettings` are opaque adapter state the
 * API never reads: they pass through untouched, the exception to the
 * no-unknown rule.
 */
export const harnessResumeStateSchema = z.union([
	z.looseObject({
		type: z.literal("resume-session"),
		harnessId: z.literal("claude-code"),
		specificationVersion: z.literal("harness-v1"),
	}),
	z.looseObject({
		type: z.literal("continue-turn"),
		harnessId: z.literal("claude-code"),
		specificationVersion: z.literal("harness-v1"),
	}),
]);

/** The value the task hands to `createSession` after the envelope parse. */
export type HarnessResumeStatePayload = z.infer<
	typeof harnessResumeStateSchema
>;

/**
 * `messages.metadata` of a V2 turn assistant row. Written by
 * `insertTurnAssistantMessage`. The admin conversation view reads `usage`.
 * The history routes drop `usage`, because the browser gets no token counts.
 */
export const turnAssistantMessageMetadataSchema = z.object({
	// The sums of the `llm_proxy_requests` rows of the turn.
	usage: z.object({
		inputTokens: z.int().nonnegative(),
		outputTokens: z.int().nonnegative(),
		cacheReadTokens: z.int().nonnegative(),
		cacheWriteTokens: z.int().nonnegative(),
		// Centi-credits (1 credit = 100 centi-credits).
		credits: z.int().nonnegative(),
	}),
	model: z.string(),
	harness: harnessKindSchema,
	// code.storage commit the turn pushed; null when the commit step failed.
	outputCommitSha: z.string().nullable(),
});

/** The `messages.metadata` value of a V2 assistant row, as the task writes it. */
export type TurnAssistantMessageMetadata = z.infer<
	typeof turnAssistantMessageMetadataSchema
>;

/**
 * The `builder_turns.spec` jsonb value. `BuilderTurnsRepository.create`
 * writes it at queue time from `BuilderTurnSpec`; the task parses it back
 * here because jsonb returns `unknown`.
 */
export const builderTurnSpecSchema = z.object({
	message: z.string(),
	attachments: z.array(fileRefSchema),
	composer: composerMetadataSchema.nullable(),
	// The answer to a `data-approval` card.
	approval: turnApprovalAnswerSchema.optional(),
	// The answers to the `data-question` cards. Specs saved before the
	// answers existed have none; `message` then answers the cards.
	answers: z.array(turnQuestionAnswerSchema).default([]),
	// The answer to an open `data-secret-request` card (names only, never values).
	secretAnswer: turnSecretAnswerSchema.optional(),
	// The elements the user picked in the preview. Specs saved before
	// targets existed have none.
	targets: z.array(previewTargetSchema).max(PREVIEW_TARGETS_MAX).default([]),
	// Plan Mode or a build. Specs saved before Plan Mode existed were builds.
	mode: builderTurnModeSchema.default("build"),
	// The thinking level that the run token carries to the LLM proxy. Specs
	// saved before the control existed have none: `balanced`.
	thinking: builderThinkingSchema.default("balanced"),
	// The @-tag of the sources menu. Specs saved before the menu have none.
	action: builderTurnActionSchema.optional(),
	// Findings started from the Security panel Fix button. Absent on normal turns.
	securityFix: securityFixTargetSchema.optional(),
});

/** Parsed `builder_turns.spec`; `message` may be empty when attachments carry the turn. */
export type BuilderTurnSpecPayload = z.infer<typeof builderTurnSpecSchema>;
