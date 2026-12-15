/**
 * Wandit fork of the Claude Code bridge turn driver (`runTurn`), based on
 * `@ai-sdk/harness-claude-code` 1.0.137. `claude-code-bridge-fork.ts` splices
 * this text into the vendor bridge bundle in place of the vendor `runTurn`,
 * and the bundle runs inside the sandbox. The vendor driver starts one Claude
 * Code `query()` per turn and closes it at the turn end. This driver keeps the
 * query open between turns and sends each new prompt through the streaming
 * input, so a warm turn skips the CLI start. It calls the vendor helpers of
 * the bundle (`claudeSdk`, `createEmitStreamEvent`, ...) by their bundle names.
 */

/**
 * The open query of this bridge process: the CLI process, its input queue,
 * and the turn it streams to now. Empty before the first turn and after a
 * close. `var`, like the vendor state: the bundle awaits `runBridge` at the
 * top level, above this line, and a `let` would not exist yet then.
 */
var liveQuery;
/** Monotonic turn id across this bridge process; isolates late callbacks from newer turns. */
var nextTurnId = 0;

/**
 * True when a Bash command invokes a production build or smoke run.
 * Production builds belong to Publish and can stall a 2-vCPU builder sandbox.
 */
function isDisallowedBuildCommand(command) {
	return /(?:^|[;&|(\n]\s*)(?:(?:pnpm(?:\s+(?:run|exec))?|npx|npm\s+run)\s+(?:vite\s+)?(?:build|smoke)|vite\s+build)(?=$|[\s;&|)\n])/i.test(
		command,
	);
}

/**
 * True when a Bash command runs `agent-browser` for anything other than `close`.
 * Availability checks (`command -v`) and shutdown (`close`) never count against the cap.
 */
function isCountedBrowserCommand(command) {
	const segments = command.split(/&&|\|\||[;|\n]/);
	for (const raw of segments) {
		const trimmed = raw.trim();
		const match =
			/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)*agent-browser(?:\s+(.*))?$/.exec(trimmed);
		if (!match) {
			continue;
		}
		const rest = (match[1] ?? "").trim();
		if (rest === "close" || rest.startsWith("close ")) {
			continue;
		}
		return true;
	}
	return false;
}

// biome-ignore lint/correctness/noUnusedVariables: the vendor bundle calls it after the splice.
async function runTurn(start, turn) {
	const key = queryKeyOf(start);
	// A changed tool list, model, instruction, resume id, or env needs a new CLI
	// process: the vendor SDK fixes them when the query starts.
	if (liveQuery != null && (liveQuery.closed || liveQuery.key !== key)) {
		closeQuery(liveQuery);
	}
	const reused = liveQuery != null;
	if (liveQuery == null) {
		liveQuery = openQuery(start, key, turn.firstTurn);
	} else {
		liveQuery.input.push(userMessageOf(start.prompt));
	}
	const outcome = await driveTurn(liveQuery, start, turn, reused);
	// An idle CLI subprocess can exit between turns; reopen once when nothing streamed yet.
	if (outcome === "reopen" && !turn.abortSignal.aborted) {
		liveQuery = openQuery(start, key, false);
		await driveTurn(liveQuery, start, turn, false);
	}
}

/** The options a running query cannot change, as one comparable string. */
function queryKeyOf(start) {
	return JSON.stringify({
		builtinToolFiltering: start.builtinToolFiltering ?? null,
		effort: start.effort ?? null,
		env: start.env ?? null,
		instructions: start.instructions ?? null,
		maxTurns: start.maxTurns ?? null,
		mcpServers: start.mcpServers ?? null,
		model: start.model ?? null,
		permissionMode: start.permissionMode ?? null,
		responseFormat: start.responseFormat ?? null,
		resumeSessionId: start.resumeSessionId ?? null,
		skills: start.skills ?? null,
		thinking: start.thinking ?? null,
		tools: start.tools ?? null,
	});
}

/** One user message in the shape of the vendor streaming input. */
function userMessageOf(text) {
	return {
		message: { content: [{ text, type: "text" }], role: "user" },
		parent_tool_use_id: null,
		type: "user",
		uuid: randomUUID3(),
	};
}

/** An async queue of user messages; the query reads it until `close`. */
function createInputQueue() {
	const pending = [];
	const waiters = [];
	let closed = false;
	const close = () => {
		closed = true;
		while (waiters.length > 0) {
			waiters.shift()({ done: true, value: undefined });
		}
	};
	return {
		close,
		iterable: {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (pending.length > 0) {
							return Promise.resolve({ done: false, value: pending.shift() });
						}
						if (closed) {
							return Promise.resolve({ done: true, value: undefined });
						}
						return new Promise((resolve) => waiters.push(resolve));
					},
					return() {
						close();
						return Promise.resolve({ done: true, value: undefined });
					},
				};
			},
		},
		push(message) {
			if (closed) {
				return;
			}
			const waiter = waiters.shift();
			if (waiter === undefined) {
				pending.push(message);
			} else {
				waiter({ done: false, value: message });
			}
		},
	};
}

/**
 * Starts the CLI query with the first prompt. The tool handlers, the
 * permission hooks, and the compaction latch reach the current turn through
 * `query.turn`, because one query serves many turns.
 */
function openQuery(start, key, firstTurn) {
	const input = createInputQueue();
	input.push(userMessageOf(start.prompt));
	const query = {
		abort: new AbortController(),
		closed: false,
		input,
		iterator: null,
		key,
		state: createClaudeStreamEventState(),
		turn: null,
		turnBrowserCalls: 0,
		turnId: 0,
		turnToolSteps: 0,
		wrapUpSent: false,
	};
	const emitForTurn = (expectedTurnId, event) => {
		if (query.turn !== null && query.turnId === expectedTurnId) {
			query.turn.emit(event);
		}
	};
	const emit = (event) => {
		if (query.turn !== null) {
			query.turn.emit(event);
		}
	};
	const currentTurn = {
		requestToolApproval: (approvalId) => {
			const activeTurn = query.turn;
			const activeTurnId = query.turnId;
			if (activeTurn === null) {
				return Promise.resolve({ approved: false, reason: "No active turn" });
			}
			return Promise.resolve(activeTurn.requestToolApproval(approvalId)).then(
				(decision) =>
					query.turnId === activeTurnId && query.turn === activeTurn
						? decision
						: { approved: false, reason: "Turn ended" },
			);
		},
		requestToolResult: (request) => {
			const activeTurn = query.turn;
			const activeTurnId = query.turnId;
			if (activeTurn === null) {
				return Promise.resolve({ isError: true, output: "No active turn" });
			}
			return Promise.resolve(activeTurn.requestToolResult(request)).then(
				(result) =>
					query.turnId === activeTurnId && query.turn === activeTurn
						? result
						: { isError: true, output: "Turn ended" },
			);
		},
	};
	const toolCallNames = {
		set: (id, name) => query.state.nativeToolCallNames.set(id, name),
	};
	const approvalIds = {
		add: (id) => query.state.approvalRequestedToolUseIds.add(id),
	};
	const mcpServers = { ...start.mcpServers };
	if (start.tools && start.tools.length > 0) {
		const server = new mcpModule.McpServer({
			name: "harness-tools",
			version: "1.0.0",
		});
		for (const tool of start.tools) {
			server.registerTool(
				tool.name,
				{
					description: tool.description ?? "",
					inputSchema: jsonSchemaToZodObject(tool.inputSchema),
				},
				async (toolInput, extra) => {
					const activeTurn = query.turn;
					const activeTurnId = query.turnId;
					if (activeTurn === null) {
						return {
							content: [
								{ text: JSON.stringify("No active turn"), type: "text" },
							],
							isError: true,
						};
					}
					const metadataToolCallId = extra._meta?.["claudecode/toolUseId"];
					const toolCallId =
						typeof metadataToolCallId === "string"
							? metadataToolCallId
							: randomUUID3();
					emitForTurn(activeTurnId, {
						input: JSON.stringify(toolInput),
						providerExecuted: false,
						toolCallId,
						toolName: tool.name,
						type: "tool-call",
					});
					const { output, isError } =
						await currentTurn.requestToolResult(toolCallId);
					// A late tool result from an older turn must never leak into the next turn.
					if (query.turnId !== activeTurnId || query.turn !== activeTurn) {
						return {
							content: [{ text: JSON.stringify("Turn ended"), type: "text" }],
							isError: true,
						};
					}
					emitForTurn(activeTurnId, {
						isError: !!isError,
						result: output ?? null,
						toolCallId,
						toolName: tool.name,
						type: "tool-result",
					});
					return {
						content: [{ text: JSON.stringify(output ?? null), type: "text" }],
						isError,
					};
				},
			);
		}
		mcpServers["harness-tools"] = {
			instance: server,
			name: "harness-tools",
			type: "sdk",
		};
	}
	query.compaction = createCompactionLatch((event) => emit(event));
	const skillsOption = toClaudeSkillsOption(start.skills);
	const nativeTools = resolveNativeTools(start.builtinToolFiltering);
	const inactiveNativeTools = resolveInactiveNativeTools(
		start.builtinToolFiltering,
	);
	const rawPermissionOptions = createPermissionOptions({
		approvalRequestedToolUseIds: approvalIds,
		emit,
		finishApprovalStep: (approvalId) => {
			finishApprovalStep({ approvalId, emit, state: query.state });
		},
		inactiveNativeTools,
		nativeToolCallNames: toolCallNames,
		start,
		turn: currentTurn,
	});
	const permissionOptions =
		typeof rawPermissionOptions.canUseTool === "function"
			? {
					...rawPermissionOptions,
					canUseTool: (toolName, toolInput, opts) => {
						if (query.turn === null) {
							return Promise.resolve({
								behavior: "deny",
								message: "No active turn",
								toolUseID: opts?.toolUseID,
							});
						}
						return rawPermissionOptions.canUseTool(toolName, toolInput, opts);
					},
				}
			: rawPermissionOptions;
	const rawQuestionPreToolUseHook = createQuestionPreToolUseHook({
		emit,
		nativeToolCallNames: toolCallNames,
		turn: currentTurn,
	});
	const questionPreToolUseHook = async (hookInput, toolUseID) => {
		if (query.turn === null) {
			return {};
		}
		return rawQuestionPreToolUseHook(hookInput, toolUseID);
	};
	// Guardrails enforced inside the bridge so both existing and new projects get them.
	// 8 browser calls leaves room for 1-2 smoke screenshots while stopping QA click loops.
	const maxBrowserCallsPerTurn = 8;
	const bashGuardPreToolUseHook = async (hookInput) => {
		if (
			query.turn === null ||
			hookInput?.hook_event_name !== "PreToolUse" ||
			hookInput?.tool_name !== "Bash"
		) {
			return {};
		}
		const command =
			typeof hookInput.tool_input?.command === "string"
				? hookInput.tool_input.command
				: "";
		if (isDisallowedBuildCommand(command)) {
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason:
						"Production builds (pnpm run build / vite build) are disabled during chat turns. Run pnpm run typecheck and pnpm run lint instead; Publish runs the production build.",
				},
			};
		}
		if (isCountedBrowserCommand(command)) {
			query.turnBrowserCalls += 1;
			if (query.turnBrowserCalls > maxBrowserCallsPerTurn) {
				return {
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason:
							"Browser check limit reached for this turn. Run `agent-browser close` and finish your answer.",
					},
				};
			}
		}
		return {};
	};
	// Warn 35 steps before the build cap (step 125 for 160 turns) so the agent has room for checks and summary.
	const softWrapUpStep =
		typeof start.maxTurns === "number"
			? Math.max(70, start.maxTurns - 35)
			: 125;
	const stepBudgetPostToolUseHook = async () => {
		if (query.turn === null) {
			return {};
		}
		query.turnToolSteps += 1;
		if (
			typeof start.maxTurns === "number" &&
			start.maxTurns >= 80 &&
			!query.wrapUpSent &&
			query.turnToolSteps >= softWrapUpStep
		) {
			query.wrapUpSent = true;
			return {
				hookSpecificOutput: {
					additionalContext:
						"Step budget notice: you are nearing the step limit for this turn. Stop adding new features or extra browser checks. Finish any in-progress files, run pnpm run typecheck and pnpm run lint, run agent-browser close if open, and summarize what is complete and what remains.",
					hookEventName: "PostToolUse",
				},
			};
		}
		return {};
	};
	const resumeId = start.resumeSessionId ?? lastClaudeSessionId;
	query.q = claudeSdk.query({
		options: {
			...(start.model ? { model: start.model } : {}),
			...(start.maxTurns !== void 0 ? { maxTurns: start.maxTurns } : {}),
			...(start.env !== void 0 ? { env: { ...procEnv2, ...start.env } } : {}),
			...(skillsOption ? { skills: skillsOption } : {}),
			...(nativeTools !== void 0 ? { tools: nativeTools } : {}),
			...(inactiveNativeTools.length > 0
				? { disallowedTools: inactiveNativeTools }
				: {}),
			systemPrompt: createClaudeCodeSystemPrompt(start.instructions),
			thinking: start.thinking,
			...(start.effort !== void 0 ? { effort: start.effort } : {}),
			...(start.responseFormat?.type === "json" &&
			start.responseFormat.schema != null
				? {
						outputFormat: {
							schema: start.responseFormat.schema,
							type: "json_schema",
						},
					}
				: {}),
			includePartialMessages: true,
			hooks: {
				PostCompact: [
					{
						hooks: [
							async (hookInput) => {
								if (
									query.turn !== null &&
									typeof hookInput?.compact_summary === "string"
								) {
									query.compaction.onSummary(hookInput.compact_summary);
								}
								return {};
							},
						],
					},
				],
				PostToolUse: [{ hooks: [stepBudgetPostToolUseHook] }],
				PreToolUse: [
					{ hooks: [questionPreToolUseHook], matcher: "AskUserQuestion" },
					{ hooks: [bashGuardPreToolUseHook], matcher: "Bash" },
				],
			},
			// The same continuation rule as the vendor driver: the exact
			// conversation id first, else `continue` after the first turn.
			...(resumeId
				? { resume: resumeId }
				: start.continue === true || !firstTurn
					? { continue: true }
					: {}),
			...permissionOptions,
			abortSignal: query.abort.signal,
			cwd: workdir,
			mcpServers,
		},
		prompt: input.iterable,
	});
	query.iterator = query.q[Symbol.asyncIterator]();
	return query;
}

/** Ends the CLI process of `query`; the next turn opens a new one. */
function closeQuery(query) {
	if (query.closed) {
		return;
	}
	query.closed = true;
	query.input.close();
	query.abort.abort();
	void Promise.resolve()
		.then(() => query.q?.return?.(void 0))
		.catch((error) => {
			// The abort above already ends the CLI; a failed return only logs.
			process.stderr.write(
				`[harness:claude-code:warn] query close failed: ${error?.message ?? error}\n`,
			);
		});
	if (liveQuery === query) {
		liveQuery = null;
	}
}

/**
 * Streams the messages of one turn until its `result`, then emits `finish`
 * and leaves the query open. An error or an ended CLI closes the query.
 * Returns `"reopen"` when a reused query ended before emitting any event.
 */
async function driveTurn(query, start, turn, allowReopen) {
	const turnId = ++nextTurnId;
	query.turn = turn;
	query.turnId = turnId;
	query.turnBrowserCalls = 0;
	query.turnToolSteps = 0;
	query.wrapUpSent = false;
	query.state = createClaudeStreamEventState();
	let emittedAny = false;
	const emit = (event) => {
		if (query.turnId !== turnId || query.turn !== turn) {
			return;
		}
		emittedAny = true;
		turn.emit(event);
	};
	query.compaction = createCompactionLatch((event) => emit(event));
	// Close the live query cleanly on host abort so the next turn starts a fresh CLI.
	const onHostAbort = () => {
		closeQuery(query);
	};
	if (turn.abortSignal.aborted) {
		onHostAbort();
	} else {
		turn.abortSignal.addEventListener("abort", onHostAbort, { once: true });
	}
	// The fork does not support steering messages; a reject tells the host.
	void (async () => {
		try {
			if (turn.experimental_userMessages) {
				for await (const message of turn.experimental_userMessages) {
					message.reject(
						new Error("The persistent bridge does not steer turns."),
					);
				}
			}
		} catch (error) {
			// Keep the bridge process alive if the message stream closes with an error.
			process.stderr.write(
				`[harness:claude-code:warn] user message loop failed: ${error?.message ?? error}\n`,
			);
		}
	})();
	let failure;
	const fail = (message) => {
		if (failure !== void 0) {
			return;
		}
		failure = message?.trim() || "Unknown error";
		query.state.observedTerminalError = failure;
		// The host's own stop ends with an error-shaped result; it is no error.
		if (!turn.abortSignal.aborted) {
			turn.emitError({ error: failure, message: "claude-code terminal error" });
		}
		closeQuery(query);
	};
	const emitStreamEvent = createEmitStreamEvent({
		emit,
		emitTerminalError: fail,
		emitWarning: turn.emitWarning,
		onCompactionBoundary: (boundary) => query.compaction.onBoundary(boundary),
		state: query.state,
		toCommonName,
	});
	let turnUsage;
	let totalCostUsd;
	try {
		for (;;) {
			const next = await query.iterator.next();
			if (next.done) {
				if (allowReopen && !emittedAny && !turn.abortSignal.aborted) {
					closeQuery(query);
					return "reopen";
				}
				fail(
					query.state.observedTerminalError ?? "Claude Code ended the session",
				);
				return;
			}
			const msg = next.value;
			const sessionId = msg.session_id;
			if (typeof sessionId === "string" && sessionId.length > 0) {
				lastClaudeSessionId = sessionId;
			}
			emitStreamEvent(msg);
			if (failure !== void 0) {
				return;
			}
			if (msg.type !== "result") {
				continue;
			}
			if (turn.abortSignal.aborted) {
				return;
			}
			if (msg.subtype === "error_max_turns") {
				const detail =
					(Array.isArray(msg.errors) ? msg.errors.join("\n") : msg.result) ||
					"";
				fail(
					detail.includes("maximum number of turns")
						? detail
						: detail
							? `Reached maximum number of turns: ${detail}`
							: "Reached maximum number of turns",
				);
				return;
			}
			if (msg.subtype !== "success" || msg.is_error) {
				fail(
					(msg.subtype === "success"
						? msg.result?.trim()
						: Array.isArray(msg.errors)
							? msg.errors.join("\n")
							: msg.result) ||
						query.state.observedTerminalError ||
						(typeof msg.api_error_status === "number"
							? `Claude Code reported an API error (HTTP ${msg.api_error_status})`
							: "Claude Code reported a failed result"),
				);
				return;
			}
			if (!msg.result?.trim?.() && query.state.observedTerminalError) {
				fail(query.state.observedTerminalError);
				return;
			}
			const harnessUsage = mapUsage(msg.usage ?? msg.message?.usage);
			if (harnessUsage) {
				turnUsage = addUsage(turnUsage, harnessUsage);
			}
			if (typeof msg.total_cost_usd === "number") {
				totalCostUsd = (totalCostUsd ?? 0) + msg.total_cost_usd;
			}
			if (
				start.responseFormat?.type === "json" &&
				msg.structured_output !== void 0
			) {
				const id = randomUUID3();
				emit({ id, type: "text-start" });
				emit({
					delta: JSON.stringify(msg.structured_output),
					id,
					type: "text-delta",
				});
				emit({ id, type: "text-end" });
				query.state.stepOpen = true;
			}
			if (query.state.stepOpen) {
				emitFinishStep({
					emit,
					state: query.state,
					usage: query.state.pendingStepUsage ?? harnessUsage,
				});
			}
			break;
		}
	} catch (err) {
		closeQuery(query);
		if (!turn.abortSignal.aborted) {
			turn.emitError({ error: err, message: "claude-code turn failed" });
		}
		return;
	} finally {
		turn.abortSignal.removeEventListener("abort", onHostAbort);
		if (query.turnId === turnId) {
			query.turn = null;
		}
	}
	if (turn.abortSignal.aborted) {
		return;
	}
	const context = await readContext(query);
	turn.emit({
		finishReason: { raw: "stop", unified: "stop" },
		totalUsage: turnUsage ?? query.state.stepUsage ?? defaultUsage(),
		type: "finish",
		...(totalCostUsd !== void 0 ||
		lastClaudeSessionId !== void 0 ||
		context !== void 0
			? {
					harnessMetadata: {
						"claude-code": {
							...(totalCostUsd !== void 0 ? { costUsd: totalCostUsd } : {}),
							...(lastClaudeSessionId !== void 0
								? { sessionId: lastClaudeSessionId }
								: {}),
							...(context !== void 0 ? { context } : {}),
						},
					},
				}
			: {}),
	});
}

/**
 * Claude Code's own count of the conversation and its compaction point,
 * `{ tokens, compactAtTokens }`. The host turns it into the chat's
 * context notice. Summary mode answers from memory and sends no model call.
 * Undefined when the CLI fails or does not answer in time.
 */
async function readContext(query) {
	if (query.closed || typeof query.q?.getContextUsage !== "function") {
		return void 0;
	}
	let timer;
	let timedOut = false;
	try {
		const usagePromise = Promise.resolve()
			.then(() => query.q.getContextUsage({ detail: "summary" }))
			.catch((error) => {
				// The notice is a hint; a rejection after timeout must never crash the bridge.
				process.stderr.write(
					`[harness:claude-code:warn] context usage read failed: ${error?.message ?? error}\n`,
				);
				return void 0;
			});
		const usage = await Promise.race([
			usagePromise,
			// 2 s: the CLI answers in milliseconds. A stuck CLI must not hold the turn end.
			new Promise((resolve) => {
				timer = setTimeout(() => {
					timedOut = true;
					resolve(void 0);
				}, 2e3);
				timer.unref?.();
			}),
		]);
		if (usage === void 0) {
			if (timedOut) {
				process.stderr.write(
					"[harness:claude-code:warn] context usage read timed out\n",
				);
			}
			return void 0;
		}
		// The host parses both fields; an absent threshold means no notice.
		return {
			compactAtTokens: usage.autoCompactThreshold,
			tokens: usage.totalTokens,
		};
	} finally {
		clearTimeout(timer);
	}
}
