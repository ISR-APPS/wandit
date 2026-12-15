/**
 * Maps the real turn stream messages (`TurnMessage`) to the card shapes the
 * chat components render (`BuilderMessage`). use-builder-thread.ts calls
 * `toBuilderMessages`, `livePhaseOf`, `latestTurnModeOf`, and
 * `contextUsageOf`. chat-pane.tsx calls
 * `liveStatusOf` for its status line; the chat and the details panel call
 * `isActivityPart` and `workedDurationOf`. context-ring.tsx calls
 * `contextToneOf`. message-sources.tsx calls `webHostOf`. Pure functions, no React, no
 * copy: the components translate each row.
 */

import {
	applyMigrationToolInputSchema,
	type BuilderTurnMode,
	deployFunctionToolInputSchema,
	generateImageHostToolInputSchema,
	generateImageHostToolOutputSchema,
	HARNESS_COMPACTION_TOOL_NAME,
	harnessCompactionOutputSchema,
	requestNetworkHostToolInputSchema,
	runSqlToolInputSchema,
	setSecretToolInputSchema,
	setSecretToolOutputSchema,
	suggestFollowUpsHostToolInputSchema,
	type TurnStreamPhase,
	webSearchHostToolOutputSchema,
} from "@wandit/contracts";
import {
	type DynamicToolUIPart,
	getToolName,
	isToolUIPart,
	type ToolUIPart,
} from "ai";
import { z } from "zod";

import type {
	BuilderDataParts,
	BuilderDiffLine,
	BuilderEditArea,
	BuilderMessage,
	BuilderMessagePart,
	BuilderSource,
	BuilderStepKind,
	BuilderStepState,
	TurnMessage,
	TurnMessagePart,
} from "../api/dto";

// Harness tool names by row kind. Common built-ins arrive camelCase,
// other built-ins keep PascalCase, and host tools arrive with bare names.
// A name that is not here is "other".
const STEP_KIND_BY_TOOL_NAME = new Map<string, BuilderStepKind>([
	["edit", "edit"],
	["write", "edit"],
	["NotebookEdit", "edit"],
	["read", "explore"],
	["glob", "explore"],
	["grep", "explore"],
	["LSP", "explore"],
	["bash", "run"],
	["Monitor", "run"],
	["webSearch", "web"],
	["WebFetch", "web"],
	// Web search host tool. Its input has `query`.
	["web_search", "web"],
	// Page read host tool. Its input has `url`.
	["web_fetch", "web"],
	// The two host tools of a site clone: the capture of the source page, and the compare of the clone with it.
	["capture_site", "clone"],
	["compare_clone", "clone"],
	["generate_image", "image"],
	["apply_migration", "database"],
	["apply_destructive_migration", "database"],
	["run_sql_write", "database"],
	["run_sql", "databaseCheck"],
	["get_advisors", "databaseCheck"],
	["deploy_function", "deploy"],
	["set_secret", "secret"],
	// `enable_ai` stores the gateway key and URL as two Edge Function secrets.
	["enable_ai", "secret"],
	["request_network_host", "network"],
	["Skill", "guide"],
	["Agent", "task"],
]);

// Tools that get no row. The to-do list, the task list, the tool search,
// internal skill loads, and the plan mode are agent bookkeeping. The questions
// show in the tray, and the plan of `present_plan` shows as the plan card.
// A compaction shows as its own divider line (assistantPartsOf). The ideas of
// `suggest_follow_ups` show as the follow-up rows under the reply.
const HIDDEN_TOOL_NAMES = new Set([
	HARNESS_COMPACTION_TOOL_NAME,
	"TodoWrite",
	"TaskCreate",
	"TaskGet",
	"TaskUpdate",
	"TaskList",
	"TaskStop",
	"TaskOutput",
	"ToolSearch",
	"EnterPlanMode",
	"ExitPlanMode",
	"Skill",
	"ask_user",
	"askUserQuestions",
	"present_plan",
	"request_secret",
	"suggest_follow_ups",
]);

// Text that the sandbox guard or harness permission layer writes when it stops a call.
// The call did not run, and the agent tries another way, so the row hides. The stored message keeps the text.
const GUARD_ERROR_MARKERS: readonly RegExp[] = [
	/denied by wandit rules:/,
	/wandit pre-tool-use:/,
	/Permission to use [\s\S]+ has been denied/,
];

// Internal harness, skill, and agent-instruction paths that must not leak into the chat activity feed.
const INTERNAL_HARNESS_PATH_PATTERN =
	/(?:^|[\s/"'=:,])(?:\.claude(?:\/|[\s"'`;&|)]|$)|(?:CLAUDE(?:\.local)?|AGENTS|STARTER)\.md(?:[\s"'`;&|)]|$))|(?:^|[\s"'=:,])\/tmp\/wandit(?:\/|[\s"'`;&|)]|$)/;

// Routine file-not-found messages when the agent probes optional files during exploration.
const ROUTINE_NOT_FOUND_PATTERN =
	/file does not exist|no such file or directory/i;

// Internal sandbox workspace root. Stripped from displayed paths and error text.
const SANDBOX_WORKSPACE_PATTERN =
	/\/vercel\/workspace(?:\/|(?=$|[\s"'`:;,.?!)}\]]))/g;

// Host tools report a failure as a normal output with a status. These
// statuses mean that the call did not do its job.
const FAILED_OUTPUT_STATUSES = new Set([
	"failed",
	"unavailable",
	"denied",
	"missing",
	"backend_not_ready",
	"backend_paused",
	"rate_limited",
]);

// These statuses mean that the call stopped before it ran.
const SKIPPED_OUTPUT_STATUSES = new Set(["needs_approval", "skipped"]);

/**
 * Most detail lines one row shows behind its chevron; a longer block is cut.
 * The shell output of a run row is cut by characters instead.
 */
const DETAIL_MAX_LINES = 40;

/** 2 KB of shell output, counted in characters. A run row shows the end of the output. */
const RUN_OUTPUT_MAX_CHARS = 2_048;

/**
 * Tokens before the compaction point where the context ring starts its
 * warning tone. Zack's rule: on the 450,000 point it starts at 400,000.
 */
const CONTEXT_NOTICE_MARGIN_TOKENS = 50_000;

const toolOutputStatusSchema = z.object({ status: z.string() });

// The output fields of a shell call that a run row reads.
const runToolOutputSchema = z.object({
	stdout: z.string().optional(),
	stderr: z.string().optional(),
});

// The output of an image read tool call. The harness passes the
// tool result through, so the image arrives as base64 bytes. Only raster
// types and plain base64 pass: the details panel puts it in an <img> src.
const readImageOutputSchema = z.object({
	type: z.literal("image"),
	file: z.object({
		base64: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
		type: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
	}),
});

// The plain area of an edited file, first match wins. The path can be
// relative or absolute, so each rule matches a folder name or an end.
// The page and component folders are the ones of the web and mobile templates.
// No "messages" folder for the texts: a chat app has a `routes/messages` page.
const EDIT_AREA_RULES: readonly [RegExp, BuilderEditArea][] = [
	[/\.(png|jpe?g|gif|webp|avif|svg|ico)$/i, "images"],
	[/\.(css|scss|sass|less)$/i, "styles"],
	[/(^|\/)(i18n|locales?|translations)\//i, "texts"],
	// Edge functions in supabase/functions are server code, not the database.
	[/(^|\/)supabase\/migrations\/|\.sql$/i, "database"],
	[
		/(^|\/)(package\.json|app\.json|eas\.json|tsconfig[^/]*\.json|[^/]+\.config\.[cm]?[jt]s)$/i,
		"settings",
	],
	[/(^|\/)(components|ui)\//i, "components"],
	[/(^|\/)src\/(routes|app|pages)\//i, "pages"],
];

// The input fields of built-in tools that a row reads. During
// `input-streaming` the input is partial, so every field is optional.
const builtinToolInputSchema = z.object({
	file_path: z.string().optional(),
	notebook_path: z.string().optional(),
	filePath: z.string().optional(),
	old_string: z.string().optional(),
	new_string: z.string().optional(),
	content: z.string().optional(),
	new_source: z.string().optional(),
	command: z.string().optional(),
	description: z.string().optional(),
	pattern: z.string().optional(),
	path: z.string().optional(),
	query: z.string().optional(),
	url: z.string().optional(),
	prompt: z.string().optional(),
	skill: z.string().optional(),
	// The `web_search` host tool: "standard" or "deep". A string keeps the row of an unknown value.
	depth: z.string().optional(),
});

type BuiltinToolInput = z.infer<typeof builtinToolInputSchema>;

/**
 * One tool part of a turn message: a `tool-<name>` part, or a `dynamic-tool`
 * part for a call whose input failed the tool schema.
 */
type ToolPart = ToolUIPart | DynamicToolUIPart;

/** The step data of one row, without the parts the component adds. */
type Step = BuilderDataParts["step"];

/** The last segment of a slash path, for example `styles.css`. */
function fileNameOf(path: string): string {
	return path.split("/").at(-1) || path;
}

/** The plain area of an edited file path; "code" when no rule matches. */
function editAreaOf(path: string): BuilderEditArea {
	return EDIT_AREA_RULES.find(([pattern]) => pattern.test(path))?.[1] ?? "code";
}

/**
 * The image of a step, or null. A read of an image file gives a `data:`
 * URL. A generated image gives its URL, only on https: the agent output is
 * not trusted.
 */
function imageUrlOf(toolName: string, output: unknown): string | null {
	if (toolName === "read") {
		const read = readImageOutputSchema.safeParse(output);
		return read.success
			? `data:${read.data.file.type};base64,${read.data.file.base64}`
			: null;
	}
	if (toolName === "generate_image") {
		const generated = generateImageHostToolOutputSchema.safeParse(output);
		if (!generated.success || generated.data.status !== "generated") {
			return null;
		}
		const { url } = generated.data;
		return parsedUrlOf(url)?.protocol === "https:" ? url : null;
	}
	return null;
}

/** The host of a URL, or null when the text is not a URL. */
function hostOf(url: string): string | null {
	return parsedUrlOf(url)?.host ?? null;
}

/** The parsed URL, or null when the text is not a URL. Safari 16 has no `URL.canParse`. */
function parsedUrlOf(url: string): URL | null {
	try {
		return new URL(url);
	} catch (error) {
		// new URL throws a TypeError for text that is not a URL.
		if (error instanceof TypeError) return null;
		throw error;
	}
}

/**
 * The pages of every `web_search` call of one reply, one per URL, first seen
 * first. A bad output shape or a URL that does not parse adds nothing.
 */
function sourcesOf(parts: readonly TurnMessagePart[]): BuilderSource[] {
	const sources = new Map<string, BuilderSource>();
	for (const part of parts) {
		if (
			!isToolUIPart(part) ||
			getToolName(part) !== "web_search" ||
			part.state !== "output-available"
		) {
			continue;
		}
		const output = webSearchHostToolOutputSchema.safeParse(part.output);
		if (!output.success || output.data.status !== "ok") continue;
		for (const result of output.data.results) {
			const url = parsedUrlOf(result.url);
			if (url === null || sources.has(result.url)) continue;
			const hostname = bareHostOf(url);
			// A javascript:, data:, or mailto: URL has no host: no row, and no chip match.
			if (hostname === "") continue;
			// Security: the browser loads the icon, and a link opens the page. An old
			// stored turn can hold any scheme, so only https: icons and web links pass.
			const favicon =
				result.favicon !== undefined &&
				parsedUrlOf(result.favicon)?.protocol === "https:"
					? result.favicon
					: null;
			sources.set(result.url, {
				url: result.url,
				href:
					url.protocol === "https:" || url.protocol === "http:"
						? result.url
						: null,
				title: result.title.trim() || hostname,
				hostname,
				favicon,
			});
		}
	}
	return [...sources.values()];
}

/**
 * The ideas of the last `suggest_follow_ups` call of one reply, or null.
 * The input comes from the model, so a bad shape shows nothing. An earlier
 * call never counts, also when the last one is bad.
 */
function followUpsOf(parts: readonly TurnMessagePart[]): string[] | null {
	const call = parts.findLast(
		(part): part is ToolPart =>
			isToolUIPart(part) && getToolName(part) === "suggest_follow_ups",
	);
	// Only a call the harness ran counts. A streaming input is partial, and a
	// plan or scan turn has no such tool, so its call ends in an error.
	if (call === undefined || call.state !== "output-available") return null;
	const input = suggestFollowUpsHostToolInputSchema.safeParse(call.input);
	return input.success ? input.data.followUps : null;
}

/** The host of a parsed URL without a leading "www.", for example "react.dev". "" for a URL with no host. */
function bareHostOf(url: URL): string {
	return url.hostname.replace(/^www\./, "");
}

/**
 * The bare host of an http: or https: link, or null for any other text.
 * message-sources.tsx matches the links of an answer to its sources with it.
 */
export function webHostOf(href: string): string | null {
	const url = parsedUrlOf(href);
	if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
		return null;
	}
	return bareHostOf(url) || null;
}

/** One line per text line, all in the same tone. */
function linesOf(
	text: string,
	kind: BuilderDiffLine["kind"],
): BuilderDiffLine[] {
	return text.split("\n").map((line) => ({ kind, text: line }));
}

/**
 * The last RUN_OUTPUT_MAX_CHARS characters of a shell output, with one "…"
 * line in front when text was cut. No lines for an empty output.
 */
function outputTailOf(
	text: string,
	kind: BuilderDiffLine["kind"],
): BuilderDiffLine[] {
	const trimmed = text.trimEnd();
	if (trimmed === "") return [];
	if (trimmed.length <= RUN_OUTPUT_MAX_CHARS) return linesOf(trimmed, kind);
	return [
		{ kind: "context", text: "…" },
		...linesOf(trimmed.slice(-RUN_OUTPUT_MAX_CHARS), kind),
	];
}

/** stdout, then stderr, of a parsed shell result; "" when it has neither. */
function shellTextOf(output: z.infer<typeof runToolOutputSchema>): string {
	return [output.stdout, output.stderr]
		.filter((text): text is string => text !== undefined && text !== "")
		.join("\n");
}

/** Removes the internal `/vercel/workspace` prefix from displayed paths and error text. */
function stripSandboxRoot(text: string): string {
	return text.replace(SANDBOX_WORKSPACE_PATTERN, "");
}

/** True when any path, pattern, or command field targets internal harness or temporary files. */
function targetsInternalHarnessPath(input: BuiltinToolInput): boolean {
	const fields = [
		input.file_path,
		input.filePath,
		input.notebook_path,
		input.path,
		input.pattern,
		input.command,
	];
	return fields.some(
		(value) => value !== undefined && INTERNAL_HARNESS_PATH_PATTERN.test(value),
	);
}

/** Extracts plain error text from a failed tool part, unwrapping shell JSON when present. */
function failedErrorTextOf(
	part: Extract<ToolPart, { state: "output-error" }>,
	kind: BuilderStepKind,
): string {
	if (kind !== "run") return part.errorText;
	try {
		const output = runToolOutputSchema.safeParse(JSON.parse(part.errorText));
		if (output.success && shellTextOf(output.data) !== "") {
			return shellTextOf(output.data);
		}
	} catch (error) {
		// Not JSON: the harness sent a plain sentence, which shows as it is.
		if (!(error instanceof SyntaxError)) throw error;
	}
	return part.errorText;
}

/** True when a failed explore or shell probe hit a routine missing-file error. */
function isRoutineNotFound(kind: BuilderStepKind, part: ToolPart): boolean {
	if (part.state !== "output-error") return false;
	if (kind !== "explore" && kind !== "run") return false;
	return ROUTINE_NOT_FOUND_PATTERN.test(failedErrorTextOf(part, kind));
}

/**
 * The end of the shell output of a run row. A failed call carries its
 * result as JSON text in `errorText`; any other error text shows as it is.
 */
function runOutputLinesOf(part: ToolPart): BuilderDiffLine[] {
	if (part.state === "output-available") {
		const output = runToolOutputSchema.safeParse(part.output);
		return output.success
			? outputTailOf(stripSandboxRoot(shellTextOf(output.data)), "context")
			: [];
	}
	if (part.state !== "output-error") return [];
	return outputTailOf(
		stripSandboxRoot(failedErrorTextOf(part, "run")),
		"remove",
	);
}

/** The first DETAIL_MAX_LINES lines, then one "…" line when lines were cut. */
function capLines(lines: BuilderDiffLine[]): BuilderDiffLine[] {
	return lines.length > DETAIL_MAX_LINES
		? [...lines.slice(0, DETAIL_MAX_LINES), { kind: "context", text: "…" }]
		: lines;
}

/**
 * The state of one tool part, or null when the part gets no row. A call
 * that waits for an approval hides: the approval card of the message
 * covers it. A call that never got its output ran when the turn stopped.
 */
function stepStateOf(part: ToolPart, isLive: boolean): BuilderStepState | null {
	switch (part.state) {
		case "input-streaming":
		case "input-available":
			return isLive ? "running" : "skipped";
		case "approval-requested":
		case "approval-responded":
			return null;
		case "output-denied":
			return "skipped";
		case "output-error":
			return "error";
		case "output-available": {
			const output = toolOutputStatusSchema.safeParse(part.output);
			if (!output.success) return "done";
			if (FAILED_OUTPUT_STATUSES.has(output.data.status)) return "error";
			if (SKIPPED_OUTPUT_STATUSES.has(output.data.status)) return "skipped";
			return "done";
		}
	}
}

/** The target, the description, and the detail lines of one tool call. */
function stepContentOf(
	toolName: string,
	kind: BuilderStepKind,
	input: BuiltinToolInput,
	rawInput: unknown,
): Pick<Step, "target" | "description" | "detail"> {
	switch (kind) {
		case "edit": {
			const path = input.file_path ?? input.notebook_path;
			const cleanPath = path === undefined ? undefined : stripSandboxRoot(path);
			const detail =
				toolName === "edit"
					? [
							...linesOf(input.old_string ?? "", "remove"),
							...linesOf(input.new_string ?? "", "add"),
						]
					: linesOf(input.content ?? input.new_source ?? "", "add");
			return {
				target:
					cleanPath === undefined || cleanPath === ""
						? null
						: fileNameOf(cleanPath),
				description: null,
				detail: capLines(detail),
			};
		}
		case "explore": {
			// A single read names its file. A search names no file: the pattern
			// goes to the detail lines.
			const path = input.file_path ?? input.filePath;
			const cleanPath = path === undefined ? undefined : stripSandboxRoot(path);
			const searched = [input.pattern, input.path]
				.filter((value): value is string => value !== undefined)
				.map(stripSandboxRoot)
				.filter((value) => value !== "");
			return {
				target:
					toolName === "read" && cleanPath !== undefined && cleanPath !== ""
						? fileNameOf(cleanPath)
						: null,
				description: null,
				detail: capLines(
					linesOf(cleanPath ?? searched.join("  "), "context").filter(
						(line) => line.text !== "",
					),
				),
			};
		}
		case "run":
			return {
				target: null,
				description:
					input.description === undefined
						? null
						: stripSandboxRoot(input.description),
				detail: capLines(
					linesOf(stripSandboxRoot(input.command ?? ""), "context"),
				),
			};
		case "web":
		case "deepSearch": {
			const host = input.url === undefined ? null : hostOf(input.url);
			return {
				target: host,
				description: null,
				detail: capLines(linesOf(input.url ?? input.query ?? "", "context")),
			};
		}
		case "clone": {
			// Only `capture_site` has `url`. A `compare_clone` row names no page.
			// A `url` that is not a URL stays as raw text, so the row keeps the capture label.
			const host =
				input.url === undefined ? null : (hostOf(input.url) ?? input.url);
			return {
				target: host,
				description: null,
				detail:
					input.url === undefined
						? []
						: capLines(linesOf(input.url, "context")),
			};
		}
		case "image": {
			const parsed = generateImageHostToolInputSchema.safeParse(rawInput);
			return {
				target: null,
				description: null,
				detail: parsed.success
					? capLines(linesOf(parsed.data.prompt, "context"))
					: [],
			};
		}
		case "database":
		case "databaseCheck": {
			// The migration tools send `sql`; the SQL tools send `query`.
			const migration = applyMigrationToolInputSchema.safeParse(rawInput);
			const query = runSqlToolInputSchema.safeParse(rawInput);
			const sql = migration.success
				? migration.data.sql
				: query.success
					? query.data.query
					: "";
			return {
				target: null,
				description: null,
				detail: capLines(linesOf(sql, "context")),
			};
		}
		case "network": {
			const parsed = requestNetworkHostToolInputSchema.safeParse(rawInput);
			return {
				target: parsed.success ? parsed.data.host : null,
				description: null,
				detail: parsed.success
					? capLines(linesOf(parsed.data.reason, "context"))
					: [],
			};
		}
		case "guide":
			return { target: input.skill ?? null, description: null, detail: [] };
		case "task":
			return {
				target: null,
				description: input.description ?? null,
				detail: capLines(linesOf(input.prompt ?? "", "context")),
			};
		case "deploy": {
			const parsed = deployFunctionToolInputSchema.safeParse(rawInput);
			return {
				target: parsed.success ? parsed.data.slug : null,
				description: null,
				detail: [],
			};
		}
		case "secret": {
			// The input holds the name and the source, never the value.
			const parsed = setSecretToolInputSchema.safeParse(rawInput);
			return {
				target: parsed.success ? parsed.data.name : null,
				description: null,
				detail: [],
			};
		}
		case "other":
			// The raw name stays behind the chevron; the label never shows it.
			return {
				target: null,
				description: null,
				detail: [{ kind: "context", text: toolName }],
			};
	}
}

/**
 * The step row of one tool part, or null when the part gets no row: a
 * hidden tool, a call that targets internal harness files, a call that the
 * sandbox guard stopped, or a call that waits for an approval.
 */
export function stepOf(part: ToolPart, isLive: boolean): Step | null {
	const toolName = getToolName(part);
	if (HIDDEN_TOOL_NAMES.has(toolName)) return null;
	if (
		part.state === "output-error" &&
		GUARD_ERROR_MARKERS.some((marker) => marker.test(part.errorText))
	) {
		return null;
	}
	const parsed = builtinToolInputSchema.safeParse(part.input);
	const input: BuiltinToolInput = parsed.success ? parsed.data : {};
	// Internal harness and skill files belong to Wandit, not the user's app.
	if (targetsInternalHarnessPath(input)) return null;
	const rawState = stepStateOf(part, isLive);
	if (rawState === null) return null;
	// A deep search is the same tool with another input, but it takes longer, so its row says so.
	const kind =
		toolName === "web_search" && input.depth === "deep"
			? "deepSearch"
			: (STEP_KIND_BY_TOOL_NAME.get(toolName) ?? "other");
	// Probing optional files during exploration is routine, not a failed step.
	const isNotFound = isRoutineNotFound(kind, part);
	const state: BuilderStepState = isNotFound ? "done" : rawState;
	const content = stepContentOf(toolName, kind, input, part.input);
	// A run row shows the end of the output, also of a failed call. Other
	// rows show the start of the error text. Routine exploration misses omit it.
	const resultLines: BuilderDiffLine[] = isNotFound
		? []
		: kind === "run"
			? runOutputLinesOf(part)
			: part.state === "output-error"
				? linesOf(stripSandboxRoot(part.errorText), "remove").slice(
						0,
						DETAIL_MAX_LINES,
					)
				: [];
	const editedPath = input.file_path ?? input.notebook_path;
	return {
		kind,
		state,
		...content,
		detail: [...content.detail, ...resultLines],
		area:
			kind === "edit" && editedPath !== undefined
				? editAreaOf(editedPath)
				: null,
		imageUrl:
			part.state === "output-available"
				? imageUrlOf(toolName, part.output)
				: null,
		...(kind === "secret" && isSecretMissing(part)
			? { isSecretMissing: true }
			: {}),
	};
}

/** True when a `set_secret` call answered `missing`: the project has no stored value. */
function isSecretMissing(part: ToolPart): boolean {
	if (part.state !== "output-available") return false;
	const output = setSecretToolOutputSchema.safeParse(part.output);
	return output.success && output.data.status === "missing";
}

/**
 * Merges a read or a search into the explore row before it. The merged row
 * names no file, keeps the detail lines of both, and runs while one of its
 * calls runs.
 */
function mergeExplore(previous: Step, next: Step): Step {
	const states = [previous.state, next.state];
	const state: BuilderStepState = states.includes("running")
		? "running"
		: states.includes("error")
			? "error"
			: states.every((value) => value === "skipped")
				? "skipped"
				: "done";
	return {
		...previous,
		state,
		target: null,
		detail: capLines([...previous.detail, ...next.detail]),
	};
}

/**
 * The payload of the last `data-turn-error` part of one message, or null.
 * The turn mode comes from the payload, else from the live `data-turn-created` frame.
 */
export function errorOf(
	parts: readonly TurnMessagePart[],
): BuilderDataParts["error"] | null {
	const error = parts.findLast(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-error" }> =>
			part.type === "data-turn-error",
	);
	if (error === undefined) return null;
	const created = parts.find(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-created" }> =>
			part.type === "data-turn-created",
	);
	// An error the relay makes has no mode. The live created frame still tells it.
	return {
		...error.data,
		message: stripSandboxRoot(error.data.message),
		mode: error.data.mode ?? created?.data.mode,
	};
}

/**
 * The receipt line of one message: the last `data-turn-usage` part, or the
 * settled `data-turn-done` receipt when it exists. Null when the message holds neither.
 */
export function receiptOf(
	parts: readonly TurnMessagePart[],
): BuilderDataParts["receipt"] | null {
	const done = parts.findLast(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-done" }> =>
			part.type === "data-turn-done",
	);
	const usage = parts.findLast(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-usage" }> =>
			part.type === "data-turn-usage",
	);
	const settled = done?.data.receipt;
	const source = settled ?? usage?.data;
	if (source === undefined) return null;
	// The stream counts centi-credits (1 credit = 100); the card shows whole credits.
	return {
		credits: Math.ceil(source.credits / 100),
		inputTokens: source.inputTokens,
		outputTokens: source.outputTokens,
		cacheReadTokens: source.cacheReadTokens,
		cacheWriteTokens: source.cacheWriteTokens,
	};
}

/**
 * The phase of the running turn: the last `data-turn-status` part of the
 * last message while a turn runs. Before the first status, a created turn
 * that is not queued reads as `session_starting` ("Getting ready"): a warm
 * turn sends its first status only after about 5 s. Null when no turn
 * runs or nothing arrived yet. The pane shows it in its one working row.
 */
export function livePhaseOf(
	messages: readonly TurnMessage[],
	isRunning: boolean,
): TurnStreamPhase | null {
	if (!isRunning) return null;
	const parts = messages.at(-1)?.parts ?? [];
	const status = parts.findLast(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-status" }> =>
			part.type === "data-turn-status",
	);
	if (status !== undefined) return status.data.phase;
	const created = parts.find(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-created" }> =>
			part.type === "data-turn-created",
	);
	// A queued turn waits behind another turn; "Getting ready" would be wrong.
	return created !== undefined && created.data.queued !== true
		? "session_starting"
		: null;
}

/**
 * The mode of the newest turn the thread knows. A live reply tells it in
 * its `data-turn-created` frame, a stored reply in its `data-turn-summary`
 * part. A reply with neither (a failed or a stopped stored turn) gives no
 * answer, so the reply before it decides. `build` when no reply tells.
 * The Plan toggle and the preview boot screen start from it.
 */
export function latestTurnModeOf(
	messages: readonly TurnMessage[],
): BuilderTurnMode {
	for (const message of messages.toReversed()) {
		if (message.role !== "assistant") continue;
		for (const part of message.parts) {
			// A created frame without a mode comes from an API before Plan Mode.
			if (part.type === "data-turn-created") return part.data.mode ?? "build";
			// Live parts skip the zod parse, so the schema default is missing.
			// A summary from a worker before Plan Mode has no mode.
			if (part.type === "data-turn-summary") return part.data.mode ?? "build";
		}
	}
	return "build";
}

/** How full the model context is after one turn. contextUsageOf makes it; the context ring of the composer shows it. */
export type ContextUsage = {
	/** Tokens of the conversation sent on the next model call. */
	tokens: number;
	/** Token count where the harness compacts the conversation automatically. */
	compactAtTokens: number;
	/** Whole percent of `compactAtTokens` that `tokens` fills, at most 100. */
	percent: number;
};

/**
 * How full the conversation is, against the automatic compaction point.
 * Reads the newest `data-turn-context` part. Null when no turn wrote one,
 * or when a newer reply compacted and wrote no count.
 */
export function contextUsageOf(
	messages: readonly TurnMessage[],
): ContextUsage | null {
	for (const message of messages.toReversed()) {
		const context = message.parts.findLast(
			(part): part is Extract<TurnMessagePart, { type: "data-turn-context" }> =>
				part.type === "data-turn-context",
		);
		if (context === undefined) {
			// A failed, stopped, or paused turn writes no count. When it compacted,
			// the older count is out of date, so the ring hides.
			// LIMIT: after a paused turn (plan, question, approval), the ring shows the
			// lower count of an older turn. Upgrade: read the count on the pause settle.
			const compacted = message.parts.some(
				(part) =>
					isToolUIPart(part) &&
					getToolName(part) === HARNESS_COMPACTION_TOOL_NAME,
			);
			if (compacted) return null;
			continue;
		}
		const { tokens, compactAtTokens } = context.data;
		return {
			tokens,
			compactAtTokens,
			// The harness can count past the point before it compacts, so the percent stops at 100.
			percent: Math.min(100, Math.round((tokens / compactAtTokens) * 100)),
		};
	}
	return null;
}

/** Color tone of the context ring. `full` means the next turn compacts the conversation. */
export type ContextTone = "neutral" | "warning" | "full";

/** Picks the ring tone: `full` at 100 percent, `warning` inside the notice margin, else `neutral`. */
export function contextToneOf(usage: ContextUsage): ContextTone {
	if (usage.percent >= 100) return "full";
	// Product rule: the warning starts CONTEXT_NOTICE_MARGIN_TOKENS before the point.
	return usage.tokens < usage.compactAtTokens - CONTEXT_NOTICE_MARGIN_TOKENS
		? "neutral"
		: "warning";
}

/** A part of the turn activity: the details panel shows it, the production chat does not. */
type ActivityPart = Extract<
	BuilderMessagePart,
	{ type: "data-thought" | "data-step" | "data-note" }
>;

/** True for a thought, a step, or a note. The chat and the details panel split the parts with it. */
export function isActivityPart(part: BuilderMessagePart): part is ActivityPart {
	return (
		part.type === "data-thought" ||
		part.type === "data-step" ||
		part.type === "data-note"
	);
}

/**
 * What the status line of a running turn says. liveStatusOf makes it;
 * working-row.tsx translates it.
 */
export type LiveStatus =
	/** No activity yet. `setup`: the first turn creates the sandbox. `wake`: a later turn wakes it. */
	| { kind: "setup" | "wake" }
	/** The agent thinks, or a warm turn shows no activity yet. */
	| { kind: "thinking" }
	/** The agent writes a note or its answer. */
	| { kind: "writing" }
	/** The task saves the work of the turn (the `committing` phase). */
	| { kind: "saving" }
	/**
	 * The latest step. `area` names the part of the app an edit changes.
	 * The model sentence of a command never shows here: it is often
	 * technical and in English. The details panel shows it.
	 */
	| {
			kind: "step";
			stepKind: BuilderStepKind;
			area: BuilderEditArea | null;
	  };

/**
 * The status line of the running turn: the latest activity of the live
 * reply in plain words. Before the reply has activity, a cold start reads
 * as a preparation step and a warm turn reads as "Thinking".
 */
export function liveStatusOf(
	/** The reply of the running turn, or null before its first visible part. */
	liveMessage: BuilderMessage | null,
	input: {
		/** Phase of the running turn, from livePhaseOf. */
		phase: TurnStreamPhase | null;
		/** True on the first turn of the project, null while the history loads. From useBuilderThread. */
		isFirstTurn: boolean | null;
	},
): LiveStatus {
	const { phase, isFirstTurn } = input;
	// The commit runs after the agent stops, so no step or thought is current.
	if (phase === "committing") return { kind: "saving" };
	const latest = liveMessage?.parts.filter(isActivityPart).at(-1);
	if (latest === undefined) {
		// The first turn creates the sandbox from the template; a later turn only wakes it.
		if (phase === "sandbox_waking") {
			return { kind: isFirstTurn === true ? "setup" : "wake" };
		}
		// On the first turn, every early phase is part of the sandbox creation.
		if (
			isFirstTurn === true &&
			(phase === null || phase === "session_starting")
		) {
			return { kind: "setup" };
		}
		return { kind: "thinking" };
	}
	switch (latest.type) {
		case "data-thought":
			return { kind: "thinking" };
		case "data-note":
			return { kind: "writing" };
		case "data-step":
			return {
				kind: "step",
				stepKind: latest.data.kind,
				area: latest.data.area,
			};
	}
}

/**
 * The work time of a turn as the summary line says it: whole seconds under
 * one minute, else whole minutes rounded to the nearest one.
 */
export function workedDurationOf(workedSeconds: number): {
	unit: "seconds" | "minutes";
	count: number;
} {
	return workedSeconds < 60
		? { unit: "seconds", count: workedSeconds }
		: { unit: "minutes", count: Math.round(workedSeconds / 60) };
}

/** The text parts of a message joined with a blank line, trimmed. */
function messageTextOf(message: TurnMessage): string {
	return message.parts
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n\n")
		.trim();
}

/**
 * True when an assistant message sits after `messages[index]`. A send the
 * API rejects keeps its user message but gets no reply, so only a later
 * reply proves that the card got its answer.
 */
function hasAssistantMessageAfter(
	messages: readonly TurnMessage[],
	index: number,
): boolean {
	return messages
		.slice(index + 1)
		.some((message) => message.role === "assistant");
}

/**
 * The parts of one assistant message in stream order: text and notes, a
 * thought row per reasoning block, a step row per visible tool call (a run
 * of reads and searches merges into one row), a compaction line, the summary,
 * the question, approval, plan, and security report cards, the starter
 * template note, then the web sources, the follow-up ideas, the error, the
 * stopped line, and the receipt.
 * `isLive` is true only for the last message of a running turn.
 */
function assistantPartsOf(
	messages: readonly TurnMessage[],
	index: number,
	isRunning: boolean,
): BuilderMessage["parts"] {
	const message = messages[index];
	const isLive = isRunning && index === messages.length - 1;
	const secondsByReasoningId = new Map<string, number>();
	for (const part of message.parts) {
		if (part.type === "data-thought") {
			secondsByReasoningId.set(part.data.reasoningId, part.data.seconds);
		}
	}
	const hasReplyAfter = hasAssistantMessageAfter(messages, index);
	// Only the text after the last visible step is the final answer. While
	// the turn runs, a step can still follow any text, so all text is a note.
	const lastStepIndex = message.parts.findLastIndex(
		(part) => isToolUIPart(part) && stepOf(part, isLive) !== null,
	);

	const parts: BuilderMessage["parts"] = [];
	for (const [partIndex, part] of message.parts.entries()) {
		if (part.type === "text") {
			if (!isLive && partIndex > lastStepIndex) {
				parts.push(part);
			} else if (part.text.trim() !== "") {
				parts.push({ type: "data-note", data: { text: part.text } });
			}
			continue;
		}
		if (part.type === "data-turn-summary") {
			// A live summary from a worker before Plan Mode has no mode: a build.
			parts.push({
				type: "data-summary",
				id: part.id,
				data: {
					...part.data,
					files: part.data.files.map((file) => ({
						...file,
						path: stripSandboxRoot(file.path),
					})),
					mode: part.data.mode ?? "build",
				},
			});
			continue;
		}
		if (part.type === "reasoning") {
			const seconds =
				part.id === undefined
					? null
					: (secondsByReasoningId.get(part.id) ?? null);
			const isStreaming = isLive && part.state === "streaming";
			// An old row with an empty block has nothing to show.
			if (part.text.trim() === "" && seconds === null && !isStreaming) {
				continue;
			}
			parts.push({
				type: "data-thought",
				data: { text: part.text, seconds, isStreaming },
			});
			continue;
		}
		if (isToolUIPart(part)) {
			if (getToolName(part) === HARNESS_COMPACTION_TOOL_NAME) {
				// The stored reply comes back from the database, so the output is
				// parsed. The vendor writes the call and its result together: a
				// pending part is only a flash and shows nothing.
				const output =
					part.state === "output-available"
						? harnessCompactionOutputSchema.safeParse(part.output)
						: null;
				if (output?.success) {
					parts.push({
						type: "data-compaction",
						id: part.toolCallId,
						data: output.data,
					});
				}
				continue;
			}
			const step = stepOf(part, isLive);
			if (step === null) continue;
			const previous = parts.at(-1);
			// A row holds one image, so a read that shows an image keeps its own row.
			if (
				step.kind === "explore" &&
				step.imageUrl === null &&
				previous?.type === "data-step" &&
				previous.data.kind === "explore" &&
				previous.data.imageUrl === null
			) {
				parts[parts.length - 1] = {
					type: "data-step",
					data: mergeExplore(previous.data, step),
				};
				continue;
			}
			parts.push({ type: "data-step", data: step });
			continue;
		}
		if (part.type === "data-question") {
			parts.push({
				type: "data-question",
				id: part.id,
				data: {
					toolCallId: part.data.toolCallId,
					questionId: part.data.questionId,
					question: part.data.question,
					kind: part.data.kind,
					helper: part.data.helper ?? null,
					maxFiles: part.data.maxFiles ?? null,
					options: part.data.options,
					// A running turn answers it or settles it; the tray waits for the end.
					isOpen: !isRunning && !hasReplyAfter,
					isAnswered: hasReplyAfter,
				},
			});
			continue;
		}
		if (part.type === "data-approval") {
			parts.push({
				type: "data-approval",
				id: part.id,
				data: {
					approvalId: part.data.approvalId,
					toolName: part.data.toolName,
					input: part.data.input,
					decision: part.data.decision,
					// The card closes only when a later reply exists; a rejected send
					// leaves no reply, so the user can decide again.
					isOpen: part.data.decision === null && !hasReplyAfter,
				},
			});
			continue;
		}
		if (part.type === "data-plan") {
			parts.push({
				type: "data-plan",
				id: part.id,
				// Like a question: the card waits for the end of the turn, and a
				// later reply (the build or the changed plan) closes it.
				data: { ...part.data, isOpen: !isRunning && !hasReplyAfter },
			});
			continue;
		}
		if (part.type === "data-secret-request") {
			parts.push({
				type: "data-secret-request",
				id: part.id,
				// Opens the encrypted secret tray until the user submits or skips.
				data: {
					...part.data,
					isOpen: !isRunning && !hasReplyAfter,
					isAnswered: hasReplyAfter,
				},
			});
			continue;
		}
		if (part.type === "data-security-report") {
			parts.push({
				type: "data-security-report",
				id: part.id,
				data: part.data,
			});
		}
		// The note of the starter template apply step. The card reads the stored payload as it is.
		if (part.type === "data-starter-template") {
			parts.push(part);
		}
	}
	const sources = sourcesOf(message.parts);
	if (sources.length > 0) {
		parts.push({
			type: "data-sources",
			id: `${message.id}-sources`,
			data: { sources },
		});
	}
	const followUps = followUpsOf(message.parts);
	if (followUps !== null) {
		parts.push({
			type: "data-follow-ups",
			id: `${message.id}-follow-ups`,
			data: { followUps },
		});
	}
	const error = errorOf(message.parts);
	if (error !== null) {
		parts.push({ type: "data-error", id: `${message.id}-error`, data: error });
	}
	// The stream sends this status when the turn ends on a cancel. After a
	// Stop, use-builder-chat.ts adds it from the cancel answer.
	const done = message.parts.findLast(
		(part): part is Extract<TurnMessagePart, { type: "data-turn-done" }> =>
			part.type === "data-turn-done",
	);
	if (done?.data.status === "canceled") {
		parts.push({
			type: "data-stopped",
			id: `${message.id}-stopped`,
			data: { status: "canceled" },
		});
	}
	const receipt = receiptOf(message.parts);
	if (receipt !== null) {
		parts.push({
			type: "data-receipt",
			id: `${message.id}-receipt`,
			data: receipt,
		});
	}
	return parts;
}

/**
 * Maps the turn messages to the card messages. A user message keeps its
 * text, file, `data-targets`, and `data-action` parts. It drops when it has
 * no text, no file, and no @-tag (an approval answer sends an empty message;
 * the approval card shows the decision). An
 * assistant message keeps its parts in stream order (see assistantPartsOf).
 * `isRunning` is true while a turn streams: only the last message is live.
 */
export function toBuilderMessages(
	messages: readonly TurnMessage[],
	{ isRunning }: { isRunning: boolean },
): BuilderMessage[] {
	return messages.flatMap<BuilderMessage>((message, index) => {
		if (message.role === "user") {
			const parts = message.parts.filter(
				(
					part,
				): part is Extract<
					TurnMessagePart,
					{ type: "text" | "file" | "data-targets" | "data-action" }
				> =>
					part.type === "text" ||
					part.type === "file" ||
					part.type === "data-targets" ||
					part.type === "data-action",
			);
			// A clone tag alone is a full request: its bubble shows the tag.
			if (
				messageTextOf(message).length === 0 &&
				!parts.some(
					(part) => part.type === "file" || part.type === "data-action",
				)
			) {
				return [];
			}
			return [{ id: message.id, role: "user", parts }];
		}
		if (message.role !== "assistant") return [];
		const parts = assistantPartsOf(messages, index, isRunning);
		// A reply that holds only the created frame drops: a Stop whose
		// cancel answer did not come. The stored history drops such rows too.
		if (parts.length === 0) return [];
		const createdTurnId = message.parts.find(
			(part): part is Extract<TurnMessagePart, { type: "data-turn-created" }> =>
				part.type === "data-turn-created",
		)?.data.turnId;
		const turnId = createdTurnId ?? message.metadata?.turnId;
		const createdAt = message.metadata?.createdAt;
		const metadata =
			createdAt !== undefined || turnId !== undefined
				? {
						...(createdAt !== undefined ? { createdAt } : {}),
						...(turnId !== undefined ? { turnId } : {}),
					}
				: undefined;
		return [
			{
				id: message.id,
				role: "assistant",
				parts,
				...(metadata !== undefined ? { metadata } : {}),
			},
		];
	});
}
