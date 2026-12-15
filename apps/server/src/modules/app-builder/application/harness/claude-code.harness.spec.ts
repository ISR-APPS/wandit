import { spawn, spawnSync } from "node:child_process";

import type { HarnessV1Bootstrap } from "@ai-sdk/harness";
import type {
	HarnessAgentAdapter,
	HarnessAgentContinueTurnState,
	HarnessAgentResumeSessionState,
	HarnessAgentSettings,
	prepareSandboxForHarness,
} from "@ai-sdk/harness/agent";
import {
	type ClaudeCodeHarnessSettings,
	createClaudeCode,
} from "@ai-sdk/harness-claude-code";
import type { HarnessPendingInteraction } from "@wandit/contracts";
import type {
	LanguageModelUsage,
	ToolApprovalResponse,
	ToolResultPart,
	UIMessageChunk,
} from "ai";
import { describe, expect, it, vi } from "vitest";

import { HarnessResumeMismatchError } from "../../domain/errors/harness-resume-mismatch.error";
import type { HarnessSessionInput } from "../../domain/ports/builder-harness";
import {
	HARNESS_BRIDGE_PORT,
	HARNESS_WORK_DIR,
	type HarnessSandboxSession,
	type SandboxHandle,
} from "../../domain/ports/sandbox-provider";
import {
	type ClaudeCodeAgentRunner,
	ClaudeCodeHarness,
	type ClaudeCodeSessionHandle,
	type ClaudeCodeStreamResult,
	MAX_KEPT_SESSIONS,
} from "./claude-code.harness";

// The sandbox session is opaque to the adapter: it goes straight into
// `agent.createSession`. The fake agent never reads it.
// SAFETY: only the fake agent touches this value, and it never reads it.
const clearTransformations = vi.fn(async () => {});
const FAKE_SANDBOX_SESSION: HarnessSandboxSession = {
	// SAFETY: the harness reads only `setRequestTransformations` off the
	// session and hands the object to the fake agent unchanged.
	...({} as HarnessSandboxSession),
	setRequestTransformations: clearTransformations,
};

const RESUME_STATE: HarnessAgentResumeSessionState = {
	data: { claudeSessionId: "claude-1", forkOnResume: false },
	harnessId: "claude-code",
	specificationVersion: "harness-v1",
	type: "resume-session",
};

/** `suspendTurn` output: one pending `askUserQuestions` call, two options. */
const CONTINUE_STATE: HarnessAgentContinueTurnState = {
	data: { claudeSessionId: "claude-1" },
	harnessId: "claude-code",
	pendingToolResults: [
		{
			input: JSON.stringify({
				allowPartialAnswers: false,
				questions: [
					{
						id: "question-1",
						options: [
							{ id: "option-1", label: "Blue" },
							{ id: "option-2", label: "Green" },
						],
						question: "Which color?",
					},
				],
			}),
			toolCallId: "call-1",
			toolName: "askUserQuestions",
		},
	],
	specificationVersion: "harness-v1",
	turnSettings: { skills: [], tools: [] },
	type: "continue-turn",
};

/** The question card `CONTINUE_STATE` waits on, as the envelope stores it. */
const PENDING_COLOR_QUESTION: HarnessPendingInteraction = {
	kind: "question",
	questions: [
		{
			id: "question-1",
			kind: "single-choice",
			options: [
				{ id: "option-1", label: "Blue" },
				{ id: "option-2", label: "Green" },
			],
			question: "Which color?",
		},
	],
	tool: "askUserQuestions",
	toolCallId: "call-1",
};

function usage(
	overrides: Partial<LanguageModelUsage> = {},
): LanguageModelUsage {
	return {
		inputTokenDetails: {
			cacheReadTokens: undefined,
			cacheWriteTokens: undefined,
			noCacheTokens: undefined,
		},
		inputTokens: 0,
		outputTokenDetails: {
			reasoningTokens: undefined,
			textTokens: undefined,
		},
		outputTokens: 0,
		totalTokens: 0,
		...overrides,
	};
}

const execCalls: { args: string[]; command: string }[] = [];

function fakeSandbox(): SandboxHandle {
	return {
		exec: async (command, args) => {
			execCalls.push({ args, command });
			return { exitCode: 0, stderr: "", stdout: "" };
		},
		harnessSession: async () => FAKE_SANDBOX_SESSION,
		keepAlive: async () => {},
		listFiles: async () => [],
		networkPolicyReplaced: false,
		networkPolicyHash: "policy-1",
		openPort: async () => {},
		previewUrl: async () => "",
		projectId: "project-1",
		providerSandboxId: "sbx-1",
		allowHost: async () => {},
		readFile: async () => null,
		setNetworkPolicy: async () => {},
		workspaceDir: "/vercel/workspace",
		writeFiles: async () => {},
	};
}

function sessionInput(): HarnessSessionInput {
	return {
		chatId: "chat-1",
		env: {
			ANTHROPIC_AUTH_TOKEN: "run-token",
			ANTHROPIC_BASE_URL: "https://api.test/api/v2/llm",
			ANTHROPIC_CUSTOM_HEADERS: "X-Wandit-Run: run-1",
		},
		hostTools: { close: async () => {}, toolApproval: {}, tools: {} },
		instructions: "Build the app in these languages only: ar, fr.",
		mode: "build",
		model: "anthropic/claude-sonnet-5",
		sandbox: fakeSandbox(),
	};
}

type Captured = {
	agentSettings?: HarnessAgentSettings;
	/** Calls of `agent.createSession`: starts, resumes, and keep re-attaches. */
	createCount: number;
	claudeSettings?: ClaudeCodeHarnessSettings;
	createOptions?: {
		continueFrom?: HarnessAgentContinueTurnState;
		resumeFrom?: HarnessAgentResumeSessionState;
		sandboxSession: HarnessSandboxSession;
		sessionId: string;
	};
	continueOptions?: {
		toolApprovalContinuations?: ToolApprovalResponse[];
		toolResultContinuations?: ToolResultPart[];
	};
};

function setup(
	streamResult?: ClaudeCodeStreamResult,
	logger?: Pick<Console, "warn">,
	options: {
		keepAlive?: boolean;
		now?: () => number;
		/** `agent.stream` throws this once, like a send on a dead bridge socket. */
		streamErrorOnce?: Error;
	} = {},
) {
	const captured: Captured = { createCount: 0 };
	let streamError = options.streamErrorOnce;
	const session: ClaudeCodeSessionHandle = {
		detach: vi.fn(async () => RESUME_STATE),
		hasUnfinishedTurn: vi.fn(() => false),
		sessionId: "sess-1",
		suspendTurn: vi.fn(async () => CONTINUE_STATE),
	};
	const agent: ClaudeCodeAgentRunner = {
		continueStream: async (options) => {
			captured.continueOptions = options;
			return (
				streamResult ?? {
					toUIMessageStream: () => (async function* () {})(),
					totalUsage: Promise.resolve(usage()),
					providerMetadata: Promise.resolve(undefined),
				}
			);
		},
		createSession: async (createOptions) => {
			captured.createOptions = createOptions;
			captured.createCount += 1;
			return session;
		},
		stream: async () => {
			if (streamError !== undefined) {
				const error = streamError;
				streamError = undefined;
				throw error;
			}
			return (
				streamResult ?? {
					toUIMessageStream: () => (async function* () {})(),
					totalUsage: Promise.resolve(usage()),
					providerMetadata: Promise.resolve(undefined),
				}
			);
		},
	};
	const harness = new ClaudeCodeHarness({
		agentFactory: (settings) => {
			captured.agentSettings = settings;
			return agent;
		},
		claudeFactory: (settings) => {
			captured.claudeSettings = settings;
			// SAFETY: the agent fake never calls into the adapter; only the
			// settings are under test.
			return {} as HarnessAgentAdapter;
		},
		keepAlive: options.keepAlive,
		logger,
		now: options.now,
	});
	return { captured, harness, session };
}

describe("ClaudeCodeHarness.createSession", () => {
	it("builds the agent with workDir, allow-all, and the scoped auth object", async () => {
		const { captured, harness } = setup();

		await harness.createSession(sessionInput());

		expect(captured.claudeSettings?.port).toBe(HARNESS_BRIDGE_PORT);
		expect(captured.claudeSettings?.auth).toEqual({
			ANTHROPIC_AUTH_TOKEN: "run-token",
			ANTHROPIC_BASE_URL: "https://api.test/api/v2/llm",
		});
		expect(Object.keys(captured.claudeSettings?.auth ?? {})).toHaveLength(2);
		expect(captured.agentSettings?.sandboxConfig?.workDir).toBe(
			HARNESS_WORK_DIR,
		);
		expect(captured.agentSettings?.permissionMode).toBe("allow-all");
		// A dead bridge must not hold a turn for the adapter default of 120 s.
		expect(captured.claudeSettings?.startupTimeoutMs).toBe(30_000);
		expect(captured.agentSettings?.instructions).toBe(
			"Build the app in these languages only: ar, fr.",
		);
	});

	it("blocks laptop-only tools and subagents in build mode and sets maxTurns per mode", async () => {
		const builtinNames = Object.keys(createClaudeCode().builtinTools);
		const { captured, harness } = setup();

		await harness.createSession({ ...sessionInput(), mode: "build" });

		const buildInactive = captured.agentSettings?.inactiveTools ?? [];
		expect(buildInactive).toEqual(
			expect.arrayContaining([
				"Agent",
				"Monitor",
				"EnterPlanMode",
				"ExitPlanMode",
				"EnterWorktree",
				"PowerShell",
				"Workflow",
			]),
		);
		expect(buildInactive).not.toContain("write");
		expect(buildInactive).not.toContain("edit");
		expect(buildInactive).not.toContain("bash");
		for (const name of buildInactive) {
			expect(builtinNames).toContain(name);
		}
		expect(captured.claudeSettings?.maxTurns).toBe(160);
		expect(captured.claudeSettings?.env?.BASH_MAX_TIMEOUT_MS).toBe("90000");
		expect(
			captured.claudeSettings?.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS,
		).toBe("1");
		expect(captured.claudeSettings?.env?.CLAUDE_CODE_DISABLE_CRON).toBe("1");

		await harness.createSession({ ...sessionInput(), mode: "plan" });
		expect(captured.claudeSettings?.maxTurns).toBe(15);

		await harness.createSession({ ...sessionInput(), mode: "security_scan" });
		expect(captured.claudeSettings?.maxTurns).toBe(30);
	});

	it("blocks the built-in tools that write, run, or fork in a plan session", async () => {
		const { captured, harness } = setup();

		await harness.createSession({ ...sessionInput(), mode: "plan" });

		const inactive = captured.agentSettings?.inactiveTools ?? [];
		expect(inactive).toEqual(
			expect.arrayContaining(["askUserQuestions", "write", "edit", "bash"]),
		);
		// HarnessAgent throws NoSuchToolError on a name the adapter does not
		// know, so a wrong name would fail every plan turn.
		const builtinNames = Object.keys(createClaudeCode().builtinTools);
		for (const name of inactive) {
			expect(builtinNames).toContain(name);
		}
	});

	it("keeps write and bash but blocks edit and subagents in a security scan session", async () => {
		const { captured, harness } = setup();

		await harness.createSession({ ...sessionInput(), mode: "security_scan" });

		const inactive = captured.agentSettings?.inactiveTools ?? [];
		expect(inactive).toEqual(
			expect.arrayContaining(["askUserQuestions", "edit", "Agent"]),
		);
		// The skill writes its output in /tmp and runs its validator with node.
		expect(inactive).not.toContain("write");
		expect(inactive).not.toContain("bash");
		const builtinNames = Object.keys(createClaudeCode().builtinTools);
		for (const name of inactive) {
			expect(builtinNames).toContain(name);
		}
	});

	it("names the 30-minute token epoch in the env", async () => {
		const { captured, harness } = setup(undefined, undefined, {
			now: () => 3 * 30 * 60_000 + 5,
		});

		await harness.createSession(sessionInput());

		// A new epoch changes the start env, so the bridge fork starts a new
		// Claude Code process before a kept-alive connection holds an old token.
		expect(captured.claudeSettings?.env?.WANDIT_TOKEN_EPOCH).toBe("3");
	});

	// Paper answers 400 to the experimental betas; a Claude session keeps its
	// betas. The native WebSearch is not billed, so it is off for every model,
	// Claude too: the metered `web_search` host tool is the one search. The
	// native WebFetch fails behind the sandbox egress policy, so it is off too.
	it.each([
		{
			model: "paperinstruments/ultramarine-1-flash",
			betasFlag: "1",
		},
		{
			model: "deepseek/deepseek-v4.1-flash-1017",
			betasFlag: "1",
		},
		{
			model: "anthropic/claude-sonnet-5",
			betasFlag: undefined,
		},
	])("sets the other-provider flags only for a model that is not Claude, and blocks WebSearch and WebFetch for all ($model)", async ({
		model,
		betasFlag,
	}) => {
		const { captured, harness } = setup();

		await harness.createSession({ ...sessionInput(), model });

		expect(
			captured.claudeSettings?.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS,
		).toBe(betasFlag);
		expect(captured.agentSettings?.inactiveTools).toEqual(
			expect.arrayContaining(["webSearch", "WebFetch"]),
		);
	});

	// Claude Code compacts at 450,000 tokens only when it knows the 1M window.
	// A 200K model with `[1m]` would wait past the size the API accepts.
	it.each([
		{
			model: "anthropic/claude-opus-5.5",
			claudeModel: "anthropic/claude-opus-5.5[1m]",
		},
		{
			model: "zai/glm-5.3",
			claudeModel: "zai/glm-5.3[1m]",
		},
		{
			model: "anthropic/claude-haiku-4-5",
			claudeModel: "anthropic/claude-haiku-4-5",
		},
		{
			model: "openai/gpt-4o-mini",
			claudeModel: "openai/gpt-4o-mini",
		},
		{
			model: "anthropic/claude-opus-5.5[1m]",
			claudeModel: "anthropic/claude-opus-5.5[1m]",
		},
	])("gives Claude Code the 1M window only on a 1M model ($model)", async ({
		model,
		claudeModel,
	}) => {
		const { captured, harness } = setup();

		await harness.createSession({ ...sessionInput(), model });

		expect(captured.agentSettings?.model).toBe(claudeModel);
	});

	it("passes the chat id as the session id", async () => {
		const { captured, harness } = setup();

		const session = await harness.createSession(sessionInput());

		expect(captured.createOptions?.sessionId).toBe("chat-1");
		expect(captured.createOptions?.sandboxSession).toBe(FAKE_SANDBOX_SESSION);
		expect(session.sessionId).toBe("sess-1");
	});

	it("clears the request transformations an earlier session left on the sandbox", async () => {
		const { harness } = setup();
		clearTransformations.mockClear();

		execCalls.length = 0;

		await harness.createSession(sessionInput());

		expect(clearTransformations).toHaveBeenCalledWith([]);
		// The stale bridge of the earlier session is killed before the new one
		// binds the bridge port.
		expect(execCalls).toHaveLength(1);
		expect(execCalls[0]?.command).toBe("sh");
	});
});

// The kill script reads /proc, so this block runs on Linux only. CI runs on
// ubuntu-latest.
describe.skipIf(process.platform !== "linux")(
	"ClaudeCodeHarness.createSession stale bridge kill on a real /proc",
	() => {
		it("kills the stale bridge, and the kill script ends with exit code 0", async () => {
			// A stand-in for the old bridge, with the command line of a real one.
			const bridge = spawn(process.execPath, [
				"-e",
				"process.stdout.write('ready'); setInterval(() => {}, 1000);",
				"bridge.mjs",
				"--workdir",
				"/tmp/workspace",
			]);
			const bridgeSignal = new Promise<NodeJS.Signals | null>((resolve) => {
				bridge.once("exit", (_code, signal) => resolve(signal));
			});
			try {
				// "ready" comes after the exec, so /proc holds the bridge command line.
				await new Promise<void>((resolve) => {
					bridge.stdout.once("data", () => resolve());
				});
				const exitCodes: (number | null)[] = [];
				const { harness } = setup();

				await harness.createSession({
					...sessionInput(),
					sandbox: {
						...fakeSandbox(),
						// Runs the command on this machine, like the sandbox runs it.
						exec: async (command, args) => {
							const result = spawnSync(command, args, { encoding: "utf8" });
							exitCodes.push(result.status);
							return {
								exitCode: result.status ?? 1,
								stderr: result.stderr,
								stdout: result.stdout,
							};
						},
					},
				});

				// An old pattern also matches the script, so the shell kills itself and
				// gives no exit code. A bridge later in the loop then stays alive.
				expect(exitCodes).toEqual([0]);
				expect(await bridgeSignal).toBe("SIGTERM");
			} finally {
				bridge.kill("SIGKILL");
			}
		});
	},
);

describe("ClaudeCodeHarness.resumeSession", () => {
	it("parses the stored payload and passes resumeFrom", async () => {
		const { captured, harness } = setup();

		await harness.resumeSession(
			sessionInput(),
			{
				harness: "claude_code",
				payload: JSON.stringify(RESUME_STATE),
				pending: [],
			},
			{ bridgeDead: false, dropPausedTurn: false },
		);

		expect(captured.createOptions?.resumeFrom).toEqual(RESUME_STATE);
		expect(captured.createOptions?.sessionId).toBe("chat-1");
	});

	it("drops the bridge coordinates of a resume when the sandbox woke", async () => {
		const { captured, harness } = setup();
		const stored = {
			...RESUME_STATE,
			data: {
				bridge: { lastSeenEventId: 7, port: 8787, token: "bridge-token" },
				claudeSessionId: "claude-1",
				forkOnResume: false,
			},
		};

		await harness.resumeSession(
			sessionInput(),
			{ harness: "claude_code", payload: JSON.stringify(stored), pending: [] },
			{ bridgeDead: true, dropPausedTurn: false },
		);

		// The conversation id stays; only the dead attach target goes.
		expect(captured.createOptions?.resumeFrom).toEqual(RESUME_STATE);
	});

	it("resumes a suspended turn through continueFrom, not resumeFrom", async () => {
		const { captured, harness } = setup();
		execCalls.length = 0;

		await harness.resumeSession(
			sessionInput(),
			{
				harness: "claude_code",
				payload: JSON.stringify(CONTINUE_STATE),
				pending: [PENDING_COLOR_QUESTION],
			},
			{ bridgeDead: false, dropPausedTurn: false },
		);

		expect(captured.createOptions?.continueFrom).toEqual(CONTINUE_STATE);
		expect(captured.createOptions?.resumeFrom).toBeUndefined();
		// The live bridge waits on the paused call; a kill would lose it.
		expect(execCalls).toHaveLength(0);
	});

	it("resumes the thread between turns when the bridge of a suspended turn is lost", async () => {
		const { captured, harness } = setup();

		await harness.resumeSession(
			sessionInput(),
			{
				harness: "claude_code",
				payload: JSON.stringify(CONTINUE_STATE),
				pending: [PENDING_COLOR_QUESTION],
			},
			{ bridgeDead: false, dropPausedTurn: true },
		);

		// Same Claude conversation (`data`), no pending lists, no continueFrom.
		expect(captured.createOptions?.resumeFrom).toEqual({
			data: CONTINUE_STATE.data,
			harnessId: "claude-code",
			specificationVersion: "harness-v1",
			type: "resume-session",
		});
		expect(captured.createOptions?.continueFrom).toBeUndefined();
	});

	it("drops the dead bridge of a lost paused turn but keeps its conversation", async () => {
		const { captured, harness } = setup();
		execCalls.length = 0;
		const stored = {
			...CONTINUE_STATE,
			data: {
				bridge: { lastSeenEventId: 3, port: 8787, token: "bridge-token" },
				claudeSessionId: "claude-1",
			},
		};

		await harness.resumeSession(
			sessionInput(),
			{
				harness: "claude_code",
				payload: JSON.stringify(stored),
				pending: [PENDING_COLOR_QUESTION],
			},
			{ bridgeDead: true, dropPausedTurn: true },
		);

		expect(captured.createOptions?.resumeFrom?.data).toEqual({
			claudeSessionId: "claude-1",
		});
		// A wake can reuse a live sandbox whose old bridge still holds the port.
		expect(execCalls).toHaveLength(1);
	});

	it("drops the paused turn that a mid-turn detach nests in the resume state", async () => {
		const { captured, harness } = setup();

		await harness.resumeSession(
			sessionInput(),
			{
				harness: "claude_code",
				payload: JSON.stringify({
					...RESUME_STATE,
					continueFrom: CONTINUE_STATE,
				}),
				pending: [PENDING_COLOR_QUESTION],
			},
			{ bridgeDead: true, dropPausedTurn: true },
		);

		// The SDK refuses a new prompt while the nested turn is unfinished.
		expect(captured.createOptions?.resumeFrom).toEqual(RESUME_STATE);
		expect(captured.createOptions?.continueFrom).toBeUndefined();
	});

	it("refuses a new bridge for a stored state that names no Claude conversation", async () => {
		const { captured, harness } = setup();
		execCalls.length = 0;

		// Without the id, the adapter sends "continue", which can open the
		// conversation of another chat in the same work directory.
		await expect(
			harness.resumeSession(
				sessionInput(),
				{
					harness: "claude_code",
					payload: JSON.stringify({
						...RESUME_STATE,
						data: { forkOnResume: false },
					}),
					pending: [],
				},
				{ bridgeDead: true, dropPausedTurn: false },
			),
		).rejects.toThrow(/names no Claude conversation/);
		// The throw comes before the bridge kill and before a session start.
		expect(execCalls).toHaveLength(0);
		expect(captured.createCount).toBe(0);
	});

	it("throws HarnessResumeMismatchError for another harness payload", async () => {
		const { harness } = setup();

		await expect(
			harness.resumeSession(
				sessionInput(),
				{ harness: "opencode", payload: "{}", pending: [] },
				{ bridgeDead: false, dropPausedTurn: false },
			),
		).rejects.toBeInstanceOf(HarnessResumeMismatchError);
	});
});

describe("ClaudeCodeHarness.stream", () => {
	it("maps chunks to part events and reports usage and the context count at the end", async () => {
		const textChunk: UIMessageChunk = {
			delta: "hello",
			id: "t1",
			type: "text-delta",
		};
		const streamResult: ClaudeCodeStreamResult = {
			// The shape the bridge fork writes on its `finish` event.
			providerMetadata: Promise.resolve({
				"claude-code": {
					context: { compactAtTokens: 300_000, tokens: 251_000 },
					sessionId: "claude-1",
				},
			}),
			toUIMessageStream: () =>
				(async function* () {
					yield textChunk;
				})(),
			totalUsage: Promise.resolve(
				usage({
					inputTokenDetails: {
						cacheReadTokens: 7,
						cacheWriteTokens: 3,
						noCacheTokens: 90,
					},
					inputTokens: 100,
					outputTokenDetails: {
						reasoningTokens: 0,
						textTokens: 50,
					},
					outputTokens: 50,
					totalTokens: 150,
				}),
			),
		};
		const { harness } = setup(streamResult);
		const session = await harness.createSession(sessionInput());

		const events = [];
		for await (const event of harness.stream(session, {
			kind: "prompt",
			prompt: "hi",
			signal: new AbortController().signal,
		})) {
			events.push(event);
		}

		expect(events).toEqual([
			{ chunk: textChunk, type: "part" },
			{
				cacheReadTokens: 7,
				cacheWriteTokens: 3,
				context: { compactAtTokens: 300_000, tokens: 251_000 },
				inputTokens: 100,
				outputTokens: 50,
				type: "usage",
			},
		]);
	});

	it("emits a harness_error event with the real message after an error chunk", async () => {
		// The SDK stream calls onError with the real error and yields a chunk
		// with the safe text it returned; the event must carry the real one.
		const errorChunk: UIMessageChunk = {
			errorText: "An error occurred.",
			type: "error",
		};
		const { harness } = setup({
			toUIMessageStream: (options) =>
				(async function* () {
					options?.onError?.(new Error("model blew up"));
					yield errorChunk;
				})(),
			totalUsage: Promise.resolve(usage()),
			providerMetadata: Promise.resolve(undefined),
		});
		const session = await harness.createSession(sessionInput());

		const events = [];
		for await (const event of harness.stream(session, {
			kind: "prompt",
			prompt: "hi",
			signal: new AbortController().signal,
		})) {
			events.push(event);
		}

		expect(events).toEqual([
			{ chunk: errorChunk, type: "part" },
			{
				code: "harness_error",
				message: "model blew up",
				retryable: false,
				type: "error",
			},
			{
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				inputTokens: 0,
				outputTokens: 0,
				type: "usage",
			},
		]);
	});

	// Claude Code and the bridges put the HTTP status in the error text. The
	// runtime needs it, or every API error fails as "internal".
	it.each([
		[
			"API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.",
			529,
		],
		[
			"API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.",
			529,
		],
		[
			"API Error: Request rejected (429) · this may be a temporary capacity issue.",
			429,
		],
		["API Error: 402 Daily LLM spend cap reached", 402],
		["HTTP 401: Run token revoked", 401],
		["Claude Code reported an API error (HTTP 413)", 413],
		[
			"API Error: Claude's response exceeded the 32000 output token maximum.",
			undefined,
		],
		["claude-code bridge closed before the turn finished.", undefined],
	])("reads the status of %j as %s", async (message, statusCode) => {
		const errorChunk: UIMessageChunk = {
			errorText: "An error occurred.",
			type: "error",
		};
		const { harness } = setup({
			toUIMessageStream: (options) =>
				(async function* () {
					// The bridge sends the failure as a plain string, not an Error.
					options?.onError?.(message);
					yield errorChunk;
				})(),
			totalUsage: Promise.resolve(usage()),
			providerMetadata: Promise.resolve(undefined),
		});
		const session = await harness.createSession(sessionInput());

		const events = [];
		for await (const event of harness.stream(session, {
			kind: "prompt",
			prompt: "hi",
			signal: new AbortController().signal,
		})) {
			events.push(event);
		}

		const error = events.find((event) => event.type === "error");
		expect(error?.type === "error" && error.statusCode).toBe(statusCode);
	});

	it("maps a continue input to one tool result and one approval response", async () => {
		const { captured, harness } = setup();
		const session = await harness.createSession(sessionInput());

		const events = [];
		for await (const event of harness.stream(session, {
			approvals: [{ approvalId: "appr-1", approved: true }],
			kind: "continue",
			signal: new AbortController().signal,
			toolResults: [
				{
					answers: { "question-1": { optionIds: ["option-2"] } },
					partial: false,
					tool: "askUserQuestions",
					toolCallId: "call-1",
				},
			],
		})) {
			events.push(event);
		}

		expect(captured.continueOptions?.toolResultContinuations).toEqual([
			{
				output: {
					type: "json",
					value: {
						action: "answered",
						answers: { "question-1": { optionIds: ["option-2"] } },
					},
				},
				toolCallId: "call-1",
				toolName: "askUserQuestions",
				type: "tool-result",
			},
		]);
		expect(captured.continueOptions?.toolApprovalContinuations).toEqual([
			{ approvalId: "appr-1", approved: true, type: "tool-approval-response" },
		]);
		// The tail still reports usage, same as the prompt path.
		expect(events.at(-1)).toEqual({
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			type: "usage",
		});
	});

	it("marks a partial answer as partially-answered", async () => {
		const { captured, harness } = setup();
		const session = await harness.createSession(sessionInput());

		const events = [];
		for await (const event of harness.stream(session, {
			approvals: [],
			kind: "continue",
			signal: new AbortController().signal,
			toolResults: [
				{
					answers: { "question-1": { optionIds: ["option-2"] } },
					partial: true,
					tool: "askUserQuestions",
					toolCallId: "call-1",
				},
			],
		})) {
			events.push(event);
		}

		expect(
			captured.continueOptions?.toolResultContinuations?.[0]?.output,
		).toEqual({
			type: "json",
			value: {
				action: "partially-answered",
				answers: { "question-1": { optionIds: ["option-2"] } },
			},
		});
	});

	it("maps ask_user and present_plan answers to their JSON tool results", async () => {
		const { captured, harness } = setup();
		const session = await harness.createSession(sessionInput());
		const output = {
			answers: [
				{
					action: "answered" as const,
					files: [
						{
							filename: "logo.png",
							mediaType: "image/png",
							path: "public/uploads/0d1f2a3b-logo.png",
							url: "https://assets.test/uploads/u/0d1f2a3b-9c/logo.png",
						},
					],
					question: "Which style?",
					questionId: "question-0",
					selected: [{ id: "zellige", label: "Warm and crafted" }],
					text: "",
				},
			],
		};

		for await (const _event of harness.stream(session, {
			approvals: [],
			kind: "continue",
			signal: new AbortController().signal,
			toolResults: [
				{ output, tool: "ask_user", toolCallId: "call-7" },
				{
					output: { feedback: "Add a stock page" },
					tool: "present_plan",
					toolCallId: "call-plan",
				},
			],
		})) {
			// Drain the stream; only the continue options are under test.
		}

		expect(captured.continueOptions?.toolResultContinuations).toEqual([
			{
				output: { type: "json", value: output },
				toolCallId: "call-7",
				toolName: "ask_user",
				type: "tool-result",
			},
			{
				output: { type: "json", value: { feedback: "Add a stock page" } },
				toolCallId: "call-plan",
				toolName: "present_plan",
				type: "tool-result",
			},
		]);
	});
});

describe("ClaudeCodeHarness.suspendTurn", () => {
	it("maps a pending askUserQuestions result to a question interaction", async () => {
		const { harness, session: innerSession } = setup();
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.harness).toBe("claude_code");
		expect(JSON.parse(state.payload)).toEqual(CONTINUE_STATE);
		expect(state.pending).toEqual([
			{
				kind: "question",
				questions: [
					{
						id: "question-1",
						kind: "single-choice",
						options: [
							{ id: "option-1", label: "Blue" },
							{ id: "option-2", label: "Green" },
						],
						question: "Which color?",
					},
				],
				tool: "askUserQuestions",
				toolCallId: "call-1",
			},
		]);
		expect(innerSession.suspendTurn).toHaveBeenCalledOnce();
	});

	it("maps a question without options to an empty option list", async () => {
		const { harness, session: innerSession } = setup();
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: [
				{
					input: JSON.stringify({
						allowPartialAnswers: false,
						questions: [{ id: "question-2", question: "Any notes?" }],
					}),
					toolCallId: "call-2",
					toolName: "askUserQuestions",
				},
			],
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.pending).toEqual([
			{
				kind: "question",
				questions: [
					{
						id: "question-2",
						kind: "single-choice",
						options: [],
						question: "Any notes?",
					},
				],
				tool: "askUserQuestions",
				toolCallId: "call-2",
			},
		]);
	});

	it("maps a pending ask_user call and cuts it to the card limits", async () => {
		const { harness, session: innerSession } = setup();
		const longLabel = "L".repeat(150);
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: [
				{
					input: JSON.stringify({
						questions: [
							{
								helper: "  ",
								kind: "single-choice",
								options: [
									{ id: "zellige", label: longLabel, worldId: "zellige" },
									{ id: "zellige", label: "Twin id" },
									{ id: "", description: "No id", label: "Empty id" },
									{ id: "d", label: "D", recommended: true },
									{ id: "e", label: "E", recommended: false },
									{ id: "f", label: "F" },
									{ id: "g", label: "Seventh" },
								],
								question: "Which style?",
							},
							{ maxFiles: 9, question: "Your logo?", kind: "attachments" },
							{ question: "   " },
							{ kind: "multi-select", question: "Which pages?" },
						],
					}),
					toolCallId: "call-7",
					toolName: "ask_user",
				},
			],
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.pending).toEqual([
			{
				kind: "question",
				questions: [
					{
						id: "question-0",
						kind: "single-choice",
						options: [
							{ id: "zellige", label: "L".repeat(120), worldId: "zellige" },
							{ id: "option-1", label: "Twin id" },
							{ description: "No id", id: "option-2", label: "Empty id" },
							// Only the advised option keeps the flag; the tray shows a badge.
							{ id: "d", label: "D", recommended: true },
							{ id: "e", label: "E" },
							{ id: "f", label: "F" },
						],
						question: "Which style?",
					},
					{
						id: "question-1",
						kind: "attachments",
						maxFiles: 6,
						options: [],
						question: "Your logo?",
					},
					// A choice without options becomes a typed answer.
					{
						id: "question-3",
						kind: "free-text",
						options: [],
						question: "Which pages?",
					},
				],
				tool: "ask_user",
				toolCallId: "call-7",
			},
		]);
	});

	it("gives an ask_user call without a valid question one empty free-text card", async () => {
		const warn = vi.fn();
		const { harness, session: innerSession } = setup(undefined, { warn });
		const inputs = [
			JSON.stringify({ questions: "not a list" }),
			"{not json",
			JSON.stringify({ questions: [] }),
			JSON.stringify({ questions: [{ question: "   " }] }),
		];
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: inputs.map((input, index) => ({
				input,
				toolCallId: `call-${index}`,
				toolName: "ask_user",
			})),
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		// The paused calls still need a tool result, so each gets a card.
		expect(state.pending).toEqual(
			inputs.map((_input, index) => ({
				kind: "question",
				questions: [
					{ id: "question-0", kind: "free-text", options: [], question: "" },
				],
				tool: "ask_user",
				toolCallId: `call-${index}`,
			})),
		);
		expect(warn).toHaveBeenCalledTimes(4);
	});

	it("maps a pending present_plan call to a plan card cut to the card limits", async () => {
		const { harness, session: innerSession } = setup();
		const fullSections = Array.from({ length: 11 }, (_unused, index) => ({
			items: Array.from({ length: 14 }, (_item, item) => `Item ${item}`),
			title: `Section ${index}`,
		}));
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: [
				{
					input: JSON.stringify({
						assumptions: [
							"  ",
							"A".repeat(400),
							...Array.from({ length: 12 }, (_unused, n) => `Choice ${n}`),
						],
						sections: [
							{
								items: ["Owner", "  ", "I".repeat(350)],
								title: "T".repeat(100),
							},
							{ items: [], title: "No items" },
							{ items: ["No title"], title: "  " },
							...fullSections,
						],
						summary: "S".repeat(900),
						title: ` ${"N".repeat(130)} `,
					}),
					toolCallId: "call-plan",
					toolName: "present_plan",
				},
			],
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		const card = state.pending[0];
		if (card?.kind !== "plan") {
			throw new Error("expected a plan card");
		}
		expect(card.toolCallId).toBe("call-plan");
		expect(card.plan.title).toBe("N".repeat(120));
		expect(card.plan.summary).toBe("S".repeat(800));
		expect(card.plan.sections[0]).toEqual({
			items: ["Owner", "I".repeat(300)],
			title: "T".repeat(80),
		});
		// Empty sections drop before the cut, so 10 sections with content stay.
		expect(card.plan.sections.map((section) => section.title)).toEqual([
			"T".repeat(80),
			...fullSections.slice(0, 9).map((section) => section.title),
		]);
		expect(card.plan.sections[1]?.items).toHaveLength(12);
		expect(card.plan.assumptions).toHaveLength(10);
		expect(card.plan.assumptions[0]).toBe("A".repeat(300));
	});

	it("gives a present_plan call with a bad input one empty plan card", async () => {
		const warn = vi.fn();
		const { harness, session: innerSession } = setup(undefined, { warn });
		const inputs = ["{not json", JSON.stringify({ sections: "not a list" })];
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: inputs.map((input, index) => ({
				input,
				toolCallId: `call-${index}`,
				toolName: "present_plan",
			})),
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		// The paused call still needs a tool result, so each gets a card.
		expect(state.pending).toEqual(
			inputs.map((_input, index) => ({
				kind: "plan",
				plan: { assumptions: [], sections: [], summary: "", title: "" },
				toolCallId: `call-${index}`,
			})),
		);
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("maps a pending request_secret call, normalizes names, and drops reserved or invalid names", async () => {
		const { harness, session: innerSession } = setup();
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: [
				{
					input: JSON.stringify({
						secrets: [
							{
								helper: "  From Resend dashboard  ",
								label: "Resend API key",
								name: "resend_api_key",
							},
							{ name: "RESEND_API_KEY" },
							{ name: "SUPABASE_SERVICE_ROLE_KEY" },
							{ name: "WANDIT_AI_API_KEY" },
							{ name: "bad-name!" },
						],
						title: "Connect email",
					}),
					toolCallId: "call-secret",
					toolName: "request_secret",
				},
			],
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.pending).toEqual([
			{
				kind: "secret_request",
				secrets: [
					{
						helper: "From Resend dashboard",
						label: "Resend API key",
						name: "RESEND_API_KEY",
					},
				],
				title: "Connect email",
				toolCallId: "call-secret",
			},
		]);
	});

	it("maps a pending host-tool call to an approval interaction", async () => {
		const { harness, session: innerSession } = setup();
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolApprovals: [
				{
					approvalId: "appr-1",
					input: '{"command":"deploy"}',
					kind: "custom" as const,
					toolCallId: "call-9",
					toolName: "request_network_host",
				},
			],
			pendingToolResults: [],
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.pending).toEqual([
			{
				approvalId: "appr-1",
				input: '{"command":"deploy"}',
				kind: "approval",
				toolCallId: "call-9",
				toolName: "request_network_host",
			},
		]);
	});

	it("gives a malformed askUserQuestions call one fallback card without throwing", async () => {
		const warn = vi.fn();
		const { harness, session: innerSession } = setup(undefined, { warn });
		const inputs = ["{not json", JSON.stringify({ questions: "bad" })];
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: inputs.map((input, index) => ({
				input,
				toolCallId: `call-q-${index}`,
				toolName: "askUserQuestions",
			})),
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.pending).toEqual(
			inputs.map((_input, index) => ({
				kind: "question",
				questions: [
					{ id: "question-0", kind: "free-text", options: [], question: "" },
				],
				tool: "askUserQuestions",
				toolCallId: `call-q-${index}`,
			})),
		);
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("deletes the live session in finally even when suspendTurn throws", async () => {
		const { harness, session: innerSession } = setup();
		innerSession.suspendTurn = vi.fn(async () => {
			throw new Error("suspend failed");
		});
		const session = await harness.createSession(sessionInput());

		await expect(harness.suspendTurn(session)).rejects.toThrow(
			"suspend failed",
		);
		await expect(harness.hasUnfinishedTurn(session)).rejects.toThrow(
			"Unknown harness session",
		);
	});

	it("warns and skips a pending result of another tool", async () => {
		const warn = vi.fn();
		const { harness, session: innerSession } = setup(undefined, { warn });
		innerSession.suspendTurn = vi.fn(async () => ({
			...CONTINUE_STATE,
			pendingToolResults: [
				{ input: "{}", toolCallId: "call-2", toolName: "other" },
			],
		}));
		const session = await harness.createSession(sessionInput());

		const state = await harness.suspendTurn(session);

		expect(state.pending).toEqual([]);
		expect(warn).toHaveBeenCalledOnce();
	});
});

describe("ClaudeCodeHarness.detach", () => {
	it("returns the serialized resume state envelope", async () => {
		const { harness, session: innerSession } = setup();
		const session = await harness.createSession(sessionInput());

		const state = await harness.detach(session);

		expect(state.harness).toBe("claude_code");
		expect(JSON.parse(state.payload)).toEqual(RESUME_STATE);
		expect(state.pending).toEqual([]);
		expect(innerSession.detach).toHaveBeenCalledOnce();
	});

	it("maps the unfinished turn of a mid-turn detach to pending cards", async () => {
		const { harness, session: innerSession } = setup();
		// The SDK nests the suspended turn inside the resume state when the
		// session detaches before the turn ends.
		const state: HarnessAgentResumeSessionState = {
			...RESUME_STATE,
			continueFrom: CONTINUE_STATE,
		};
		innerSession.detach = vi.fn(async () => state);
		const session = await harness.createSession(sessionInput());

		const resume = await harness.detach(session);

		expect(JSON.parse(resume.payload)).toEqual(state);
		expect(resume.pending).toEqual([
			{
				kind: "question",
				questions: [
					{
						id: "question-1",
						kind: "single-choice",
						options: [
							{ id: "option-1", label: "Blue" },
							{ id: "option-2", label: "Green" },
						],
						question: "Which color?",
					},
				],
				tool: "askUserQuestions",
				toolCallId: "call-1",
			},
		]);
	});
});

describe("ClaudeCodeHarness keep-alive (harness host)", () => {
	/** One finished turn on a kept-alive harness; answers the stored state. */
	async function finishOneTurn(
		options: Parameters<typeof setup>[2] = {},
	): Promise<
		ReturnType<typeof setup> & {
			stored: Awaited<ReturnType<ClaudeCodeHarness["detach"]>>;
		}
	> {
		const world = setup(
			undefined,
			{ warn: vi.fn() },
			{
				keepAlive: true,
				...options,
			},
		);
		const session = await world.harness.createSession(sessionInput());
		const stored = await world.harness.detach(session);
		return { ...world, stored };
	}

	const LIVE = { bridgeDead: false, dropPausedTurn: false };

	it("attaches a finished session again and gives it to the next turn of the chat", async () => {
		const { captured, harness, stored } = await finishOneTurn();
		// The start and the background re-attach.
		expect(captured.createCount).toBe(2);

		const session = await harness.resumeSession(sessionInput(), stored, LIVE);
		const events = [];
		for await (const event of harness.stream(session, {
			kind: "prompt",
			prompt: "make it blue",
			signal: new AbortController().signal,
		})) {
			events.push(event);
		}

		// No third attach: the kept session serves the turn.
		expect(captured.createCount).toBe(2);
		expect(events.at(-1)?.type).toBe("usage");
	});

	it("resumes from the stored state when another path wrote a newer one", async () => {
		const { captured, harness, session: inner, stored } = await finishOneTurn();
		// A Trigger turn ran in between and stored its own state.
		const newer = {
			...stored,
			payload: JSON.stringify({
				...RESUME_STATE,
				data: { claudeSessionId: "claude-2" },
			}),
		};

		await harness.resumeSession(sessionInput(), newer, LIVE);

		expect(captured.createCount).toBe(3);
		// The kept socket closes; its bridge stays for the stored state.
		expect(inner.detach).toHaveBeenCalledTimes(2);
	});

	it.each<{
		reason: string;
		input: HarnessSessionInput;
		options: typeof LIVE;
	}>([
		{
			reason: "the sandbox woke",
			input: sessionInput(),
			options: { bridgeDead: true, dropPausedTurn: false },
		},
		// The kept session keeps the built-in tools of a build session.
		{
			reason: "the turn switches mode",
			input: { ...sessionInput(), mode: "plan" },
			options: LIVE,
		},
		// The kept session keeps the CLI env and the tools of a Claude model.
		{
			reason: "the turn switches to a Paper model",
			input: {
				...sessionInput(),
				model: "paperinstruments/ultramarine-1-flash",
			},
			options: LIVE,
		},
		// A raw policy push deletes the run-token rule that the kept session added.
		{
			reason: "the turn start replaced the network policy",
			input: {
				...sessionInput(),
				sandbox: { ...fakeSandbox(), networkPolicyReplaced: true },
			},
			options: LIVE,
		},
		// A restore, a wake, or a publish pushed a new policy between the turns.
		{
			reason: "another process replaced the network policy between the turns",
			input: {
				...sessionInput(),
				sandbox: { ...fakeSandbox(), networkPolicyHash: "policy-2" },
			},
			options: LIVE,
		},
	])("resumes from the stored state when $reason", async ({
		input,
		options,
	}) => {
		const { captured, harness, stored } = await finishOneTurn();

		await harness.resumeSession(input, stored, options);

		expect(captured.createCount).toBe(3);
	});

	it("drops the kept session in a new token epoch", async () => {
		let now = 0;
		const { captured, harness, stored } = await finishOneTurn({
			now: () => now,
		});
		now = 30 * 60_000;

		await harness.resumeSession(sessionInput(), stored, LIVE);

		expect(captured.createCount).toBe(3);
	});

	it("resumes from the stored state once with bridgeDead when the kept bridge is gone", async () => {
		const storedWithBridge: HarnessAgentResumeSessionState = {
			...RESUME_STATE,
			data: {
				bridge: { lastSeenEventId: 2, port: 8787, token: "dead-token" },
				claudeSessionId: "claude-1",
				forkOnResume: false,
			},
		};
		const world = setup(
			undefined,
			{ warn: vi.fn() },
			{
				keepAlive: true,
				streamErrorOnce: new Error("SandboxChannel: cannot send start"),
			},
		);
		world.session.detach = vi.fn(async () => storedWithBridge);
		const first = await world.harness.createSession(sessionInput());
		const stored = await world.harness.detach(first);
		execCalls.length = 0;

		const session = await world.harness.resumeSession(
			sessionInput(),
			stored,
			LIVE,
		);

		for await (const _event of world.harness.stream(session, {
			kind: "prompt",
			prompt: "hey",
			signal: new AbortController().signal,
		})) {
			// Drain the turn.
		}

		expect(world.captured.createCount).toBe(3);
		// Fallback must treat the bridge as dead: strip bridge coords and kill stale bridge.
		expect(world.captured.createOptions?.resumeFrom?.data).toEqual({
			claudeSessionId: "claude-1",
			forkOnResume: false,
		});
		expect(execCalls).toHaveLength(1);
	});

	it("evicts the oldest kept session once the LRU cap is reached", async () => {
		const {
			captured,
			harness,
			session: inner,
		} = setup(undefined, { warn: vi.fn() }, { keepAlive: true });
		const storedByChat = new Map<
			string,
			Awaited<ReturnType<ClaudeCodeHarness["detach"]>>
		>();

		for (let i = 0; i <= MAX_KEPT_SESSIONS; i++) {
			const chatId = `chat-${i}`;
			const sandbox = { ...fakeSandbox(), providerSandboxId: `sbx-${i}` };
			const created = await harness.createSession({
				...sessionInput(),
				chatId,
				sandbox,
			});
			const stored = await harness.detach(created);
			storedByChat.set(chatId, stored);
		}

		// One extra detach happened for evicting chat-0 when chat-64 was kept.
		expect(inner.detach).toHaveBeenCalledTimes(MAX_KEPT_SESSIONS + 2);
		const countBeforeResume = captured.createCount;

		// chat-1 is still kept (reused with no new createSession call).
		const stored1 = storedByChat.get("chat-1");
		if (stored1 === undefined) {
			throw new Error("missing stored state for chat-1");
		}
		await harness.resumeSession(
			{
				...sessionInput(),
				chatId: "chat-1",
				sandbox: { ...fakeSandbox(), providerSandboxId: "sbx-1" },
			},
			stored1,
			LIVE,
		);
		expect(captured.createCount).toBe(countBeforeResume);

		// chat-0 was evicted, so resuming it falls back to stored-state resume.
		const stored0 = storedByChat.get("chat-0");
		if (stored0 === undefined) {
			throw new Error("missing stored state for chat-0");
		}
		await harness.resumeSession(
			{
				...sessionInput(),
				chatId: "chat-0",
				sandbox: { ...fakeSandbox(), providerSandboxId: "sbx-0" },
			},
			stored0,
			LIVE,
		);
		expect(captured.createCount).toBe(countBeforeResume + 1);
	});

	it("does not keep a session whose turn is still unfinished", async () => {
		const world = setup(undefined, undefined, { keepAlive: true });
		world.session.detach = vi.fn(async () => ({
			...RESUME_STATE,
			continueFrom: CONTINUE_STATE,
		}));
		const session = await world.harness.createSession(sessionInput());

		await world.harness.detach(session);

		expect(world.captured.createCount).toBe(1);
	});

	it("closes kept sessions after 20 idle minutes", async () => {
		let now = 0;
		const {
			captured,
			harness,
			session: inner,
			stored,
		} = await finishOneTurn({
			now: () => now,
		});
		now = 20 * 60_000;

		await harness.dropIdleKept();
		await harness.resumeSession(sessionInput(), stored, LIVE);

		expect(inner.detach).toHaveBeenCalledTimes(2);
		expect(captured.createCount).toBe(3);
	});

	// A kept socket of a draining host takes the bridge stream from the new instance.
	it("closes the kept sessions on a drain and keeps no session after it", async () => {
		const { captured, harness, session: inner, stored } = await finishOneTurn();

		await harness.closeKeptSessions();
		const session = await harness.resumeSession(sessionInput(), stored, LIVE);
		await harness.detach(session);

		expect(inner.detach).toHaveBeenCalledTimes(3);
		// The start, the keep, and the stored-state resume; no keep after the drain.
		expect(captured.createCount).toBe(3);
	});
});

describe("ClaudeCodeHarness template snapshot support", () => {
	const RECIPE: HarnessV1Bootstrap = {
		bootstrapDir: ".harness-bootstrap/claude-code",
		commands: [{ command: "pnpm install --frozen-lockfile" }],
		files: [
			{
				content: '{"@anthropic-ai/claude-code":"2.1.245"}',
				path: "package.json",
			},
		],
		harnessId: "claude-code",
	};

	function harnessWith(recipe: HarnessV1Bootstrap) {
		const prepared: Parameters<typeof prepareSandboxForHarness>[0][] = [];
		const adapter: HarnessAgentAdapter = {
			// SAFETY: the harness reads only `getBootstrap` off this adapter, and
			// the prepare fake below only records it.
			...({} as HarnessAgentAdapter),
			getBootstrap: async () => recipe,
		};
		const harness = new ClaudeCodeHarness({
			claudeFactory: () => adapter,
			prepareFactory: async (options) => {
				prepared.push(options);
				return { recipeIdentities: {}, skippedHarnessIds: [] };
			},
		});
		return { adapter, harness, prepared };
	}

	it("bootstrapKey is stable for one recipe and changes with the pinned version", async () => {
		const key = await harnessWith(RECIPE).harness.bootstrapKey();
		const bumped = await harnessWith({
			...RECIPE,
			files: [
				{
					content: '{"@anthropic-ai/claude-code":"2.1.281"}',
					path: "package.json",
				},
			],
		}).harness.bootstrapKey();

		expect(await harnessWith(RECIPE).harness.bootstrapKey()).toBe(key);
		expect(key).toMatch(/^[0-9a-f]{64}$/);
		expect(bumped).not.toBe(key);
	});

	it("prepareSandbox installs the adapter in the work dir of the sandbox session", async () => {
		const { adapter, harness, prepared } = harnessWith(RECIPE);

		await harness.prepareSandbox(fakeSandbox());

		expect(prepared).toEqual([
			{
				harnesses: [adapter],
				sandboxConfig: { workDir: HARNESS_WORK_DIR },
				session: FAKE_SANDBOX_SESSION,
			},
		]);
	});
});
