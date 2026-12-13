import type {
	Command200Response,
	CreateSandboxRequest,
	CreateSandboxResponse,
	NetworkPolicyRequest,
	Sandbox,
	SandboxNetwork,
} from "@boatdev/sdk";
import { describe, expect, it, vi } from "vitest";

import type { RepoRestorer } from "../../domain/ports/git-store";
import type {
	SandboxCreateOptions,
	SandboxHandle,
	SandboxLogger,
	SandboxProvider,
} from "../../domain/ports/sandbox-provider";
import type { V2EnvSource } from "../env/v2-env";
import { FakeSandboxSessionsRepository } from "../persistence/fake-sandbox-sessions.repository";
import {
	type BoatStreamFrame,
	toHarnessPortEndpoint,
} from "./boat-harness-session";
import {
	BoatSandboxProvider,
	type BoatSandboxSdk,
	parseBoatHostedPortUrl,
	scrubBoatVmEnv,
	toBoatNetworkPolicy,
} from "./boat-sandbox.provider";
import { CutoverSandboxProvider } from "./sandbox-provider.factory";
import { buildExecScript, shellQuote } from "./sandbox-shared";
import type { TemplateInit } from "./template-init";

const ENV: V2EnvSource = {
	BOAT_API_KEY: "boat_test_key",
	PREVIEW_DOMAIN: "wanditpreview.app",
	SANDBOX_PROVIDER: "boat",
	V2_HARNESS: "claude-code",
	V2_SANDBOX_EGRESS_MODE: "strict",
};

const CREATE_OPTIONS: SandboxCreateOptions = {
	devCommand: "pnpm run dev",
	devPort: 5173,
	env: {
		ANTHROPIC_API_KEY: "",
		ANTHROPIC_AUTH_TOKEN: "run-secret-token",
		ANTHROPIC_BASE_URL: "https://api.wandit.dev/api/v2/llm-proxy",
		ANTHROPIC_CUSTOM_HEADERS: "X-Wandit-Run: run-1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	},
	framework: "web-app",
	organizationId: null,
	ownerUserId: "user-1",
	templateVersion: "web-app@1.0.0",
};

function httpError(status: number, message = `HTTP ${status}`): Error {
	return Object.assign(new Error(message), { response: { status } });
}

function makeSandbox(overrides: Partial<Sandbox> = {}): Sandbox {
	return {
		archiveAfter: new Date(Date.now() + 1_800_000),
		desktopAvailable: false,
		id: "bx_1",
		name: "proj-1",
		snapshotAvailable: true,
		state: "ready",
		...overrides,
	};
}

type FakeBoatState = {
	createCalls: Array<{
		idempotencyKey?: string;
		request: CreateSandboxRequest;
	}>;
	commandCalls: Array<{
		sandboxId: string;
		command: string;
		stdin?: string;
		env?: Record<string, string>;
		timeoutSeconds?: number;
		detached?: boolean;
	}>;
	writeFileCalls: Array<{
		sandboxId: string;
		path: string;
		encoding: "base64" | "utf8";
		content: string;
	}>;
	stopCommandCalls: Array<{ sandboxId: string; processId: number }>;
	networkPolicyCalls: Array<{
		sandboxId: string;
		request: NetworkPolicyRequest;
	}>;
	deleteCalls: string[];
	sandboxes: Map<string, Sandbox>;
	statesQueue: Map<string, Sandbox["state"][]>;
	policyStatusQueue: SandboxNetwork["status"][];
	followFrames: BoatStreamFrame[];
	nextId: number;
	nextPid: number;
	createError?: Error;
	readFileError?: Error;
	files: Map<string, { content: string; encoding: "base64" | "utf8" }>;
};

function makeFakeBoatSdk(overrides?: Partial<FakeBoatState>): {
	sdk: BoatSandboxSdk;
	state: FakeBoatState;
} {
	const state: FakeBoatState = {
		commandCalls: [],
		createCalls: [],
		deleteCalls: [],
		files: new Map(),
		followFrames: [{ exitCode: 0, type: "exit" }],
		networkPolicyCalls: [],
		nextId: 1,
		nextPid: 100,
		policyStatusQueue: [],
		sandboxes: new Map(),
		statesQueue: new Map(),
		stopCommandCalls: [],
		writeFileCalls: [],
		...overrides,
	};

	const sdk: BoatSandboxSdk = {
		command: async (params): Promise<Command200Response> => {
			state.commandCalls.push({
				command: params.commandRequest.command,
				detached: params.commandRequest.detached,
				env: params.commandRequest.env,
				sandboxId: params.sandboxId,
				stdin: params.commandRequest.stdin,
				timeoutSeconds: params.commandRequest.timeoutSeconds,
			});
			if (params.commandRequest.detached) {
				const processId = state.nextPid++;
				return {
					command: params.commandRequest.command,
					ok: true,
					pid: processId,
					processId,
					startedAt: new Date(),
					success: true,
					type: "command.started",
				};
			}
			return {
				exitCode: 0,
				ok: true,
				stderr: "",
				stdout: "",
				success: true,
				timedOut: false,
				type: "command.finished",
			};
		},
		create: async (params): Promise<CreateSandboxResponse> => {
			state.createCalls.push({
				idempotencyKey: params.idempotencyKey,
				request: params.createSandboxRequest,
			});
			if (state.createError !== undefined) {
				throw state.createError;
			}
			const id = `bx_${state.nextId++}`;
			const sandbox = makeSandbox({
				id,
				name: params.createSandboxRequest.name ?? id,
				state: "ready",
			});
			state.sandboxes.set(id, sandbox);
			const hostedPorts = (params.createSandboxRequest.hostedPorts ?? []).map(
				(hp) => ({
					port: hp.port,
					url: `https://${id}-${hp.port}.on.boat.dev?_token=tok_${id}_${hp.port}`,
				}),
			);
			return {
				hostedPorts,
				ok: true,
				sandbox,
				status: "ready",
				ttlSeconds: params.createSandboxRequest.ttlSeconds ?? 1800,
				type: "sandbox.created",
			};
		},
		deleteSandbox: async (params) => {
			state.deleteCalls.push(params.sandboxId);
			state.sandboxes.delete(params.sandboxId);
		},
		deleteSavedSnapshot: async () => undefined,
		followCommand: async function* (_sandboxId, _processId, _apiKey, signal) {
			for (const frame of state.followFrames) {
				if (signal?.aborted) {
					return;
				}
				yield frame;
			}
		},
		get: async ({ sandboxId }) => {
			const sandbox = state.sandboxes.get(sandboxId);
			if (sandbox === undefined) {
				throw httpError(404, "not found");
			}
			const queued = state.statesQueue.get(sandboxId);
			if (queued !== undefined && queued.length > 0) {
				const next = queued.shift();
				if (next !== undefined) {
					sandbox.state = next;
				}
			}
			return { ok: true, sandbox, type: "sandbox.info" };
		},
		getNetworkPolicy: async () => {
			const nextStatus = state.policyStatusQueue.shift() ?? "enforced";
			return {
				network: {
					allow: [],
					mode: "allow",
					status: nextStatus,
					updatedAt: null,
				},
				ok: true,
				type: "network.info",
			};
		},
		getSavedSnapshot: async () => {
			throw httpError(404, "not found");
		},
		hostPort: async ({ hostPortRequest, sandboxId }) => ({
			ok: true,
			port: hostPortRequest.port,
			type: "port.hosted",
			url: `https://${sandboxId}-${hostPortRequest.port}.on.boat.dev?_token=tok_${sandboxId}_${hostPortRequest.port}`,
		}),
		listFiles: async ({ path }) => ({
			files: [
				{
					isDir: false,
					isSymlink: false,
					mode: "0644",
					modifiedAt: new Date(),
					name: "index.ts",
					path: `${path}/index.ts`,
					size: 10,
				},
			],
			ok: true,
			path,
			truncated: false,
			type: "file.list",
		}),
		listSavedSnapshots: async () => ({
			ok: true,
			snapshots: [],
			type: "snapshot.saved.list",
		}),
		readFile: async ({ path }) => {
			if (state.readFileError !== undefined) {
				throw state.readFileError;
			}
			const stored = state.files.get(path);
			if (stored === undefined) {
				throw httpError(404, "file not found");
			}
			return {
				content: stored.content,
				encoding: stored.encoding,
				ok: true,
				path,
				size: stored.content.length,
				success: true,
				type: "file.read",
			};
		},
		resume: async ({ sandboxId }) => {
			const sandbox = state.sandboxes.get(sandboxId);
			if (sandbox === undefined) {
				throw httpError(404, "not found");
			}
			return {
				id: sandboxId,
				ok: true,
				sandbox,
				status: "resuming",
				type: "sandbox.resumed",
			};
		},
		saveSavedSnapshot: async ({ savedSnapshotSaveRequest }) => ({
			ok: true,
			snapshot: {
				createdAt: new Date(),
				name: savedSnapshotSaveRequest.name,
				sourceSandboxId: savedSnapshotSaveRequest.sandboxId,
				status: "saving",
			},
			status: "saving",
			type: "snapshot.saved.saving",
		}),
		setNetworkPolicy: async ({ networkPolicyRequest, sandboxId }) => {
			state.networkPolicyCalls.push({
				request: networkPolicyRequest,
				sandboxId,
			});
			const nextStatus = state.policyStatusQueue.shift() ?? "enforced";
			return {
				network: {
					allow: networkPolicyRequest.allow ?? [],
					inbound: networkPolicyRequest.inbound,
					mode:
						networkPolicyRequest.mode === "allow"
							? "allow"
							: networkPolicyRequest.mode === "deny"
								? "deny"
								: "open",
					status: nextStatus,
					updatedAt: null,
				},
				ok: true,
				type: "network.updated",
			};
		},
		stop: async ({ sandboxId }) => {
			const sandbox = state.sandboxes.get(sandboxId);
			if (sandbox !== undefined) {
				sandbox.state = "archived";
			}
			return {
				id: sandboxId,
				ok: true,
				status: "stopping",
				type: "sandbox.stopped",
			};
		},
		stopCommand: async (params) => {
			state.stopCommandCalls.push(params);
		},
		update: async ({ sandboxId }) => {
			const sandbox = state.sandboxes.get(sandboxId);
			if (sandbox === undefined) {
				throw httpError(404, "not found");
			}
			return { ok: true, sandbox, type: "sandbox.info" };
		},
		writeFile: async ({ fileWriteRequest, sandboxId }) => {
			state.writeFileCalls.push({
				content: fileWriteRequest.content,
				encoding: fileWriteRequest.encoding,
				path: fileWriteRequest.path,
				sandboxId,
			});
			state.files.set(fileWriteRequest.path, {
				content: fileWriteRequest.content,
				encoding: fileWriteRequest.encoding,
			});
		},
	};
	return { sdk, state };
}

function makeDeps(options?: {
	sdkOverrides?: Partial<FakeBoatState>;
	templateApply?: (handle: SandboxHandle) => Promise<void>;
	envSource?: V2EnvSource;
}) {
	const sessions = new FakeSandboxSessionsRepository();
	const { sdk, state } = makeFakeBoatSdk(options?.sdkOverrides);
	const repoRestorer: RepoRestorer = { restore: vi.fn(async () => undefined) };
	const templateInit: TemplateInit = {
		apply: vi.fn(options?.templateApply ?? (async () => undefined)),
		contentHash: vi.fn(async () => "hash-1"),
		replaceOldTemplateFiles: vi.fn(async () => undefined),
	};
	const logger: SandboxLogger = {
		error: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
	};
	const provider = new BoatSandboxProvider(
		sessions,
		repoRestorer,
		templateInit,
		logger,
		sdk,
		options?.envSource ?? ENV,
		{ pollIntervalMs: 1, retryDelaysMs: [1] },
	);
	return { logger, provider, repoRestorer, sdk, sessions, state, templateInit };
}

describe("Boat shell quoting and script hygiene", () => {
	it("single-quotes untrusted arguments and prepends cd -- for /tmp cwd", () => {
		const script = buildExecScript(
			"git",
			["push", "https://x-access-token:ghs_secret'$(id)@github.com/a/b.git"],
			"/tmp/wandit-publish/build-1",
		);

		expect(script).toBe(
			`cd -- '/tmp/wandit-publish/build-1' && exec 'git' 'push' 'https://x-access-token:ghs_secret'\\''$(id)@github.com/a/b.git'\n`,
		);
		expect(shellQuote("a'b")).toBe("'a'\\''b'");
	});
});

describe("Boat network policy and env scrubbing security rules", () => {
	it("rejects empty allow lists and >100 hosts without truncating", () => {
		expect(() =>
			toBoatNetworkPolicy({ allowedHosts: [], deniedRanges: [] }),
		).toThrow("empty allowedHosts");

		const tooMany = Array.from({ length: 101 }, (_, i) => `h${i}.example.com`);
		expect(() =>
			toBoatNetworkPolicy({ allowedHosts: tooMany, deniedRanges: [] }),
		).toThrow("100-host limit");
	});

	it("forces inbound boat-only in both strict and open modes", () => {
		expect(
			toBoatNetworkPolicy({
				allowedHosts: ["api.wandit.dev", "registry.npmjs.org"],
				deniedRanges: ["169.254.0.0/16"],
			}),
		).toEqual({
			allow: ["api.wandit.dev", "registry.npmjs.org"],
			inbound: "boat-only",
			mode: "allow",
		});

		expect(
			toBoatNetworkPolicy({ allowedHosts: ["*"], deniedRanges: [] }),
		).toEqual({
			inbound: "boat-only",
			mode: "open",
		});
	});

	it("strips ANTHROPIC_AUTH_TOKEN and ANTHROPIC_CUSTOM_HEADERS from VM env", () => {
		expect(scrubBoatVmEnv(CREATE_OPTIONS.env)).toEqual({
			ANTHROPIC_API_KEY: "",
			ANTHROPIC_BASE_URL: "https://api.wandit.dev/api/v2/llm-proxy",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		});
	});

	it("fails closed on 403 plan_required without retrying", async () => {
		const { provider, state } = makeDeps({
			sdkOverrides: { createError: httpError(403, "plan_required") },
		});

		await expect(
			provider.getOrCreate("proj-1", CREATE_OPTIONS),
		).rejects.toThrow("plan_required");
		expect(state.createCalls).toHaveLength(1);
	});

	it("waits until Boat confirms network policy enforced before running template init", async () => {
		const order: string[] = [];
		const { provider, state } = makeDeps({
			sdkOverrides: { policyStatusQueue: ["pending", "pending", "enforced"] },
			templateApply: async () => {
				order.push(`template:${state.policyStatusQueue.length}`);
			},
		});

		await provider.getOrCreate("proj-1", CREATE_OPTIONS);

		expect(order).toEqual(["template:0"]);
	});
});

describe("BoatSandboxProvider lifecycle, state rules, and secrets hygiene", () => {
	it("persists providerSandboxId immediately before boot finishes and changes Idempotency-Key on rebuild", async () => {
		const { provider, sessions, state } = makeDeps({
			templateApply: async () => {
				throw new Error("template boom");
			},
		});

		await expect(
			provider.getOrCreate("proj-1", CREATE_OPTIONS),
		).rejects.toThrow("template boom");
		const failedRow = [...sessions.rows.values()][0];
		expect(failedRow?.providerSandboxId).toBe("bx_1");
		expect(state.deleteCalls).toEqual(["bx_1"]);

		// Second boot on a dead sandbox creates a fresh row and distinct idempotency key.
		const rebuilt = makeDeps();
		const first = await rebuilt.provider.getOrCreate("proj-1", CREATE_OPTIONS);
		const stored = rebuilt.state.sandboxes.get(first.providerSandboxId);
		if (stored) {
			stored.state = "error";
		}
		await rebuilt.provider.getOrCreate("proj-1", CREATE_OPTIONS);
		expect(rebuilt.state.createCalls[0]?.idempotencyKey).not.toBe(
			rebuilt.state.createCalls[1]?.idempotencyKey,
		);
	});

	it("runs exec args through bash -s stdin, strips bridge tokens from VM/dev env, and never passes timeoutSeconds to detached commands", async () => {
		const { provider, state } = makeDeps();
		const handle = await provider.getOrCreate("proj-1", CREATE_OPTIONS);

		// Create call must have noEnv: true and no ANTHROPIC_AUTH_TOKEN.
		expect(state.createCalls[0]?.request.noEnv).toBe(true);
		expect(
			state.createCalls[0]?.request.env?.ANTHROPIC_AUTH_TOKEN,
		).toBeUndefined();

		// Detached dev server loop must carry no timeoutSeconds and no ANTHROPIC_AUTH_TOKEN.
		const devCall = state.commandCalls.find((c) => c.detached === true);
		expect(devCall?.timeoutSeconds).toBeUndefined();
		expect(devCall?.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();

		// Exec with secret token passes it only in stdin, never in command string.
		await handle.exec(
			"git",
			["push", "https://token:secret123@code.storage/r"],
			{
				cwd: "/tmp/wandit-publish/1",
				timeoutMs: 30_000,
			},
		);
		const execCall = state.commandCalls.at(-1);
		expect(execCall?.command).toBe("bash -s");
		expect(execCall?.stdin).toContain("secret123");
		expect(execCall?.timeoutSeconds).toBe(30);

		// Above 600 s throws explicitly instead of silently clamping.
		await expect(
			handle.exec("echo", ["hi"], { timeoutMs: 601_000 }),
		).rejects.toThrow("600000 ms");
	});

	it("treats ready, idle, and running as live in findRunning and waits through archiving -> archived -> ready on resume", async () => {
		const { provider, sessions, state } = makeDeps();
		const handle = await provider.getOrCreate("proj-1", CREATE_OPTIONS);
		const sandbox = state.sandboxes.get(handle.providerSandboxId);
		expect(sandbox).toBeDefined();

		for (const liveState of ["ready", "idle", "running"] as const) {
			if (sandbox) {
				sandbox.state = liveState;
			}
			expect(await provider.findRunning("proj-1")).not.toBeNull();
		}
		if (sandbox) {
			sandbox.state = "archived";
		}
		expect(await provider.findRunning("proj-1")).toBeNull();

		// Simulate archiving -> archived -> resume -> transient archived -> ready.
		const row = await sessions.findLiveByProjectId("proj-1");
		if (row) {
			row.status = "stopped";
		}
		if (sandbox) {
			sandbox.state = "archiving";
		}
		state.statesQueue.set(handle.providerSandboxId, [
			"archiving",
			"archived",
			"archived",
			"ready",
		]);
		const resumed = await provider.resume("proj-1", CREATE_OPTIONS);
		expect(resumed.providerSandboxId).toBe(handle.providerSandboxId);
	});

	it("extracts _token into Cookie _port_auth header for WebSocket getPortEndpoint and stores bare previewHost + previewAuthToken", async () => {
		const { provider, sessions } = makeDeps();
		const handle = await provider.getOrCreate("proj-1", CREATE_OPTIONS);

		const row = await sessions.findLiveByProjectId("proj-1");
		expect(row?.previewHost).toBe("bx_1-5173.on.boat.dev");
		expect(row?.previewAuthToken).toBe("tok_bx_1_5173");

		const session = await handle.harnessSession();
		const endpoint = await session.getPortEndpoint({
			port: 4000,
			protocol: "ws",
		});
		expect(endpoint).toEqual({
			headers: { Cookie: "_port_auth=tok_bx_1_4000" },
			url: "wss://bx_1-4000.on.boat.dev",
		});
		expect(
			parseBoatHostedPortUrl("https://a-4000.on.boat.dev?_token=t1"),
		).toEqual({ host: "a-4000.on.boat.dev", token: "t1" });
		expect(
			toHarnessPortEndpoint({ host: "a-4000.on.boat.dev", token: null }, "ws"),
		).toEqual({ url: "wss://a-4000.on.boat.dev" });
	});

	it("handles early stdout cancel in spawn() without breaking stderr or wait(), and kills on abortSignal", async () => {
		const { provider, state } = makeDeps({
			sdkOverrides: {
				followFrames: [
					{ data: "hello", type: "stdout" },
					{ data: "warn-line", type: "stderr" },
					{ exitCode: 0, type: "exit" },
				],
			},
		});
		const handle = await provider.getOrCreate("proj-1", CREATE_OPTIONS);
		const session = await handle.harnessSession();

		const proc = await session.spawn({ command: "echo hi" });
		await proc.stdout.cancel();
		const stderrText = await new Response(proc.stderr).text();
		expect(stderrText).toBe("warn-line");
		expect(await proc.wait()).toEqual({ exitCode: 0 });

		const controller = new AbortController();
		const aborted = await session.spawn({
			abortSignal: controller.signal,
			command: "sleep 60",
		});
		controller.abort(new Error("turn-cancelled"));
		await aborted.kill();
		expect(state.stopCommandCalls.length).toBeGreaterThanOrEqual(1);
	});

	it("chunks files > 4 MiB via /tmp inline writes and returns null on 404 readFile", async () => {
		const { provider, state } = makeDeps();
		const handle = await provider.getOrCreate("proj-1", CREATE_OPTIONS);

		expect(
			await handle.readFile("/home/user/workspace/missing.txt"),
		).toBeNull();

		const fiveMb = new Uint8Array(5 * 1024 * 1024);
		await handle.writeFiles([
			{ content: fiveMb, path: "/tmp/large-bundle.bin" },
		]);
		const chunkWrites = state.writeFileCalls.filter((c) =>
			c.path.startsWith("/tmp/wandit-chunk-"),
		);
		expect(chunkWrites).toHaveLength(2);
	});
});

describe("CutoverSandboxProvider", () => {
	it("destroys a retiring vendor row and delegates resume() to active.getOrCreate()", async () => {
		const sessions = new FakeSandboxSessionsRepository();
		const destroyedIds: string[] = [];
		const retiringVercel: SandboxProvider = {
			destroy: async (pid) => {
				destroyedIds.push(pid);
				const live = await sessions.findLiveByProjectId(pid);
				if (live) {
					await sessions.markDestroyed(live.id);
				}
			},
			findRunning: async () => null,
			fork: async () => {
				throw new Error("unused");
			},
			getOrCreate: async () => {
				throw new Error("unused");
			},
			keepAliveIfRunning: async () => undefined,
			providerId: "vercel",
			resume: async () => {
				throw new Error("unused");
			},
			stop: async () => undefined,
		};
		const row = await sessions.insertCreating({
			organizationId: null,
			projectId: "proj-cutover",
			provider: "vercel",
			userId: "user-1",
		});
		await sessions.markRunning(row.id, {
			expiresAt: null,
			image: "vercel/sandbox/node:22",
			previewHost: "old-5173.vercel.run",
			providerSandboxId: "proj-cutover",
		});
		const boatWithSameSessions = new BoatSandboxProvider(
			sessions,
			{ restore: vi.fn(async () => undefined) },
			{
				apply: vi.fn(async () => undefined),
				contentHash: vi.fn(async () => "h"),
				replaceOldTemplateFiles: vi.fn(async () => undefined),
			},
			{ error: vi.fn(), info: vi.fn(), warn: vi.fn() },
			makeFakeBoatSdk().sdk,
			ENV,
			{ pollIntervalMs: 1, retryDelaysMs: [1] },
		);

		const router = new CutoverSandboxProvider(
			boatWithSameSessions,
			retiringVercel,
			sessions,
		);
		const handle = await router.resume("proj-cutover", CREATE_OPTIONS);

		expect(destroyedIds).toEqual(["proj-cutover"]);
		expect(handle.providerSandboxId).toBe("bx_1");
		const nextRow = await sessions.findLiveByProjectId("proj-cutover");
		expect(nextRow?.provider).toBe("boat");
	});
});
