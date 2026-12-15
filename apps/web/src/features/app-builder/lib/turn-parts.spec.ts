import type { BuilderTurnMode, TurnStreamPhase } from "@wandit/contracts";
import type { DynamicToolUIPart, JSONValue } from "ai";
import { describe, expect, it, vi } from "vitest";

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
import {
	type ContextTone,
	type ContextUsage,
	contextToneOf,
	contextUsageOf,
	type LiveStatus,
	latestTurnModeOf,
	livePhaseOf,
	liveStatusOf,
	receiptOf,
	stepOf,
	toBuilderMessages,
	workedDurationOf,
} from "./turn-parts";

const IDLE = { isRunning: false };
const RUNNING = { isRunning: true };

/** A finished call of one tool, as the harness streams it. */
function doneCall(
	toolName: string,
	input: Record<string, string>,
	output: JSONValue = {},
): DynamicToolUIPart {
	return {
		type: "dynamic-tool",
		toolName,
		toolCallId: `call-${toolName}`,
		state: "output-available",
		input,
		output,
	};
}

/** The data-step parts of the first message, in order. */
function stepsOf(messages: TurnMessage[], options = IDLE) {
	return toBuilderMessages(messages, options)[0].parts.flatMap((part) =>
		part.type === "data-step" ? [part.data] : [],
	);
}

/** The output of a Read of a PNG file, as Claude Code returns it. */
const PNG_READ_OUTPUT = {
	type: "image",
	file: { base64: "iVBORw0KGgo=", type: "image/png" },
};

describe("stepOf", () => {
	it.each<{
		toolName: string;
		input: Record<string, string>;
		target: string;
		detail: BuilderDiffLine[];
	}>([
		{
			toolName: "edit",
			input: {
				file_path: "src/styles.css",
				old_string: "a {}",
				new_string: "a { color: red; }",
			},
			target: "styles.css",
			detail: [
				{ kind: "remove", text: "a {}" },
				{ kind: "add", text: "a { color: red; }" },
			],
		},
		{
			toolName: "write",
			input: { file_path: "src/app.tsx", content: "one\ntwo" },
			target: "app.tsx",
			detail: [
				{ kind: "add", text: "one" },
				{ kind: "add", text: "two" },
			],
		},
	])("shows a $toolName call as an edit row with the file name and the diff lines", ({
		toolName,
		input,
		target,
		detail,
	}) => {
		expect(stepOf(doneCall(toolName, input), false)).toMatchObject({
			kind: "edit",
			state: "done",
			target,
			description: null,
			detail,
		});
	});

	it("cuts a long detail to 40 lines and one ellipsis line", () => {
		const content = Array.from({ length: 50 }, (_, index) => `line ${index}`);
		const step = stepOf(
			doneCall("write", { file_path: "a.ts", content: content.join("\n") }),
			false,
		);
		expect(step?.detail).toHaveLength(41);
		expect(step?.detail.at(-1)).toEqual({ kind: "context", text: "…" });
	});

	// The first rule that matches wins, so the order of the rules matters.
	it.each<{ toolName: string; path: string; area: BuilderEditArea | null }>([
		{ toolName: "edit", path: "src/styles/global.css", area: "styles" },
		{
			toolName: "edit",
			path: "/vercel/sandbox/src/routes/index.tsx",
			area: "pages",
		},
		{ toolName: "write", path: "src/app/(tabs)/index.tsx", area: "pages" },
		// A chat app often has a "messages" route; it is a page, not the texts.
		{ toolName: "edit", path: "src/routes/messages/index.tsx", area: "pages" },
		{ toolName: "edit", path: "src/components/hero.tsx", area: "components" },
		{ toolName: "edit", path: "src/shared/ui/button.tsx", area: "components" },
		{ toolName: "edit", path: "src/i18n/fr.ts", area: "texts" },
		{
			toolName: "write",
			path: "supabase/migrations/001_init.sql",
			area: "database",
		},
		// An edge function is server code, not the database.
		{
			toolName: "write",
			path: "supabase/functions/send-mail/index.ts",
			area: "code",
		},
		{ toolName: "edit", path: "package.json", area: "settings" },
		{ toolName: "edit", path: "vite.config.ts", area: "settings" },
		{ toolName: "write", path: "public/hero.png", area: "images" },
		{ toolName: "edit", path: "src/lib/use-load.ts", area: "code" },
		{ toolName: "read", path: "src/styles/global.css", area: null },
	])("gives the $toolName of $path the area $area", ({
		toolName,
		path,
		area,
	}) => {
		expect(stepOf(doneCall(toolName, { file_path: path }), false)?.area).toBe(
			area,
		);
	});

	// The details panel puts the URL in an <img> src, so only safe images pass.
	it.each<{
		name: string;
		toolName: string;
		output: JSONValue;
		imageUrl: string | null;
	}>([
		{
			name: "a read of a PNG file as a data URL",
			toolName: "read",
			output: PNG_READ_OUTPUT,
			imageUrl: "data:image/png;base64,iVBORw0KGgo=",
		},
		{
			name: "no image for a read of an SVG file",
			toolName: "read",
			output: {
				type: "image",
				file: { base64: "PHN2Zz4=", type: "image/svg+xml" },
			},
			imageUrl: null,
		},
		{
			name: "no image for base64 with a quote in it",
			toolName: "read",
			output: {
				type: "image",
				file: { base64: 'iVBOR"onerror="x', type: "image/png" },
			},
			imageUrl: null,
		},
		{
			name: "the https URL of a generated image",
			toolName: "generate_image",
			output: {
				status: "generated",
				url: "https://images.example.com/hero.png",
				width: 1024,
				height: 1024,
				path: "public/hero.png",
			},
			imageUrl: "https://images.example.com/hero.png",
		},
		{
			name: "no image for a generated image on http",
			toolName: "generate_image",
			output: {
				status: "generated",
				url: "http://images.example.com/hero.png",
				width: 1024,
				height: 1024,
				path: "public/hero.png",
			},
			imageUrl: null,
		},
		{
			name: "no image for a javascript URL",
			toolName: "generate_image",
			output: {
				status: "generated",
				url: "javascript:alert(1)",
				width: 1024,
				height: 1024,
				path: "public/hero.png",
			},
			imageUrl: null,
		},
		{
			name: "no image for a failed generation",
			toolName: "generate_image",
			output: { status: "failed", message: "no credits" },
			imageUrl: null,
		},
	])("gives $name", ({ toolName, output, imageUrl }) => {
		expect(stepOf(doneCall(toolName, {}, output), false)?.imageUrl).toBe(
			imageUrl,
		);
	});

	// Safari 16 has no URL.canParse. One call to it crashes the whole builder page.
	it("reads an image URL and a web host without URL.canParse", () => {
		const canParse = vi.spyOn(URL, "canParse").mockImplementation(() => {
			throw new TypeError("URL.canParse is not a function");
		});
		try {
			const image = doneCall(
				"generate_image",
				{},
				{
					status: "generated",
					url: "https://images.example.com/hero.png",
					width: 1024,
					height: 1024,
					path: "public/hero.png",
				},
			);
			const fetch = doneCall("WebFetch", {
				url: "https://docs.example.com/guide",
			});
			expect(stepOf(image, false)?.imageUrl).toBe(
				"https://images.example.com/hero.png",
			);
			expect(stepOf(fetch, false)?.target).toBe("docs.example.com");
		} finally {
			canParse.mockRestore();
		}
	});

	// A host tool reports a failure or a pause as a normal output with a status.
	it.each<{
		toolName: string;
		input: Record<string, string>;
		output: Record<string, string>;
		kind: BuilderStepKind;
		state: BuilderStepState;
		/** The one detail line: the SQL or the image prompt of the input. */
		detailText: string;
	}>([
		{
			toolName: "apply_migration",
			input: { name: "notes", sql: "create table notes ();" },
			output: { status: "applied", file: "supabase/migrations/1_notes.sql" },
			kind: "database",
			state: "done",
			detailText: "create table notes ();",
		},
		{
			toolName: "generate_image",
			input: { prompt: "a cat", aspect: "1:1", path: "public/cat.png" },
			output: { status: "failed", message: "no credits" },
			kind: "image",
			state: "error",
			detailText: "a cat",
		},
		{
			toolName: "run_sql",
			input: { query: "delete from notes" },
			output: { status: "needs_approval", tool: "run_sql_write" },
			kind: "databaseCheck",
			state: "skipped",
			detailText: "delete from notes",
		},
	])("shows the $toolName status $output.status as a $state row with its input in the detail", ({
		toolName,
		input,
		output,
		kind,
		state,
		detailText,
	}) => {
		expect(stepOf(doneCall(toolName, input, output), false)).toMatchObject({
			kind,
			state,
			detail: [{ kind: "context", text: detailText }],
		});
	});

	// The tool map is a Map, so a prototype key like constructor finds no kind either.
	it.each([
		"CronCreate",
		"constructor",
	])("keeps the raw name of the unknown tool %s out of the label", (toolName) => {
		expect(stepOf(doneCall(toolName, {}), false)).toEqual({
			kind: "other",
			state: "done",
			target: null,
			description: null,
			detail: [{ kind: "context", text: toolName }],
			area: null,
			imageUrl: null,
		});
	});

	it("hides a call that waits for an approval; the approval card covers it", () => {
		expect(
			stepOf(
				{
					type: "dynamic-tool",
					toolName: "run_sql_write",
					toolCallId: "call-1",
					state: "approval-requested",
					input: { query: "delete from notes" },
					approval: { id: "ap-1" },
				},
				false,
			),
		).toBeNull();
	});

	it("runs while the turn is live and is skipped once the turn stopped", () => {
		const part: DynamicToolUIPart = {
			type: "dynamic-tool",
			toolName: "edit",
			toolCallId: "call-1",
			state: "input-available",
			input: { file_path: "src/a.ts" },
		};
		expect(stepOf(part, true)?.state).toBe("running");
		expect(stepOf(part, false)?.state).toBe("skipped");
	});

	it.each([
		"PreToolUse:Bash hook error: [node .claude/hooks/pre-tool-use.mjs]: denied by wandit rules: git config is not allowed",
		"PreToolUse:Edit hook error: wandit pre-tool-use: internal error: boom",
		"Permission to use Bash with command rm -rf / has been denied.",
		"Permission to use Read with file_path /etc/passwd has been denied",
	])("gives no row to a call that the sandbox guard stopped: %s", (errorText) => {
		const step = stepOf(
			{
				type: "dynamic-tool",
				toolName: "bash",
				toolCallId: "call-1",
				state: "output-error",
				input: { command: "git config user.name x" },
				errorText,
			},
			false,
		);
		expect(step).toBeNull();
	});

	it("hides Skill tool calls from the activity feed", () => {
		expect(
			stepOf(doneCall("Skill", { skill: "wandit-design" }), false),
		).toBeNull();
	});

	it.each<{
		name: string;
		toolName: string;
		input: Record<string, string>;
	}>([
		{
			name: "a read of .claude/settings.json",
			toolName: "read",
			input: { file_path: "/vercel/workspace/.claude/settings.json" },
		},
		{
			name: "a read of a /tmp/wandit skill file",
			toolName: "read",
			input: { file_path: "/tmp/wandit/security-audit-skill/SKILL.md" },
		},
		{
			name: "a bash command touching .claude/hooks",
			toolName: "bash",
			input: { command: "cat .claude/hooks/pre-tool-use.mjs" },
		},
		{
			name: "a glob targeting .claude/skills",
			toolName: "glob",
			input: { pattern: ".claude/skills/**/*.md" },
		},
		{
			name: "a grep targeting /tmp/wandit/",
			toolName: "grep",
			input: { pattern: "audit", path: "/tmp/wandit/security-audit-skill" },
		},
		{
			name: "a read of CLAUDE.md",
			toolName: "read",
			input: { file_path: "/vercel/workspace/CLAUDE.md" },
		},
	])("hides internal harness calls: $name", ({ toolName, input }) => {
		expect(stepOf(doneCall(toolName, input), false)).toBeNull();
	});

	it.each<{
		name: string;
		toolName: string;
		input: Record<string, string>;
		errorText: string;
	}>([
		{
			name: "a read of a missing file",
			toolName: "read",
			input: { file_path: "/vercel/workspace/src/optional.ts" },
			errorText: "File does not exist.",
		},
		{
			name: "a bash probe of a missing directory",
			toolName: "bash",
			input: { command: "ls /vercel/workspace/supabase/migrations" },
			errorText: JSON.stringify({
				stdout: "",
				stderr:
					"ls: cannot access '/vercel/workspace/supabase/migrations': No such file or directory",
			}),
		},
	])("softens routine missing-file probes: $name", ({
		toolName,
		input,
		errorText,
	}) => {
		const step = stepOf(
			{
				type: "dynamic-tool",
				toolName,
				toolCallId: "call-1",
				state: "output-error",
				input,
				errorText,
			},
			false,
		);
		expect(step?.state).toBe("done");
		expect(step?.detail.some((line) => line.kind === "remove")).toBe(false);
	});

	it("strips /vercel/workspace from displayed paths and error messages", () => {
		const readStep = stepOf(
			doneCall("read", { file_path: "/vercel/workspace/src/app.tsx" }),
			false,
		);
		expect(readStep?.target).toBe("app.tsx");
		expect(readStep?.detail).toEqual([
			{ kind: "context", text: "src/app.tsx" },
		]);

		const grepStep = stepOf(
			doneCall("grep", { pattern: "useChat", path: "/vercel/workspace" }),
			false,
		);
		expect(grepStep?.detail).toEqual([{ kind: "context", text: "useChat" }]);

		const failedEdit = stepOf(
			{
				type: "dynamic-tool",
				toolName: "edit",
				toolCallId: "call-2",
				state: "output-error",
				input: {
					file_path: "/vercel/workspace/src/app.tsx",
					old_string: "a",
					new_string: "b",
				},
				errorText:
					"Could not apply edit in /vercel/workspace/src/app.tsx (cwd /vercel/workspace).",
			},
			false,
		);
		expect(failedEdit?.detail.at(-1)).toEqual({
			kind: "remove",
			text: "Could not apply edit in src/app.tsx (cwd ).",
		});

		const failedBash = stepOf(
			{
				type: "dynamic-tool",
				toolName: "bash",
				toolCallId: "call-3",
				state: "output-error",
				input: {
					command: "pnpm --dir /vercel/workspace build",
					description: "Build /vercel/workspace/src/app.tsx",
				},
				errorText: JSON.stringify({
					stdout: "",
					stderr: "Error in /vercel/workspace/src/app.tsx:10",
				}),
			},
			false,
		);
		expect(failedBash?.description).toBe("Build src/app.tsx");
		expect(failedBash?.detail).toEqual([
			{ kind: "context", text: "pnpm --dir  build" },
			{ kind: "remove", text: "Error in src/app.tsx:10" },
		]);

		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-turn-summary",
						id: "summary-1",
						data: {
							files: [
								{
									path: "/vercel/workspace/src/app.tsx",
									insertions: 1,
									deletions: 0,
								},
							],
							workedSeconds: 4,
							mode: "build",
						},
					},
					{
						type: "data-turn-error",
						id: "err-1",
						data: {
							code: "TURN_FAILED",
							message: "Failed in /vercel/workspace/src/app.tsx",
							retryable: false,
						},
					},
				],
			},
		] satisfies TurnMessage[];
		const built = toBuilderMessages(messages, IDLE)[0].parts;
		expect(built).toMatchObject([
			{
				type: "data-summary",
				data: { files: [{ path: "src/app.tsx" }] },
			},
			{
				type: "data-error",
				data: { message: "Failed in src/app.tsx" },
			},
		]);
	});

	it("adds the error text of a failed call to the detail", () => {
		const step = stepOf(
			{
				type: "dynamic-tool",
				toolName: "bash",
				toolCallId: "call-1",
				state: "output-error",
				input: { command: "pnpm lint" },
				errorText: "exit code 1",
			},
			false,
		);
		expect(step?.state).toBe("error");
		expect(step?.detail.at(-1)).toEqual({
			kind: "remove",
			text: "exit code 1",
		});
	});

	// The harness sends a shell result as an object, and a failed call as
	// JSON text in `errorText`. The row shows at most the last 2 KB.
	it.each<{ name: string; part: DynamicToolUIPart; output: BuilderDiffLine[] }>(
		[
			{
				name: "the stdout and the stderr of a finished call",
				part: doneCall(
					"bash",
					{ command: "pnpm build" },
					{ stdout: "built", stderr: "1 warning" },
				),
				output: [
					{ kind: "context", text: "built" },
					{ kind: "context", text: "1 warning" },
				],
			},
			{
				name: "the result inside the JSON error text of a failed call",
				part: {
					type: "dynamic-tool",
					toolName: "bash",
					toolCallId: "call-1",
					state: "output-error",
					input: { command: "pnpm build" },
					errorText: JSON.stringify({ stdout: "", stderr: "Type error" }),
				},
				output: [{ kind: "remove", text: "Type error" }],
			},
			{
				name: "only the last 2 KB of a long output",
				part: doneCall(
					"bash",
					{ command: "pnpm build" },
					{ stdout: `${"a".repeat(3000)}\nlast line` },
				),
				// 2048 characters: 2038 times "a", the newline, and "last line".
				output: [
					{ kind: "context", text: "…" },
					{ kind: "context", text: "a".repeat(2038) },
					{ kind: "context", text: "last line" },
				],
			},
		],
	)("shows $name after the command of a run row", ({ part, output }) => {
		expect(stepOf(part, false)?.detail).toEqual([
			{ kind: "context", text: "pnpm build" },
			...output,
		]);
	});

	// The link to the Secrets panel shows only for this answer.
	it("names the secret and flags a missing value", () => {
		expect(
			stepOf(
				doneCall(
					"set_secret",
					{ name: "STRIPE_KEY", source: "project_secret" },
					{ status: "missing", name: "STRIPE_KEY" },
				),
				false,
			),
		).toEqual({
			kind: "secret",
			state: "error",
			target: "STRIPE_KEY",
			description: null,
			detail: [],
			area: null,
			imageUrl: null,
			isSecretMissing: true,
		});
	});
});

describe("receiptOf", () => {
	it("rounds the usage centi-credits up to whole credits", () => {
		const parts = [
			{
				type: "data-turn-usage",
				id: "turn-usage",
				data: {
					inputTokens: 1200,
					outputTokens: 300,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					credits: 150,
				},
			},
		] satisfies TurnMessagePart[];
		expect(receiptOf(parts)).toEqual({
			credits: 2,
			modelId: null,
			inputTokens: 1200,
			outputTokens: 300,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
	});

	it("lets the done receipt win over the usage part", () => {
		const parts = [
			{
				type: "data-turn-usage",
				id: "turn-usage",
				data: {
					inputTokens: 1200,
					outputTokens: 300,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					credits: 150,
				},
			},
			{
				type: "data-turn-done",
				id: "turn-done",
				data: {
					status: "succeeded",
					receipt: {
						credits: 250,
						modelId: "anthropic/claude-sonnet-5",
						inputTokens: 1400,
						outputTokens: 500,
						cacheReadTokens: 9000,
						cacheWriteTokens: 400,
						balanceCredits: 750,
					},
				},
			},
		] satisfies TurnMessagePart[];
		expect(receiptOf(parts)).toEqual({
			credits: 3,
			modelId: "anthropic/claude-sonnet-5",
			inputTokens: 1400,
			outputTokens: 500,
			cacheReadTokens: 9000,
			cacheWriteTokens: 400,
		});
	});
});

describe("livePhaseOf", () => {
	// An old status must never show after the turn ends.
	it.each([
		{ isRunning: true, expected: "sandbox_waking" },
		{ isRunning: false, expected: null },
	])("returns $expected for the last status when isRunning is $isRunning", ({
		isRunning,
		expected,
	}) => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-turn-status",
						id: "turn-status",
						data: { phase: "sandbox_waking" },
					},
				],
			},
		] satisfies TurnMessage[];
		expect(livePhaseOf(messages, isRunning)).toBe(expected);
	});

	// A warm turn sends its first status after about 5 s. A queued turn waits
	// behind another turn, so "Getting ready" would be wrong for it.
	it.each([
		{ queued: false, expected: "session_starting" },
		{ queued: true, expected: null },
	])("returns $expected before the first status when queued is $queued", ({
		queued,
		expected,
	}) => {
		const messages = [
			{
				id: "a2",
				role: "assistant",
				parts: [
					{
						type: "data-turn-created",
						id: "turn-created",
						data: {
							chatId: "chat-1",
							runId: null,
							status: queued ? "waiting" : "queued",
							streamUrl: "/api/v2/projects/p/turns/active/stream",
							turnId: "turn-1",
							...(queued ? { queued: true } : {}),
						},
					},
				],
			},
		] satisfies TurnMessage[];
		expect(livePhaseOf(messages, true)).toBe(expected);
	});
});

describe("latestTurnModeOf", () => {
	/** A stored reply: its summary part tells the mode of its turn. */
	function storedReply(id: string, mode: BuilderTurnMode): TurnMessage {
		return {
			id,
			role: "assistant",
			parts: [
				{
					type: "data-turn-summary",
					id: `summary-${id}`,
					data: { files: [], workedSeconds: 3, mode },
				},
			],
		};
	}
	const userMessage: TurnMessage = {
		id: "u1",
		role: "user",
		parts: [{ type: "text", text: "A shop" }],
	};

	// The Plan toggle and the planning note follow the newest turn: after
	// "Build this plan" they must show the build, not the plan before it.
	it.each<{ name: string; messages: TurnMessage[]; expected: BuilderTurnMode }>(
		[
			{
				name: "the created frame of the live turn over an older plan",
				messages: [
					storedReply("a1", "plan"),
					userMessage,
					{
						id: "a2",
						role: "assistant",
						parts: [
							{
								type: "data-turn-created",
								id: "turn-created",
								data: {
									chatId: "chat-1",
									runId: null,
									status: "queued",
									streamUrl: "/api/v2/projects/p/turns/active/stream",
									turnId: "turn-2",
									mode: "build",
								},
							},
						],
					},
				],
				expected: "build",
			},
			{
				name: "the stored summary while a new send waits for its frame",
				messages: [storedReply("a1", "plan"), userMessage],
				expected: "plan",
			},
			{
				name: "the reply before a stored reply with no summary",
				messages: [
					storedReply("a1", "plan"),
					userMessage,
					{ id: "a2", role: "assistant", parts: [{ type: "text", text: "…" }] },
				],
				expected: "plan",
			},
			{
				name: "build when no reply tells",
				messages: [userMessage],
				expected: "build",
			},
		],
	)("returns $expected: $name", ({ messages, expected }) => {
		expect(latestTurnModeOf(messages)).toBe(expected);
	});
});

describe("toBuilderMessages", () => {
	it("keeps the text and file parts of a user message", () => {
		const messages = [
			{
				id: "u1",
				role: "user",
				parts: [
					{ type: "text", text: "Add this logo" },
					{
						type: "file",
						mediaType: "image/png",
						url: "data:image/png;base64,xx",
						filename: "logo.png",
					},
				],
			},
		] satisfies TurnMessage[];
		const out = toBuilderMessages(messages, IDLE);
		expect(out).toHaveLength(1);
		expect(out[0].parts.map((part) => part.type)).toEqual(["text", "file"]);
	});

	// The production chat shows only the final `text`; a `data-note` goes to the details.
	it.each<{
		name: string;
		parts: TurnMessagePart[];
		options: { isRunning: boolean };
		/** Each output part as its type and its text; null for a part without text. */
		expected: [string, string | null][];
	}>([
		{
			name: "a note before the last step and the final text after it",
			parts: [
				{ type: "text", text: "Now the styles." },
				doneCall("edit", { file_path: "src/a.css" }),
				{ type: "text", text: "Your page is live." },
				{
					type: "data-turn-summary",
					id: "summary-turn-1",
					data: {
						files: [{ path: "src/a.css", insertions: 3, deletions: 1 }],
						workedSeconds: 42,
						mode: "build",
					},
				},
			],
			options: IDLE,
			expected: [
				["data-note", "Now the styles."],
				["data-step", null],
				["text", "Your page is live."],
				["data-summary", null],
			],
		},
		{
			// A step can still follow any text of a running turn.
			name: "only notes while the turn runs",
			parts: [
				{ type: "text", text: "Now the styles." },
				doneCall("edit", { file_path: "src/a.css" }),
				{ type: "text", text: "Your page is live." },
			],
			options: RUNNING,
			expected: [
				["data-note", "Now the styles."],
				["data-step", null],
				["data-note", "Your page is live."],
			],
		},
		{
			name: "all text as final in a reply with no step",
			parts: [
				{ type: "text", text: "Hello." },
				{ type: "text", text: "What do you want to build?" },
			],
			options: IDLE,
			expected: [
				["text", "Hello."],
				["text", "What do you want to build?"],
			],
		},
		{
			name: "no note for whitespace before a step",
			parts: [
				{ type: "text", text: "\n\n" },
				doneCall("edit", { file_path: "src/a.css" }),
				{ type: "text", text: "Done." },
			],
			options: IDLE,
			expected: [
				["data-step", null],
				["text", "Done."],
			],
		},
		{
			// ask_user gets no row, so it must not turn the question text into a note.
			name: "the final text before a hidden tool",
			parts: [
				doneCall("edit", { file_path: "src/a.css" }),
				{ type: "text", text: "Which style do you like?" },
				doneCall("ask_user", {}),
			],
			options: IDLE,
			expected: [
				["data-step", null],
				["text", "Which style do you like?"],
			],
		},
	])("splits the text of a reply: $name", ({ parts, options, expected }) => {
		const messages = [
			{ id: "a1", role: "assistant", parts },
		] satisfies TurnMessage[];
		expect(
			toBuilderMessages(messages, options)[0].parts.map((part) => {
				if (part.type === "text") return [part.type, part.text];
				if (part.type === "data-note") return [part.type, part.data.text];
				return [part.type, null];
			}),
		).toEqual(expected);
	});

	it("reads the thought seconds of the reasoning block by its id", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{ type: "reasoning", id: "r-1", text: "One.", state: "done" },
					{ type: "reasoning", id: "r-2", text: "Two.", state: "done" },
					{ type: "data-thought", data: { reasoningId: "r-2", seconds: 22 } },
					{ type: "data-thought", data: { reasoningId: "r-1", seconds: 5 } },
				],
			},
		] satisfies TurnMessage[];
		const thoughts = toBuilderMessages(messages, IDLE)[0].parts.flatMap(
			(part) => (part.type === "data-thought" ? [part.data] : []),
		);
		expect(thoughts).toEqual([
			{ text: "One.", seconds: 5, isStreaming: false },
			{ text: "Two.", seconds: 22, isStreaming: false },
		]);
	});

	it("streams the thought of the live reply only", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{ type: "reasoning", id: "r-1", text: "Hmm", state: "streaming" },
				],
			},
		] satisfies TurnMessage[];
		const live = toBuilderMessages(messages, RUNNING)[0].parts[0];
		const stopped = toBuilderMessages(messages, IDLE)[0].parts[0];
		expect(live).toMatchObject({ data: { isStreaming: true } });
		// A stopped turn leaves the block in "streaming"; it must not shimmer forever.
		expect(stopped).toMatchObject({
			data: { isStreaming: false, seconds: null },
		});
	});

	it("drops an empty reasoning block with no timing", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{ type: "reasoning", id: "r-1", text: "", state: "done" },
					{ type: "text", text: "Done." },
				],
			},
		] satisfies TurnMessage[];
		expect(
			toBuilderMessages(messages, IDLE)[0].parts.map((part) => part.type),
		).toEqual(["text"]);
	});

	it("merges a run of reads and searches into one explore row", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					doneCall("read", { file_path: "src/a.ts" }),
					{ type: "step-start" },
					doneCall("TodoWrite", {}),
					doneCall("grep", { pattern: "useChat" }),
					doneCall("edit", { file_path: "src/a.ts" }),
					doneCall("read", { file_path: "src/b.ts" }),
				],
			},
		] satisfies TurnMessage[];
		const steps = stepsOf(messages);
		expect(steps.map((step) => [step.kind, step.target])).toEqual([
			["explore", null],
			["edit", "a.ts"],
			["explore", "b.ts"],
		]);
		expect(steps[0].detail.map((line) => line.text)).toEqual([
			"src/a.ts",
			"useChat",
		]);
	});

	// A merged row holds one image at most; a merge would lose the image.
	it("keeps a read that shows an image in its own row", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					doneCall("read", { file_path: "src/a.ts" }),
					doneCall("read", { file_path: "public/hero.png" }, PNG_READ_OUTPUT),
					doneCall("read", { file_path: "src/b.ts" }),
				],
			},
		] satisfies TurnMessage[];
		expect(
			stepsOf(messages).map((step) => [step.target, step.imageUrl]),
		).toEqual([
			["a.ts", null],
			["hero.png", "data:image/png;base64,iVBORw0KGgo="],
			["b.ts", null],
		]);
	});

	it("runs a merged explore row while one of its reads runs", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					doneCall("read", { file_path: "src/a.ts" }),
					{
						type: "dynamic-tool",
						toolName: "glob",
						toolCallId: "call-2",
						state: "input-available",
						input: { pattern: "**/*.tsx" },
					},
				],
			},
		] satisfies TurnMessage[];
		expect(stepsOf(messages, RUNNING)[0].state).toBe("running");
	});

	it("omits internal paths and keeps a merged explore row done after a missing-file probe", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					doneCall("read", { file_path: "/vercel/workspace/src/a.ts" }),
					doneCall("read", {
						file_path: "/vercel/workspace/.claude/skills/design/SKILL.md",
					}),
					doneCall("read", {
						file_path: "/tmp/wandit/security-audit-skill/SKILL.md",
					}),
					{
						type: "dynamic-tool",
						toolName: "read",
						toolCallId: "call-missing",
						state: "output-error",
						input: { file_path: "/vercel/workspace/src/missing.ts" },
						errorText: "File does not exist.",
					},
					doneCall("read", { file_path: "/vercel/workspace/src/b.ts" }),
				],
			},
		] satisfies TurnMessage[];
		const steps = stepsOf(messages);
		expect(steps).toHaveLength(1);
		expect(steps[0].state).toBe("done");
		expect(steps[0].detail.map((line) => line.text)).toEqual([
			"src/a.ts",
			"src/missing.ts",
			"src/b.ts",
		]);
	});

	it("opens the question of the last reply and closes it once a reply follows", () => {
		const question = {
			type: "data-question",
			id: "call-1:question-0",
			data: {
				toolCallId: "call-1",
				questionId: "question-0",
				question: "Which style?",
				kind: "single-choice",
				options: [{ id: "a", label: "Warm" }],
				answer: null,
			},
		} satisfies TurnMessagePart;
		const open = [
			{ id: "a1", role: "assistant", parts: [question] },
		] satisfies TurnMessage[];
		const answered = [
			...open,
			{ id: "u1", role: "user", parts: [{ type: "text", text: "Warm" }] },
			{ id: "a2", role: "assistant", parts: [{ type: "text", text: "Ok." }] },
		] satisfies TurnMessage[];
		const isQuestion = (
			part: BuilderMessagePart,
		): part is Extract<BuilderMessagePart, { type: "data-question" }> =>
			part.type === "data-question";
		expect(
			toBuilderMessages(open, IDLE)[0].parts.find(isQuestion)?.data,
		).toMatchObject({
			isOpen: true,
			isAnswered: false,
			kind: "single-choice",
			helper: null,
			maxFiles: null,
			options: [{ id: "a", label: "Warm" }],
		});
		expect(
			toBuilderMessages(answered, IDLE)[0].parts.find(isQuestion)?.data,
		).toMatchObject({ isOpen: false, isAnswered: true });
		// The paused turn still settles: the question is neither in the tray nor answered.
		expect(
			toBuilderMessages(open, RUNNING)[0].parts.find(isQuestion)?.data,
		).toMatchObject({ isOpen: false, isAnswered: false });
	});

	it("keeps a question open after a rejected answer, since no reply follows", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-question",
						id: "call-1:question-0",
						data: {
							toolCallId: "call-1",
							questionId: "question-0",
							question: "Which style?",
							kind: "free-text",
							options: [],
							answer: null,
						},
					},
				],
			},
			{ id: "u1", role: "user", parts: [{ type: "text", text: "Warm" }] },
		] satisfies TurnMessage[];
		const question = toBuilderMessages(messages, IDLE)[0].parts[0];
		expect(question).toMatchObject({
			data: { isOpen: true, isAnswered: false },
		});
		// While the answer turn runs, the tray must not show the question again.
		expect(toBuilderMessages(messages, RUNNING)[0].parts[0]).toMatchObject({
			data: { isOpen: false },
		});
	});

	// A rejected answer gets no reply, so the card stays open for a new decision.
	// The answer itself is an empty user message, and it never shows.
	it.each([
		{ hasReply: true, ids: ["a1", "a2"], isOpen: false },
		{ hasReply: false, ids: ["a1"], isOpen: true },
	])("sets isOpen $isOpen on an approval card when a reply follows is $hasReply", ({
		hasReply,
		ids,
		isOpen,
	}) => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-approval",
						id: "ap-1",
						data: {
							approvalId: "ap-1",
							toolCallId: "call-9",
							toolName: "run_sql_write",
							input: "{}",
							decision: null,
						},
					},
				],
			},
			{ id: "u1", role: "user", parts: [{ type: "text", text: "" }] },
			{
				id: "a2",
				role: "assistant",
				parts: [{ type: "text", text: "Ran it." }],
			},
		] satisfies TurnMessage[];
		const out = toBuilderMessages(
			hasReply ? messages : messages.slice(0, 2),
			IDLE,
		);
		expect(out.map((message) => message.id)).toEqual(ids);
		expect(out[0].parts[0]).toMatchObject({ data: { isOpen } });
	});

	it("ends with the error and the receipt and never renders the status", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-turn-status",
						id: "turn-status",
						data: { phase: "sandbox_waking" },
					},
					{ type: "text", text: "Working on it." },
					{
						type: "data-turn-error",
						id: "turn-error",
						data: { code: "X", message: "failed", retryable: false },
					},
					{
						type: "data-turn-usage",
						id: "turn-usage",
						data: {
							inputTokens: 10,
							outputTokens: 5,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							credits: 42,
						},
					},
				],
			},
		] satisfies TurnMessage[];
		expect(
			toBuilderMessages(messages, IDLE)[0].parts.map((part) => part.type),
		).toEqual(["text", "data-error", "data-receipt"]);
	});

	// Retry reads this mode. Without it, a failed scan retries as a build turn with write tools.
	it("gives a relay error with no mode the mode of the live created frame", () => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-turn-created",
						id: "turn-created",
						data: {
							turnId: "9b1d6b24-3f0c-4c6f-9f1d-2f0d2a5a1c01",
							chatId: "9b1d6b24-3f0c-4c6f-9f1d-2f0d2a5a1c02",
							runId: null,
							status: "running",
							streamUrl: "/api/v2/projects/p1/turns/active/stream",
							mode: "security_scan",
						},
					},
					{
						type: "data-turn-error",
						id: "turn-error",
						data: { code: "STREAM_LOST", message: "Lost", retryable: true },
					},
				],
			},
		] satisfies TurnMessage[];
		const error = toBuilderMessages(messages, IDLE)[0].parts.find(
			(part) => part.type === "data-error",
		);
		expect(error?.data.mode).toBe("security_scan");
	});

	it("drops a reply that holds only the created frame, as after a cancel", () => {
		const messages = [
			{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] },
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "data-turn-created",
						id: "turn-created",
						data: {
							turnId: "9b1d6b24-3f0c-4c6f-9f1d-2f0d2a5a1c01",
							chatId: "9b1d6b24-3f0c-4c6f-9f1d-2f0d2a5a1c02",
							runId: null,
							status: "running",
							streamUrl: "/api/v2/projects/p1/turns/active/stream",
						},
					},
				],
			},
		] satisfies TurnMessage[];
		expect(
			toBuilderMessages(messages, IDLE).map((message) => message.id),
		).toEqual(["u1"]);
	});

	// The stored reply comes back from the database, so a bad output must
	// drop. A compaction is no step: the answer before it stays the final text.
	it.each<{
		name: string;
		part: DynamicToolUIPart;
		/** Each output part as its type and its text or compaction data; null for a step. */
		expected: [string, string | BuilderDataParts["compaction"] | null][];
	}>([
		{
			name: "maps a valid output and drops the summary text",
			part: doneCall(
				"compaction",
				{},
				{
					trigger: "auto",
					summary: "The user builds a shop.",
					tokensBefore: 301_000,
					tokensAfter: 42_000,
				},
			),
			expected: [
				["data-step", null],
				["text", "Done."],
				[
					"data-compaction",
					{ trigger: "auto", tokensBefore: 301_000, tokensAfter: 42_000 },
				],
			],
		},
		{
			name: "drops an output that does not parse",
			part: doneCall("compaction", {}, { summary: "No trigger." }),
			expected: [
				["data-step", null],
				["text", "Done."],
			],
		},
	])("maps a compaction part: $name", ({ part, expected }) => {
		const messages = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					doneCall("edit", { file_path: "src/a.css" }),
					{ type: "text", text: "Done." },
					part,
				],
			},
		] satisfies TurnMessage[];
		expect(
			toBuilderMessages(messages, IDLE)[0].parts.map((mapped) => {
				if (mapped.type === "text") return [mapped.type, mapped.text];
				if (mapped.type === "data-compaction") {
					return [mapped.type, mapped.data];
				}
				return [mapped.type, null];
			}),
		).toEqual(expected);
	});
});

describe("toBuilderMessages sources and follow-ups", () => {
	/** A finished call with any JSON input and output, as the harness streams it. */
	function toolCall(
		toolName: string,
		input: JSONValue,
		output: JSONValue,
		id: string,
	): DynamicToolUIPart {
		return {
			type: "dynamic-tool",
			toolName,
			toolCallId: id,
			state: "output-available",
			input,
			output,
		};
	}

	/** One Exa result with a title and a short text. */
	function result(url: string, favicon?: string) {
		return {
			title: `Title of ${url}`,
			url,
			text: "Page text",
			...(favicon === undefined ? {} : { favicon }),
		};
	}

	/** The `data-sources` and `data-follow-ups` payloads of a stored reply. */
	function extrasOf(parts: TurnMessagePart[]) {
		const out =
			toBuilderMessages([{ id: "a1", role: "assistant", parts }], IDLE)[0]
				?.parts ?? [];
		return {
			sources: out.flatMap((part) =>
				part.type === "data-sources" ? part.data.sources : [],
			),
			followUps:
				out.find((part) => part.type === "data-follow-ups")?.data.followUps ??
				null,
		};
	}

	it("keeps one source per URL across calls, first seen first", () => {
		const { sources } = extrasOf([
			toolCall(
				"web_search",
				{ query: "react 19" },
				{
					status: "ok",
					results: [
						result("https://www.react.dev/blog", "https://react.dev/icon.png"),
						result("https://vite.dev/guide"),
					],
				},
				"call-1",
			),
			toolCall(
				"web_search",
				{ query: "react 19 again" },
				{
					status: "ok",
					results: [
						{ title: "", url: "https://example.com/", text: "" },
						{ ...result("https://www.react.dev/blog"), title: "Second title" },
					],
				},
				"call-2",
			),
		]);
		expect(sources).toEqual([
			{
				url: "https://www.react.dev/blog",
				href: "https://www.react.dev/blog",
				title: "Title of https://www.react.dev/blog",
				hostname: "react.dev",
				favicon: "https://react.dev/icon.png",
			},
			{
				url: "https://vite.dev/guide",
				href: "https://vite.dev/guide",
				title: "Title of https://vite.dev/guide",
				hostname: "vite.dev",
				favicon: null,
			},
			{
				url: "https://example.com/",
				href: "https://example.com/",
				title: "example.com",
				hostname: "example.com",
				favicon: null,
			},
		]);
	});

	// Security: the browser loads the icon and opens the link, and old stored turns can hold any value.
	it.each<{
		name: string;
		output: JSONValue;
		expected: Pick<BuilderSource, "url" | "href" | "favicon">[];
	}>([
		{
			name: "a bad output shape",
			output: { status: "ok", results: [{ url: "https://a.dev" }] },
			expected: [],
		},
		{
			name: "an http: favicon",
			output: {
				status: "ok",
				results: [result("https://a.dev/", "http://a.dev/icon.png")],
			},
			expected: [
				{ url: "https://a.dev/", href: "https://a.dev/", favicon: null },
			],
		},
		{
			name: "a data: favicon",
			output: {
				status: "ok",
				results: [result("https://a.dev/", "data:image/png;base64,xx")],
			},
			expected: [
				{ url: "https://a.dev/", href: "https://a.dev/", favicon: null },
			],
		},
		{
			name: "a javascript: URL",
			output: { status: "ok", results: [result("javascript:alert(1)")] },
			expected: [],
		},
		{
			name: "an ftp: URL",
			output: { status: "ok", results: [result("ftp://files.a.dev/x")] },
			expected: [{ url: "ftp://files.a.dev/x", href: null, favicon: null }],
		},
	])("filters $name", ({ output, expected }) => {
		const { sources } = extrasOf([
			toolCall("web_search", { query: "q" }, output, "call-1"),
		]);
		expect(
			sources.map(({ url, href, favicon }) => ({ url, href, favicon })),
		).toEqual(expected);
	});

	// Product rule: only a call that the build turn ran shows ideas, 2 or 3 different ones.
	it.each<{
		name: string;
		lastInput: JSONValue;
		lastState: "output-available" | "output-error";
		expected: string[] | null;
	}>([
		{
			name: "the last call wins",
			lastInput: { followUps: ["Add a dark mode", "Add a login page"] },
			lastState: "output-available",
			expected: ["Add a dark mode", "Add a login page"],
		},
		{
			name: "a bad last call shows nothing, also after a good call",
			lastInput: { followUps: ["Only one idea"] },
			lastState: "output-available",
			expected: null,
		},
		{
			name: "a repeated idea shows nothing",
			lastInput: { followUps: ["Add a dark mode", " Add a dark mode"] },
			lastState: "output-available",
			expected: null,
		},
		{
			// A plan turn has no such tool: the harness answers an unknown-tool error.
			name: "a call that ended in an error shows nothing",
			lastInput: { followUps: ["Add a dark mode", "Add a login page"] },
			lastState: "output-error",
			expected: null,
		},
	])("follow-ups: $name", ({ lastInput, lastState, expected }) => {
		const lastCall: DynamicToolUIPart =
			lastState === "output-error"
				? {
						type: "dynamic-tool",
						toolName: "suggest_follow_ups",
						toolCallId: "call-2",
						state: "output-error",
						input: lastInput,
						errorText: "Unknown tool",
					}
				: toolCall("suggest_follow_ups", lastInput, { status: "ok" }, "call-2");
		const { followUps } = extrasOf([
			toolCall(
				"suggest_follow_ups",
				{ followUps: ["Old idea one", "Old idea two"] },
				{ status: "ok" },
				"call-1",
			),
			lastCall,
		]);
		expect(followUps).toEqual(expected);
	});
});

describe("contextUsageOf", () => {
	/** A stored reply with the context count of its turn on a 300,000 point. */
	function contextReply(id: string, tokens: number): TurnMessage {
		return {
			id,
			role: "assistant",
			parts: [
				{
					type: "data-turn-context",
					id: `context-${id}`,
					data: { tokens, compactAtTokens: 300_000 },
				},
			],
		};
	}
	const userMessage: TurnMessage = {
		id: "u1",
		role: "user",
		parts: [{ type: "text", text: "Add a cart" }],
	};

	it.each<{
		name: string;
		messages: TurnMessage[];
		expected: ContextUsage | null;
	}>([
		{
			name: "a count below the notice margin",
			messages: [contextReply("a1", 249_999)],
			expected: { tokens: 249_999, compactAtTokens: 300_000, percent: 83 },
		},
		{
			name: "a count above the compaction point",
			messages: [contextReply("a1", 320_000)],
			expected: { tokens: 320_000, compactAtTokens: 300_000, percent: 100 },
		},
		{
			name: "the smaller count of the turn after a compaction",
			messages: [
				contextReply("a1", 290_000),
				userMessage,
				contextReply("a2", 40_000),
			],
			expected: { tokens: 40_000, compactAtTokens: 300_000, percent: 13 },
		},
		{
			name: "the reply before a failed reply with no count",
			messages: [
				contextReply("a1", 260_000),
				userMessage,
				{ id: "a2", role: "assistant", parts: [{ type: "text", text: "…" }] },
			],
			expected: { tokens: 260_000, compactAtTokens: 300_000, percent: 87 },
		},
		{
			name: "a failed reply that compacted",
			messages: [
				contextReply("a1", 290_000),
				userMessage,
				{
					id: "a2",
					role: "assistant",
					parts: [
						doneCall("compaction", {}, { trigger: "auto", summary: "…" }),
					],
				},
			],
			expected: null,
		},
	])("reads $name", ({ messages, expected }) => {
		expect(contextUsageOf(messages)).toEqual(expected);
	});
});

describe("contextToneOf", () => {
	// Zack's rule: on the 300,000 point the warning starts at 250,000.
	it.each<{ name: string; tokens: number; percent: number; tone: ContextTone }>(
		[
			{
				name: "one token below the margin",
				tokens: 249_999,
				percent: 83,
				tone: "neutral",
			},
			{
				name: "the start of the margin",
				tokens: 250_000,
				percent: 83,
				tone: "warning",
			},
			{
				name: "the compaction point",
				tokens: 300_000,
				percent: 100,
				tone: "full",
			},
		],
	)("is $tone at $name", ({ tokens, percent, tone }) => {
		expect(contextToneOf({ tokens, compactAtTokens: 300_000, percent })).toBe(
			tone,
		);
	});
});

/** The reply of the running turn with these parts. */
function reply(parts: BuilderMessagePart[]): BuilderMessage {
	return { id: "a1", role: "assistant", parts };
}

/** A finished step row with these fields; the other fields are empty. */
function stepPart(
	fields: Partial<BuilderDataParts["step"]>,
): BuilderMessagePart {
	return {
		type: "data-step",
		data: {
			kind: "explore",
			state: "done",
			target: null,
			description: null,
			detail: [],
			area: null,
			imageUrl: null,
			...fields,
		},
	};
}

describe("liveStatusOf", () => {
	const thought: BuilderMessagePart = {
		type: "data-thought",
		data: { text: "Plan the pages", seconds: null, isStreaming: true },
	};
	const note: BuilderMessagePart = {
		type: "data-note",
		data: { text: "Now the texts." },
	};
	const styleEdit = stepPart({
		kind: "edit",
		target: "global.css",
		area: "styles",
	});
	// A checkpoint sends usage during the turn, so a receipt can sit last.
	const receipt: BuilderMessagePart = {
		type: "data-receipt",
		id: "a1-receipt",
		data: {
			credits: 1,
			modelId: null,
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
	};

	it.each<{
		name: string;
		liveMessage: BuilderMessage | null;
		phase: TurnStreamPhase | null;
		isFirstTurn: boolean;
		expected: LiveStatus;
	}>([
		{
			name: "the setup on a first turn before the first phase",
			liveMessage: null,
			phase: null,
			isFirstTurn: true,
			expected: { kind: "setup" },
		},
		{
			name: "the setup while the first turn creates the sandbox",
			liveMessage: null,
			phase: "sandbox_waking",
			isFirstTurn: true,
			expected: { kind: "setup" },
		},
		{
			name: "the wake while a later turn wakes the sandbox",
			liveMessage: null,
			phase: "sandbox_waking",
			isFirstTurn: false,
			expected: { kind: "wake" },
		},
		{
			name: "Thinking on a warm turn before the reply starts",
			liveMessage: null,
			phase: "session_starting",
			isFirstTurn: false,
			expected: { kind: "thinking" },
		},
		{
			// The sandbox is ready once the agent runs, so the setup lines stop.
			name: "Thinking on a first turn that runs with no activity yet",
			liveMessage: reply([receipt]),
			phase: "running",
			isFirstTurn: true,
			expected: { kind: "thinking" },
		},
		{
			name: "Thinking when the latest activity is a thought",
			liveMessage: reply([styleEdit, thought]),
			phase: "running",
			isFirstTurn: false,
			expected: { kind: "thinking" },
		},
		{
			name: "Writing when the latest activity is a note",
			liveMessage: reply([thought, note]),
			phase: "running",
			isFirstTurn: false,
			expected: { kind: "writing" },
		},
		{
			name: "the latest step with its area, also behind a receipt",
			liveMessage: reply([note, styleEdit, receipt]),
			phase: "running",
			isFirstTurn: false,
			expected: { kind: "step", stepKind: "edit", area: "styles" },
		},
		{
			name: "Saving while the turn commits after its last step",
			liveMessage: reply([styleEdit]),
			phase: "committing",
			isFirstTurn: false,
			expected: { kind: "saving" },
		},
		{
			// An ask_user turn with no text and no reasoning has no activity at all.
			name: "Saving while a turn with no activity commits",
			liveMessage: null,
			phase: "committing",
			isFirstTurn: false,
			expected: { kind: "saving" },
		},
	])("shows $name", ({ liveMessage, expected, ...input }) => {
		expect(liveStatusOf(liveMessage, input)).toEqual(expected);
	});
});

describe("workedDurationOf", () => {
	it.each<[number, ReturnType<typeof workedDurationOf>]>([
		[59, { unit: "seconds", count: 59 }],
		[60, { unit: "minutes", count: 1 }],
		[89, { unit: "minutes", count: 1 }],
		[90, { unit: "minutes", count: 2 }],
	])("says %i s as %j", (workedSeconds, expected) => {
		expect(workedDurationOf(workedSeconds)).toEqual(expected);
	});
});
