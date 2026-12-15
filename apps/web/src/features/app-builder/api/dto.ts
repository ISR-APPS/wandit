/**
 * Data shapes of the V2 app builder workspace, UI side only.
 * Read by every component under features/app-builder and by the services.
 * A shape moves into packages/contracts as a zod schema when its API route
 * lands; this file then re-exports it, like the Code view types.
 */

import type {
	AppLanguage,
	AskUserKind,
	BuilderTurnAction,
	CodeSnapshotResponse,
	HarnessCompactionOutput,
	ProjectAccess,
	ProjectEngine,
	StarterTemplateNoteData,
	TargetPlatform,
	TurnDataParts,
	TurnErrorData,
	TurnPlanData,
	TurnQuestionOption,
	TurnSecretRequestData,
	TurnSecurityReportData,
	TurnSummaryData,
	TurnTargetsData,
} from "@wandit/contracts";
import type { UIMessage } from "ai";

/**
 * What Wandit builds: the `targetPlatform` values of the API. Changes the
 * preview frame, the More panels, and the publish targets.
 */
export type AppProjectKind = TargetPlatform;

export type AppProject = {
	id: string;
	name: string;
	/** Set at creation from `targetPlatform`, or from the `desktop-app` framework. It never changes, so Settings shows it as a badge. */
	kind: AppProjectKind;
	/** Languages the agent builds the app in, from `projects.languages`. Settings lists them read-only. */
	languages: AppLanguage[];
	/** Version of the template the project started from, for example "1.4.0". null until the create flow sets it. */
	templateVersion: string | null;
	/** Builder of the project, from `GET /api/v2/projects/:id`. The Backend group of the More view shows only for `v2_app`. */
	engine: ProjectEngine;
	/** Count of saved versions, from the API. The publish popover shows it as "v{n}". */
	versionNumber: number;
	/** Versions saved after the live commit; every version before the first publish. 0 means the live app is current. */
	unpublishedChanges: number;
	/** False while the project holds only the template. The preview then covers the frame: the build step during a turn, else the waiting note. */
	hasCodeChanges: boolean;
	/**
	 * Catalog id of the starter template the project started from. Null for a project from a prompt,
	 * and after the host could not apply the starter template. Set with `hasCodeChanges` false: the host applies it now.
	 */
	starterTemplateId: string | null;
	/**
	 * The caller's project role and the project's workspace. Every V2 panel reads it,
	 * never the workspace header role. Absent from an older API: full access, as before.
	 */
	access?: ProjectAccess;
};

/**
 * What a step row of the activity feed shows. Picks the icon and the label.
 * lib/turn-parts.ts maps each harness tool name to one kind. `deepSearch`
 * is a `web_search` call with the input `depth: "deep"`.
 */
export type BuilderStepKind =
	| "edit"
	| "explore"
	| "run"
	| "web"
	| "deepSearch"
	| "clone"
	| "image"
	| "database"
	| "databaseCheck"
	| "deploy"
	| "secret"
	| "network"
	| "guide"
	| "task"
	| "other";

/** Life state of a step row: the tool call runs, ended, failed, or did not run. */
export type BuilderStepState = "running" | "done" | "error" | "skipped";

/**
 * The part of the app that an edit changes, in plain words for the chat
 * status line, for example "styles" for `global.css`. lib/turn-parts.ts
 * reads it from the file path; "code" is the fallback.
 */
export type BuilderEditArea =
	| "styles"
	| "pages"
	| "components"
	| "texts"
	| "images"
	| "database"
	| "settings"
	| "code";

/** One line of a unified diff, without the leading sign. */
export type BuilderDiffLine = {
	kind: "add" | "remove" | "context";
	text: string;
};

/** One web page that a `web_search` call of a reply found. lib/turn-parts.ts makes it from the tool output. */
export type BuilderSource = {
	/** Page URL as the search sent it. One source per URL. */
	url: string;
	/** `url` when its protocol is http: or https:, else null: the row then renders no link. */
	href: string | null;
	/** Page title; the hostname when the page has no title. */
	title: string;
	/** Host of `url` without a leading "www.", for example "react.dev". The inline chips match links on it. */
	hostname: string;
	/** Site icon URL, always https:; null when the search sent none or another scheme. */
	favicon: string | null;
};

/**
 * Custom data parts of an assistant message, made by lib/turn-parts.ts.
 * `thought`, `step`, and `note` are the activity of the turn: the details
 * panel shows them, the production chat does not. `summary` gives the work
 * time and the changed files. `question` is one question of the agent.
 * `approval` waits for the user to allow a tool call. `plan` is the plan
 * of a Plan Mode turn that waits for "Build this plan". `error` is a turn
 * failure. `stopped` marks a turn the user stopped. `receipt` is the
 * settled cost of a turn. `compaction` marks the point where the harness
 * summarized the older conversation; both views show it. `security-report`
 * ends a `security_scan` turn: the counts of its findings. `targets` sits in
 * a user message: the elements it picked in the preview. `action` sits in a
 * user message too: the @-tag of the sources menu. `starter-template`
 * is the note of a project that started from a starter template.
 * `sources` lists the pages of the `web_search` calls; the reply footer
 * shows them. `follow-ups` holds the next ideas of `suggest_follow_ups`.
 */
export type BuilderDataParts = {
	thought: {
		/** The reasoning text the model streamed; "" when it sent none. */
		text: string;
		/** Whole seconds of the block, from the `data-thought` part; null in rows stored before it. */
		seconds: number | null;
		/** True while the block still streams in the running turn. */
		isStreaming: boolean;
	};
	step: {
		kind: BuilderStepKind;
		state: BuilderStepState;
		/** File name, host, or skill name shown in the mono chip; null when the label says enough. */
		target: string | null;
		/** The model's own sentence for a command, in the user's language; null when absent. */
		description: string | null;
		/** Technical lines behind the chevron: diff lines, the command and the end of its output, the SQL. */
		detail: BuilderDiffLine[];
		/** Part of the app an edit changes, from the file path; null for a step that is not an edit. */
		area: BuilderEditArea | null;
		/**
		 * Image the step read or made: a `data:` URL for a read of an image
		 * file, the https URL for a generated image. Null for other steps.
		 */
		imageUrl: string | null;
		/** True when `set_secret` answered `missing`: the project has no stored value. The row links to the Secrets panel. */
		isSecretMissing?: boolean;
	};
	/**
	 * Text the agent wrote between its steps, for example "Now the texts…".
	 * Only the text after the last step is the final answer; it stays a
	 * `text` part. While the turn runs, every text is a note.
	 */
	note: { text: string };
	/** The `data-turn-summary` payload: work time in whole seconds and the changed files. */
	summary: TurnSummaryData;
	question: {
		/** Harness call id of the paused tool call; the answer sends it back. */
		toolCallId: string;
		/** Question id inside that call, for example `question-0`. */
		questionId: string;
		question: string;
		/** Picks the tray body: chips, world cards, an upload zone, or the textarea only. */
		kind: AskUserKind;
		/** One short line under the question, or null. */
		helper: string | null;
		/** Upload limit of an `attachments` question; null means the tray default. */
		maxFiles: number | null;
		options: TurnQuestionOption[];
		/** True while no reply follows the question and no turn runs. The tray shows it. */
		isOpen: boolean;
		/** True once a later reply exists. The thread then shows the question with a check. */
		isAnswered: boolean;
	};
	approval: {
		/** Id the harness issued for the pending call; the answer sends it back. */
		approvalId: string;
		/** Host tool that waits, for example "request_network_host". */
		toolName: string;
		/** JSON text of the tool call input, as the harness reported it. */
		input: string;
		/** null while the approval is open or unknown after a reload. */
		decision: "approved" | "denied" | null;
		/** false once a later user turn answered the card. */
		isOpen: boolean;
	};
	/**
	 * The `data-plan` payload: the plan of a paused `present_plan` call.
	 * `isOpen` is true while no reply follows and no turn runs; only an open
	 * card shows the "Build this plan" button.
	 */
	plan: TurnPlanData & { isOpen: boolean };
	/**
	 * The `data-secret-request` payload: secrets the agent asks the user to
	 * save via the encrypted inline tray above the composer.
	 */
	"secret-request": TurnSecretRequestData & {
		/** True while no reply follows and no turn runs. The secret tray opens for it. */
		isOpen: boolean;
		/** True once a later reply exists. The chat shows a compact key receipt. */
		isAnswered: boolean;
	};
	/**
	 * The `data-turn-error` payload. `mode` is the mode of the failed turn,
	 * from the payload or the live `data-turn-created` frame. Retry reads it.
	 */
	error: TurnErrorData;
	/** The `data-turn-done` status of a turn the user stopped. */
	stopped: { status: "canceled" };
	receipt: {
		/** Whole credits, rounded up from the centi-credits the stream sends. */
		credits: number;
		inputTokens: number;
		outputTokens: number;
		/** Prompt tokens the model read from its cache. Not part of `inputTokens`. */
		cacheReadTokens: number;
		/** Prompt tokens the model wrote to its cache. Not part of `inputTokens`. */
		cacheWriteTokens: number;
	};
	/** The parsed `output` of the harness `compaction` tool part: the trigger and the token counts. */
	compaction: HarnessCompactionOutput;
	/** The `data-security-report` payload as the stream sends it. The chat card shows it; the panel reads the full report. */
	"security-report": TurnSecurityReportData;
	targets: TurnTargetsData;
	/** The @-tag the user sent, from the optimistic part of use-builder-chat.ts or the stored user row. The bubble shows it. */
	action: BuilderTurnAction;
	/** The `data-starter-template` payload: the catalog id, and `applied` or `failed`. The apply step stores it; no turn sends it. */
	"starter-template": StarterTemplateNoteData;
	/** Pages of every `web_search` call of the reply, first seen first. Present only with at least one page. */
	sources: { sources: BuilderSource[] };
	/** Prompts of the last `suggest_follow_ups` call of the reply, 2 or 3. A click sends one as the next message. */
	"follow-ups": { followUps: string[] };
};

/** Optional attribution metadata carried on hydrated and live builder messages. */
export type BuilderMessageMetadata = {
	/** ISO timestamp from `messages.created_at` for hydrated rows; absent on live turns. */
	createdAt?: string;
	/** V2 `builder_turns.id` UUID extracted from the live `data-turn-created` frame. */
	turnId?: string;
};

/** One chat message in the AI SDK shape, as lib/turn-parts.ts maps it from a `TurnMessage`. */
export type BuilderMessage = UIMessage<
	BuilderMessageMetadata,
	BuilderDataParts
>;

/** A message part of the builder. Same union the AI SDK gives for BuilderMessage. */
export type BuilderMessagePart = BuilderMessage["parts"][number];

/**
 * The real V2 message shape: optional attribution metadata, and the `data-*` parts the turn
 * stream sends (contracts `v2/turns.ts`). The cards stay on `BuilderMessage`;
 * `lib/turn-parts.ts` maps `TurnMessage` to it.
 */
export type TurnMessage = UIMessage<BuilderMessageMetadata, TurnDataParts>;

/** One part of a real V2 message: text, file, reasoning, or a `data-*` card. */
export type TurnMessagePart = TurnMessage["parts"][number];

/** A folder or a file of the project, for the Code view tree. */
export type { CodeTreeNode } from "@wandit/contracts";

/**
 * The Code view tree, the branch, and the file it opens first, as
 * `GET /api/v2/projects/:id/code` answers them. The prefetched `files` of
 * that answer go into the file query cache instead.
 */
export type CodeSnapshot = Omit<CodeSnapshotResponse, "files">;

/**
 * What the Code view shows for one path. `path` is relative to the
 * worktree root, for example `src/routes/index.tsx`. `size` is in bytes.
 * `missing` also covers a path the API refuses, like `.env`.
 */
export type CodeFile =
	| { kind: "text"; path: string; content: string; size: number }
	| { kind: "binary"; path: string; size: number }
	| { kind: "tooLarge"; path: string }
	| { kind: "missing"; path: string };
