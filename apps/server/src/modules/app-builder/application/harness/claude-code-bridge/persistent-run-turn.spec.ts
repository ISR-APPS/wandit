import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const FORK_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"persistent-run-turn.mjs",
);
const FORK_SOURCE = readFileSync(FORK_PATH, "utf8");

type QueryMessage = {
	is_error?: boolean;
	result?: string;
	session_id?: string;
	subtype?: string;
	type: string;
};

type EmittedEvent = {
	toolCallId?: string;
	toolName?: string;
	type: string;
};

type ToolHandler = (
	toolInput: Record<string, string>,
	extra: { _meta?: Record<string, string> },
) => Promise<{ content: { text: string; type: string }[]; isError?: boolean }>;

type MockQuery = {
	getContextUsage?: () => Promise<{
		autoCompactThreshold: number;
		totalTokens: number;
	}>;
	nextMessage: () => Promise<IteratorResult<QueryMessage>>;
	returnCalled: boolean;
};

type CapturedQueryCall = {
	options: {
		abortSignal: AbortSignal;
		canUseTool?: (
			toolName: string,
			toolInput: Record<string, string>,
			opts: { toolUseID: string },
		) => Promise<{ behavior: string; message?: string }>;
		resume?: string;
	};
	prompt: AsyncIterable<{ type: string }>;
};

type StartArg = {
	prompt: string;
	resumeSessionId?: string;
	tools?: {
		description?: string;
		inputSchema: Record<string, string>;
		name: string;
	}[];
};

type TurnArg = {
	abortSignal: AbortSignal;
	emit: (event: EmittedEvent) => void;
	emitError: (payload: { error: string | Error; message: string }) => void;
	emitWarning: (warning: string) => void;
	experimental_userMessages: AsyncIterable<{ reject: (error: Error) => void }>;
	firstTurn: boolean;
	requestToolApproval: (
		approvalId: string,
	) => Promise<{ approved: boolean; reason?: string }>;
	requestToolResult: (
		request: string,
	) => Promise<{ isError?: boolean; output?: string }>;
};

type BridgeHarnessEnv = {
	createInputQueue: () => {
		close: () => void;
		iterable: AsyncIterable<{ type: string }>;
		push: (message: { type: string }) => void;
	};
	permissionTurn: () => {
		requestToolApproval: (
			approvalId: string,
		) => Promise<{ approved: boolean; reason?: string }>;
		requestToolResult: (
			request: string,
		) => Promise<{ isError?: boolean; output?: string }>;
	} | null;
	queryCalls: CapturedQueryCall[];
	registeredTools: Map<string, ToolHandler>;
	runTurn: (start: StartArg, turn: TurnArg) => Promise<void>;
	stderrLines: string[];
};

/** Loads `persistent-run-turn.mjs` in an isolated VM context with fake bundle helpers. */
function loadFork(queryFactory: () => MockQuery): BridgeHarnessEnv {
	const queryCalls: CapturedQueryCall[] = [];
	const registeredTools = new Map<string, ToolHandler>();
	const stderrLines: string[] = [];
	let capturedPermissionTurn: {
		requestToolApproval: (
			approvalId: string,
		) => Promise<{ approved: boolean; reason?: string }>;
		requestToolResult: (
			request: string,
		) => Promise<{ isError?: boolean; output?: string }>;
	} | null = null;
	let uuidSeq = 0;

	class FakeMcpServer {
		registerTool(
			name: string,
			_meta: { description: string; inputSchema: Record<string, string> },
			handler: ToolHandler,
		) {
			registeredTools.set(name, handler);
		}
	}

	const context: {
		AbortController: typeof AbortController;
		Error: typeof Error;
		JSON: typeof JSON;
		Promise: typeof Promise;
		Symbol: typeof Symbol;
		addUsage: (
			a: { inputTokens: number } | undefined,
			b: { inputTokens: number },
		) => { inputTokens: number };
		claudeSdk: {
			query: (args: CapturedQueryCall) => {
				[Symbol.asyncIterator]: () => {
					next: () => Promise<IteratorResult<QueryMessage>>;
				};
				getContextUsage?: () => Promise<{
					autoCompactThreshold: number;
					totalTokens: number;
				}>;
				return: () => Promise<IteratorResult<undefined>>;
			};
		};
		clearTimeout: typeof clearTimeout;
		createClaudeCodeSystemPrompt: (text: string | undefined) => string;
		createClaudeStreamEventState: () => {
			approvalRequestedToolUseIds: Set<string>;
			nativeToolCallNames: Map<string, string>;
			observedTerminalError?: string;
			stepOpen: boolean;
		};
		createCompactionLatch: (emit: (event: EmittedEvent) => void) => {
			onBoundary: () => void;
			onSummary: () => void;
		};
		createEmitStreamEvent: (opts: {
			emit: (event: EmittedEvent) => void;
		}) => (msg: QueryMessage) => void;
		createInputQueue?: BridgeHarnessEnv["createInputQueue"];
		createPermissionOptions: (opts: {
			turn: NonNullable<ReturnType<BridgeHarnessEnv["permissionTurn"]>>;
		}) => {
			canUseTool: (
				toolName: string,
				toolInput: Record<string, string>,
				callOpts: { toolUseID: string },
			) => Promise<{ behavior: string; message?: string }>;
		};
		createQuestionPreToolUseHook: () => () => Promise<Record<string, never>>;
		defaultUsage: () => { inputTokens: number };
		emitFinishStep: () => void;
		finishApprovalStep: () => void;
		jsonSchemaToZodObject: (
			schema: Record<string, string>,
		) => Record<string, string>;
		lastClaudeSessionId: string | undefined;
		mapUsage: () => undefined;
		mcpModule: { McpServer: typeof FakeMcpServer };
		procEnv2: Record<string, string>;
		process: { stderr: { write: (line: string) => void } };
		randomUUID3: () => string;
		resolveInactiveNativeTools: () => string[];
		resolveNativeTools: () => undefined;
		runTurn?: BridgeHarnessEnv["runTurn"];
		setTimeout: typeof setTimeout;
		toClaudeSkillsOption: () => undefined;
		toCommonName: (name: string) => string;
		workdir: string;
	} = {
		AbortController,
		Error,
		JSON,
		Promise,
		Symbol,
		addUsage: (_a, b) => b,
		claudeSdk: {
			query: (args) => {
				queryCalls.push(args);
				const mock = queryFactory();
				return {
					[Symbol.asyncIterator]: () => ({
						next: () => mock.nextMessage(),
					}),
					...(mock.getContextUsage
						? { getContextUsage: mock.getContextUsage }
						: {}),
					return: async () => {
						mock.returnCalled = true;
						return { done: true, value: undefined };
					},
				};
			},
		},
		clearTimeout,
		createClaudeCodeSystemPrompt: (text) => text ?? "",
		createClaudeStreamEventState: () => ({
			approvalRequestedToolUseIds: new Set<string>(),
			nativeToolCallNames: new Map<string, string>(),
			stepOpen: false,
		}),
		createCompactionLatch: () => ({
			onBoundary: () => {},
			onSummary: () => {},
		}),
		createEmitStreamEvent:
			({ emit }) =>
			(msg) => {
				if (msg.type === "delta") {
					emit({ type: "text-delta" });
				}
			},
		createPermissionOptions: ({ turn }) => {
			capturedPermissionTurn = turn;
			return {
				canUseTool: async () => ({ behavior: "allow" }),
			};
		},
		createQuestionPreToolUseHook: () => async () => ({}),
		defaultUsage: () => ({ inputTokens: 0 }),
		emitFinishStep: () => {},
		finishApprovalStep: () => {},
		jsonSchemaToZodObject: (schema) => schema,
		lastClaudeSessionId: undefined,
		mapUsage: () => undefined,
		mcpModule: { McpServer: FakeMcpServer },
		procEnv2: {},
		process: {
			stderr: {
				write: (line) => {
					stderrLines.push(line);
				},
			},
		},
		randomUUID3: () => `uuid-${++uuidSeq}`,
		resolveInactiveNativeTools: () => [],
		resolveNativeTools: () => undefined,
		setTimeout,
		toClaudeSkillsOption: () => undefined,
		toCommonName: (name) => name,
		workdir: "/tmp/workspace",
	};

	runInNewContext(FORK_SOURCE, context, { filename: FORK_PATH });

	if (context.runTurn === undefined || context.createInputQueue === undefined) {
		throw new Error("persistent-run-turn.mjs did not define expected helpers");
	}
	return {
		createInputQueue: context.createInputQueue,
		permissionTurn: () => capturedPermissionTurn,
		queryCalls,
		registeredTools,
		runTurn: context.runTurn,
		stderrLines,
	};
}

function makeTurn(overrides: Partial<TurnArg> = {}) {
	const events: EmittedEvent[] = [];
	const errors: { error: string | Error; message: string }[] = [];
	const abortController = new AbortController();
	const turn: TurnArg = {
		abortSignal: abortController.signal,
		emit: (event) => {
			events.push(event);
		},
		emitError: (payload) => {
			errors.push(payload);
		},
		emitWarning: () => {},
		experimental_userMessages: (async function* () {})(),
		firstTurn: true,
		requestToolApproval: async () => ({ approved: true }),
		requestToolResult: async () => ({ isError: false, output: "ok" }),
		...overrides,
	};
	return { abortController, errors, events, turn };
}

function scriptedQuery(
	messages: (QueryMessage | "done")[],
	extra: Pick<MockQuery, "getContextUsage"> = {},
): MockQuery {
	let index = 0;
	return {
		...extra,
		nextMessage: async () => {
			const item = messages[index++];
			if (item === undefined || item === "done") {
				return { done: true, value: undefined };
			}
			return { done: false, value: item };
		},
		returnCalled: false,
	};
}

describe("persistent-run-turn", () => {
	it("auto-reopens an idle-dead CLI subprocess once before emitting any event", async () => {
		let queryCount = 0;
		const env = loadFork(() => {
			queryCount += 1;
			if (queryCount === 1) {
				return scriptedQuery([
					{
						result: "ok-1",
						session_id: "sess-1",
						subtype: "success",
						type: "result",
					},
					// Subprocess died while idle before Turn 2 emits anything.
					"done",
				]);
			}
			return scriptedQuery([
				{
					result: "ok-2",
					session_id: "sess-1",
					subtype: "success",
					type: "result",
				},
			]);
		});

		const turn1 = makeTurn({ firstTurn: true });
		await env.runTurn({ prompt: "first" }, turn1.turn);
		expect(turn1.errors).toEqual([]);
		expect(turn1.events.at(-1)?.type).toBe("finish");

		const turn2 = makeTurn({ firstTurn: false });
		await env.runTurn({ prompt: "second" }, turn2.turn);

		expect(queryCount).toBe(2);
		expect(env.queryCalls[1]?.options.resume).toBe("sess-1");
		expect(turn2.errors).toEqual([]);
		expect(turn2.events.at(-1)?.type).toBe("finish");
	});

	it("fails without infinite reopen when the reopened query also ends immediately", async () => {
		let queryCount = 0;
		const env = loadFork(() => {
			queryCount += 1;
			if (queryCount === 1) {
				return scriptedQuery([
					{
						result: "ok-1",
						session_id: "sess-1",
						subtype: "success",
						type: "result",
					},
					"done",
				]);
			}
			return scriptedQuery(["done"]);
		});

		const turn1 = makeTurn({ firstTurn: true });
		await env.runTurn({ prompt: "first" }, turn1.turn);

		const turn2 = makeTurn({ firstTurn: false });
		await env.runTurn({ prompt: "second" }, turn2.turn);

		expect(queryCount).toBe(2);
		expect(turn2.errors).toHaveLength(1);
	});

	it("prevents a late Turn 1 MCP tool callback from emitting tool-result into Turn 2", async () => {
		let resolveTurn1Tool:
			| ((value: { isError?: boolean; output?: string }) => void)
			| undefined;
		let finishTurn2: (() => void) | undefined;
		let releaseTurn1Result: (() => void) | undefined;
		let turn1ToolPromise:
			| Promise<{
					content: { text: string; type: string }[];
					isError?: boolean;
			  }>
			| undefined;
		let invokedTool = false;
		let qStep = 0;

		const isoEnv = loadFork(() => ({
			nextMessage: async () => {
				qStep += 1;
				if (qStep === 1) {
					const handler = isoEnv.registeredTools.get("my_tool");
					if (handler !== undefined && !invokedTool) {
						invokedTool = true;
						turn1ToolPromise = handler(
							{ q: "hi" },
							{ _meta: { "claudecode/toolUseId": "call-t1" } },
						);
					}
					await new Promise<void>((resolve) => {
						releaseTurn1Result = resolve;
					});
					return {
						done: false,
						value: { result: "t1", subtype: "success", type: "result" },
					};
				}
				await new Promise<void>((resolve) => {
					finishTurn2 = resolve;
				});
				return {
					done: false,
					value: { result: "t2", subtype: "success", type: "result" },
				};
			},
			returnCalled: false,
		}));

		const start: StartArg = {
			prompt: "first",
			tools: [{ inputSchema: {}, name: "my_tool" }],
		};
		const turn1 = makeTurn({
			firstTurn: true,
			requestToolResult: () =>
				new Promise((resolve) => {
					resolveTurn1Tool = resolve;
				}),
		});

		const turn1Run = isoEnv.runTurn(start, turn1.turn);
		await Promise.resolve();
		releaseTurn1Result?.();
		await turn1Run;

		// Turn 2 is now active on the same live query.
		const turn2 = makeTurn({ firstTurn: false });
		const turn2Run = isoEnv.runTurn({ ...start, prompt: "second" }, turn2.turn);
		await Promise.resolve();

		// Turn 1's stalled tool result finally resolves during Turn 2.
		resolveTurn1Tool?.({ isError: false, output: "late-from-t1" });
		const lateToolResponse = await turn1ToolPromise;

		finishTurn2?.();
		await turn2Run;

		expect(lateToolResponse?.isError).toBe(true);
		expect(
			turn2.events.filter((event) => event.toolCallId === "call-t1"),
		).toEqual([]);
		expect(turn2.events.at(-1)?.type).toBe("finish");
	});

	it("handles null query.turn safely in permission, tool-result, and MCP callbacks", async () => {
		const env = loadFork(() =>
			scriptedQuery([{ result: "ok", subtype: "success", type: "result" }]),
		);
		const turn = makeTurn({ firstTurn: true });
		await env.runTurn(
			{ prompt: "hi", tools: [{ inputSchema: {}, name: "my_tool" }] },
			turn.turn,
		);

		// After the turn ends, query.turn is null; callbacks must return safe denials.
		const permTurn = env.permissionTurn();
		expect(await permTurn?.requestToolApproval("appr-1")).toEqual({
			approved: false,
			reason: "No active turn",
		});
		expect(await permTurn?.requestToolResult("call-1")).toEqual({
			isError: true,
			output: "No active turn",
		});
		const canUse = await env.queryCalls[0]?.options.canUseTool?.(
			"Bash",
			{},
			{ toolUseID: "u-1" },
		);
		expect(canUse?.behavior).toBe("deny");

		const toolHandler = env.registeredTools.get("my_tool");
		const toolResult = await toolHandler?.({}, {});
		expect(toolResult?.isError).toBe(true);
	});

	it("opens a new query when resumeSessionId changes", async () => {
		const env = loadFork(() =>
			scriptedQuery([{ result: "ok", subtype: "success", type: "result" }]),
		);

		await env.runTurn(
			{ prompt: "a", resumeSessionId: "sess-a" },
			makeTurn().turn,
		);
		await env.runTurn(
			{ prompt: "b", resumeSessionId: "sess-b" },
			makeTurn({ firstTurn: false }).turn,
		);

		expect(env.queryCalls).toHaveLength(2);
		expect(env.queryCalls[0]?.options.resume).toBe("sess-a");
		expect(env.queryCalls[1]?.options.resume).toBe("sess-b");
	});

	it("closes liveQuery cleanly on host abort so the next turn starts a new query", async () => {
		let queryCount = 0;
		const env = loadFork(() => {
			queryCount += 1;
			if (queryCount === 1) {
				return {
					nextMessage: () =>
						new Promise<IteratorResult<QueryMessage>>((resolve) => {
							env.queryCalls[0]?.options.abortSignal.addEventListener(
								"abort",
								() => resolve({ done: true, value: undefined }),
								{ once: true },
							);
						}),
					returnCalled: false,
				};
			}
			return scriptedQuery([
				{ result: "fresh", subtype: "success", type: "result" },
			]);
		});

		const turn1 = makeTurn({ firstTurn: true });
		const run1 = env.runTurn({ prompt: "cancel me" }, turn1.turn);
		await Promise.resolve();
		turn1.abortController.abort();
		await run1;

		expect(env.queryCalls[0]?.options.abortSignal.aborted).toBe(true);
		expect(turn1.errors).toEqual([]);

		const turn2 = makeTurn({ firstTurn: false });
		await env.runTurn({ prompt: "after abort" }, turn2.turn);
		expect(queryCount).toBe(2);
		expect(turn2.events.at(-1)?.type).toBe("finish");
	});

	it("terminates waiting iterators cleanly when inputQueue.return() is called", async () => {
		const env = loadFork(() => scriptedQuery([]));
		const queue = env.createInputQueue();
		const iterator = queue.iterable[Symbol.asyncIterator]();

		const pendingNext = iterator.next();
		const returned = await iterator.return?.();

		expect(returned).toEqual({ done: true, value: undefined });
		expect(await pendingNext).toEqual({ done: true, value: undefined });
	});

	it("catches rejections from experimental_userMessages and getContextUsage", async () => {
		const env = loadFork(() =>
			scriptedQuery([{ result: "ok", subtype: "success", type: "result" }], {
				getContextUsage: async () => {
					throw new Error("context unavailable");
				},
			}),
		);
		const failingMessages: AsyncIterable<{ reject: (error: Error) => void }> = {
			[Symbol.asyncIterator]: () => ({
				next: async () => {
					throw new Error("user message stream broke");
				},
			}),
		};
		const turn = makeTurn({ experimental_userMessages: failingMessages });

		await env.runTurn({ prompt: "hi" }, turn.turn);
		// Let the background user-messages catch settle.
		await Promise.resolve();

		expect(turn.errors).toEqual([]);
		expect(turn.events.at(-1)?.type).toBe("finish");
		expect(
			env.stderrLines.some((line) =>
				line.includes("context usage read failed"),
			),
		).toBe(true);
		expect(
			env.stderrLines.some((line) => line.includes("user message loop failed")),
		).toBe(true);
	});
});
