/**
 * `SandboxProvider` on Boat.dev: one persistent Ubuntu 24.04 microVM per
 * project, stopped and resumed with disk preserved (>= 14 days at $0 compute)
 * and rebuilt from git when lost or expired. Trigger tasks and API services
 * call it through the `SANDBOX_PROVIDER` port. All `@boatdev/sdk` imports
 * stay inside this folder (vendor isolation).
 */
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";

import {
	BoatApi,
	type Command200Response,
	type CommandResponse,
	type CommandStartedResponse,
	Configuration,
	type CreateSandboxRequest,
	type CreateSandboxResponse,
	type FileListResponse,
	type FileReadResponse,
	followCommand,
	type HostPortRequest,
	type HostPortResponse,
	type NetworkPolicyRequest,
	type NetworkPolicyResponse,
	ResponseError,
	type ResumeRequest,
	type Sandbox,
	type SandboxActionResponse,
	type SandboxInfoResponse,
	type SandboxNetwork,
	type SavedSnapshotInfoResponse,
	type SavedSnapshotListResponse,
	type SavedSnapshotSavingResponse,
	type UpdateSandboxRequest,
} from "@boatdev/sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { packagerHostFor } from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { Sentry } from "@wandit/observability/node";

import { SandboxForkNotSupportedError } from "../../domain/errors/sandbox-fork-not-supported.error";
import { SandboxNotFoundError } from "../../domain/errors/sandbox-not-found.error";
import { TemplateArchiveMissingError } from "../../domain/errors/template-archive-missing.error";
import type { RepoRestorer } from "../../domain/ports/git-store";
import { REPO_RESTORER } from "../../domain/ports/git-store";
import type {
	HarnessSandboxSession,
	SandboxCreateOptions,
	SandboxExecOptions,
	SandboxExecResult,
	SandboxFile,
	SandboxHandle,
	SandboxLogger,
	SandboxNetworkPolicy,
	SandboxProvider,
	SandboxReader,
	TemplateSnapshotProvider,
} from "../../domain/ports/sandbox-provider";
import {
	HARNESS_BRIDGE_PORT,
	HARNESS_WORK_DIR,
} from "../../domain/ports/sandbox-provider";
import { requireV2Env, V2_ENV, type V2EnvSource } from "../env/v2-env";
import {
	type SandboxSessionRow,
	SandboxSessionsRepository,
	type SandboxSessionsStore,
} from "../persistence/sandbox-sessions.repository";
import {
	type BoatPortEndpoint,
	type BoatStreamFrame,
	createBoatHarnessSession,
} from "./boat-harness-session";
import { SANDBOX_DENIED_RANGES } from "./network-policy";
import {
	AGENT_BROWSER_PACKAGE,
	BOOT_RETRY_DELAYS_MS,
	buildExecScript,
	errorMessage,
	hashNetworkPolicy,
	hasUncommittedWork,
	METRO_PORT,
	resolveStartNetworkPolicy,
	SANDBOX_TIMEOUT_MS,
	shellQuote,
	TEMPLATE_SNAPSHOT_BUILD_VERSION,
	TEMPLATE_SNAPSHOT_NAME_PREFIX,
	timeoutExtensionMs,
} from "./sandbox-shared";
import { installWorkspacePackages } from "./sandbox-start";
import { TEMPLATE_INIT, type TemplateInit } from "./template-init";
import { TEMPLATE_PROFILES } from "./template-profiles";

/** Boat Public API v1 endpoint. */
const BOAT_API_BASE_URL = "https://boat.dev/api/v1";

/** Default Boat VM class: 2 vCPU / 4 GB RAM ($0.018/hr), matching Vercel's pilot tier. */
const BOAT_SANDBOX_TYPE = "small" as const;

/** Default working directory and home of Boat's non-root `user` account. */
const BOAT_WORK_DIR = "/home/user";

/** Stable image label recorded in `sandbox_sessions.image` and hashed into template snapshots. */
const BOAT_IMAGE_LABEL = `boat-node24-${BOAT_SANDBOX_TYPE}`;

/** 30 minutes in seconds, matching `SANDBOX_TIMEOUT_MS`. */
const SANDBOX_TTL_SECONDS = Math.floor(SANDBOX_TIMEOUT_MS / 1000);

/** Hard ceiling enforced by Boat's `NetworkPolicyRequest.allow`. */
// LIMIT: Boat caps `allow` at 100 entries. Upgrade: consolidate project hosts under wildcards.
const BOAT_MAX_ALLOWED_HOSTS = 100;

/** Hard ceiling enforced by Boat's synchronous `CommandRequest.timeoutSeconds`. */
// LIMIT: Boat caps synchronous `timeoutSeconds` at 600 s. Upgrade: run longer commands without timeoutMs.
const BOAT_MAX_SYNC_TIMEOUT_MS = 600_000;

/** Safe inline file cap below Boat's 5 MiB JSON body limit. */
const BOAT_INLINE_FILE_LIMIT_BYTES = 4 * 1024 * 1024;

/** Raw byte size per chunk when streaming files > 4 MiB over inline API calls. */
const BOAT_CHUNK_SIZE_BYTES = 3 * 1024 * 1024;

/** Max time to wait for a Boat VM create/resume to reach a live state, 90 s. */
const READY_POLL_TIMEOUT_MS = 90_000;

/** Poll interval while waiting for VM readiness or network enforcement, 1 s. */
const STATE_POLL_INTERVAL_MS = 1_000;

/** Max time to wait for Boat to confirm a network policy change, 30 s. */
const POLICY_ENFORCE_TIMEOUT_MS = 30_000;

/** Max time to wait for a saved template snapshot to reach `"ready"`, 10 min. */
const SNAPSHOT_SAVE_TIMEOUT_MS = 600_000;

/** Poll interval while waiting for a saved snapshot build to finish, 3 s. */
const SNAPSHOT_POLL_INTERVAL_MS = 3_000;

/** Default Boat live states where commands and file operations succeed. */
const BOAT_LIVE_STATES = new Set<string>(["ready", "idle", "running"]);

/** States where a VM is booting or restoring and polling should continue. */
const BOAT_BOOTING_STATES = new Set<string>([
	"init",
	"provisioning",
	"provisioned",
	"cloning",
]);

/** States that mean a Boat sandbox is gone or permanently unusable. */
const BOAT_DEAD_STATES = new Set<string>(["error", "cancelled"]);

/** Env keys stripped from VM base env and dev servers; Claude Code receives them over the bridge. */
const BRIDGE_ONLY_ENV_KEYS = new Set<string>([
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_CUSTOM_HEADERS",
]);

/**
 * Structural slice of `@boatdev/sdk` this provider calls.
 * Specs inject a plain fake through the constructor with zero `vi.mock`.
 */
export type BoatSandboxSdk = {
	create(
		params: {
			idempotencyKey?: string;
			createSandboxRequest: CreateSandboxRequest;
		},
		apiKey: string,
	): Promise<CreateSandboxResponse>;
	get(
		params: { sandboxId: string },
		apiKey: string,
	): Promise<SandboxInfoResponse>;
	update(
		params: { sandboxId: string; updateSandboxRequest: UpdateSandboxRequest },
		apiKey: string,
	): Promise<SandboxInfoResponse>;
	resume(
		params: { sandboxId: string; resumeRequest: ResumeRequest },
		apiKey: string,
	): Promise<SandboxActionResponse>;
	stop(
		params: { sandboxId: string },
		apiKey: string,
	): Promise<SandboxActionResponse>;
	deleteSandbox(
		params: { sandboxId: string; xAsciiConfirmDelete: string },
		apiKey: string,
	): Promise<void>;
	command(
		params: {
			sandboxId: string;
			commandRequest: {
				command: string;
				stdin?: string;
				env?: Record<string, string>;
				timeoutSeconds?: number;
				detached?: boolean;
			};
		},
		apiKey: string,
		signal?: AbortSignal,
	): Promise<Command200Response>;
	followCommand(
		sandboxId: string,
		processId: number,
		apiKey: string,
		signal?: AbortSignal,
	): AsyncIterable<BoatStreamFrame>;
	stopCommand(
		params: { sandboxId: string; processId: number },
		apiKey: string,
	): Promise<void>;
	readFile(
		params: { sandboxId: string; path: string; encoding: "base64" | "utf8" },
		apiKey: string,
	): Promise<FileReadResponse>;
	writeFile(
		params: {
			sandboxId: string;
			fileWriteRequest: {
				path: string;
				content: string;
				encoding: "base64" | "utf8";
			};
		},
		apiKey: string,
	): Promise<void>;
	listFiles(
		params: { sandboxId: string; path: string },
		apiKey: string,
	): Promise<FileListResponse>;
	hostPort(
		params: { sandboxId: string; hostPortRequest: HostPortRequest },
		apiKey: string,
	): Promise<HostPortResponse>;
	setNetworkPolicy(
		params: { sandboxId: string; networkPolicyRequest: NetworkPolicyRequest },
		apiKey: string,
	): Promise<NetworkPolicyResponse>;
	getNetworkPolicy(
		params: { sandboxId: string },
		apiKey: string,
	): Promise<NetworkPolicyResponse>;
	saveSavedSnapshot(
		params: { savedSnapshotSaveRequest: { sandboxId: string; name: string } },
		apiKey: string,
	): Promise<SavedSnapshotSavingResponse>;
	getSavedSnapshot(
		params: { name: string },
		apiKey: string,
	): Promise<SavedSnapshotInfoResponse>;
	listSavedSnapshots(apiKey: string): Promise<SavedSnapshotListResponse>;
	deleteSavedSnapshot(params: { name: string }, apiKey: string): Promise<void>;
};

/** Creates a `BoatApi` bound to one API key at call time (never cached globally). */
function boatApiFor(apiKey: string): BoatApi {
	return new BoatApi(
		new Configuration({
			accessToken: apiKey,
			basePath: BOAT_API_BASE_URL,
		}),
	);
}

/** Live `@boatdev/sdk` adapter; specs replace this via constructor injection. */
const liveBoatSandboxSdk: BoatSandboxSdk = {
	command: (params, apiKey, signal) =>
		boatApiFor(apiKey).command(
			params,
			signal !== undefined ? { signal } : undefined,
		),
	create: (params, apiKey) => boatApiFor(apiKey).create(params),
	deleteSandbox: async (params, apiKey) => {
		await boatApiFor(apiKey).deleteSandbox(params);
	},
	deleteSavedSnapshot: async (params, apiKey) => {
		await boatApiFor(apiKey).deleteSavedSnapshot(params);
	},
	followCommand: (sandboxId, processId, apiKey, signal) =>
		followCommand(boatApiFor(apiKey), sandboxId, processId, { signal }),
	get: (params, apiKey) => boatApiFor(apiKey).get(params),
	getNetworkPolicy: (params, apiKey) =>
		boatApiFor(apiKey).getNetworkPolicy(params),
	getSavedSnapshot: (params, apiKey) =>
		boatApiFor(apiKey).getSavedSnapshot(params),
	hostPort: (params, apiKey) => boatApiFor(apiKey).hostPort(params),
	listFiles: (params, apiKey) => boatApiFor(apiKey).listFiles(params),
	listSavedSnapshots: (apiKey) => boatApiFor(apiKey).listSavedSnapshots(),
	readFile: (params, apiKey) => boatApiFor(apiKey).readFile(params),
	resume: (params, apiKey) => boatApiFor(apiKey).resume(params),
	saveSavedSnapshot: (params, apiKey) =>
		boatApiFor(apiKey).saveSavedSnapshot(params),
	setNetworkPolicy: (params, apiKey) =>
		boatApiFor(apiKey).setNetworkPolicy(params),
	stop: (params, apiKey) => boatApiFor(apiKey).stop(params),
	stopCommand: async (params, apiKey) => {
		await boatApiFor(apiKey).stopCommand(params);
	},
	update: (params, apiKey) => boatApiFor(apiKey).update(params),
	writeFile: async (params, apiKey) => {
		await boatApiFor(apiKey).writeFile(params);
	},
};

/** True when Boat reports a live state ready to accept commands and file calls. */
export function isBoatLiveState(state: string): boolean {
	return BOAT_LIVE_STATES.has(state);
}

/** Extracts an HTTP status code from a Boat SDK `ResponseError` or structural error. */
export function boatHttpStatus(error: unknown): number | null {
	if (error instanceof ResponseError) {
		return error.response.status;
	}
	if (
		typeof error === "object" &&
		error !== null &&
		"response" in error &&
		typeof error.response === "object" &&
		error.response !== null &&
		"status" in error.response &&
		typeof error.response.status === "number"
	) {
		return error.response.status;
	}
	return null;
}

/** True when Boat returned 404 (sandbox, file, or snapshot missing). */
function isBoatNotFound(error: unknown): boolean {
	return boatHttpStatus(error) === 404;
}

/** True when Boat rejected a boot or snapshot call with a retryable 429 or 5xx. */
function isBoatRetryable(error: unknown): boolean {
	const status = boatHttpStatus(error);
	return status === 429 || (status !== null && status >= 500);
}

/** True when a Boat file read failed because the file exceeds the 5 MiB inline cap. */
function isBoatFileTooLarge(error: unknown): boolean {
	const status = boatHttpStatus(error);
	return status === 413 || status === 400;
}

/** Narrow type guard distinguishing a sync `CommandResponse` from `CommandStartedResponse`. */
function isCommandFinished(
	response: Command200Response,
): response is CommandResponse {
	return "exitCode" in response;
}

/** Narrow type guard for a detached `CommandStartedResponse`. */
function isCommandStarted(
	response: Command200Response,
): response is CommandStartedResponse {
	return "processId" in response && typeof response.processId === "number";
}

/**
 * Parses Boat's `hostPort` URL into bare host and `_port_auth` token.
 * Throws when Boat returned no URL or a malformed URL.
 */
export function parseBoatHostedPortUrl(rawUrl: string): BoatPortEndpoint {
	const parsed = new URL(rawUrl);
	const token = parsed.searchParams.get("_token");
	return {
		host: parsed.host,
		token: token !== null && token.length > 0 ? token : null,
	};
}

/**
 * Strips per-turn LLM proxy credentials before passing env to VM boot or dev servers.
 * Security: user SSR code in Vite/Expo must never read `ANTHROPIC_AUTH_TOKEN`.
 */
export function scrubBoatVmEnv(
	source: Record<string, string>,
): Record<string, string> {
	const scrubbed: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (!BRIDGE_ONLY_ENV_KEYS.has(key)) {
			scrubbed[key] = value;
		}
	}
	return scrubbed;
}

/**
 * Translates our domain `SandboxNetworkPolicy` into Boat's `NetworkPolicyRequest`.
 * Rejects an empty allow list or a list over Boat's 100-entry limit (never truncates).
 */
export function toBoatNetworkPolicy(
	policy: SandboxNetworkPolicy,
): NetworkPolicyRequest {
	// Security: fail closed; never map an empty allow list to open mode.
	if (policy.allowedHosts.length === 0) {
		throw new Error("Sandbox egress: an empty allowedHosts is a caller bug");
	}
	if (policy.allowedHosts.includes("*")) {
		// LIMIT: Boat open mode has no deniedRanges field; strict mode blocks unlisted hosts/CIDRs. Upgrade: use strict mode in production.
		return {
			inbound: "boat-only",
			mode: "open",
		};
	}
	if (policy.allowedHosts.length > BOAT_MAX_ALLOWED_HOSTS) {
		// Never silently truncate: dropping entries could remove the LLM proxy host.
		throw new Error(
			`Sandbox egress: ${policy.allowedHosts.length} hosts exceeds Boat's ${BOAT_MAX_ALLOWED_HOSTS}-host limit`,
		);
	}
	return {
		allow: [...policy.allowedHosts],
		inbound: "boat-only",
		mode: "allow",
	};
}

/** True when Boat confirmed the policy is active on the sandbox host. */
function isBoatPolicyEnforced(network: SandboxNetwork): boolean {
	// `pending` with `transfer` means the host firewall is active while a background restore runs.
	return (
		network.status === "enforced" ||
		(network.status === "pending" && network.pendingReason === "transfer")
	);
}

/** Converts text or raw bytes into one `Uint8Array`. */
function toBytes(content: string | Uint8Array): Uint8Array {
	return typeof content === "string"
		? new TextEncoder().encode(content)
		: content;
}

/** Sleep helper shared by polling and retry loops. */
function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Runs a single command through `bash -s` stdin on Boat so secret arguments
 * never appear in Boat's 24-hour command history.
 */
async function execBoatScript(
	sdk: BoatSandboxSdk,
	apiKey: string,
	sandboxId: string,
	command: string,
	args: string[],
	options?: SandboxExecOptions,
): Promise<SandboxExecResult> {
	const script = buildExecScript(command, args, options?.cwd);
	if (
		options?.timeoutMs !== undefined &&
		options.timeoutMs > BOAT_MAX_SYNC_TIMEOUT_MS
	) {
		throw new Error(
			`Boat exec timeoutMs (${options.timeoutMs}) exceeds Boat's ${BOAT_MAX_SYNC_TIMEOUT_MS} ms synchronous limit`,
		);
	}
	// When no timeout is given, run detached + followCommand so long installs
	// (such as starter-template or cold pnpm) never hit Boat's 30 s default.
	if (options?.timeoutMs === undefined) {
		const started = await sdk.command(
			{
				commandRequest: {
					command: "bash -s",
					detached: true,
					env: options?.env,
					stdin: script,
				},
				sandboxId,
			},
			apiKey,
			options?.signal,
		);
		if (!isCommandStarted(started)) {
			return {
				exitCode: started.exitCode ?? 1,
				stderr: started.stderr,
				stdout: started.stdout,
			};
		}
		const stdoutParts: string[] = [];
		const stderrParts: string[] = [];
		let exitCode = 0;
		const onAbort = () => {
			void sdk
				.stopCommand({ processId: started.processId, sandboxId }, apiKey)
				.catch(() => undefined);
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			for await (const frame of sdk.followCommand(
				sandboxId,
				started.processId,
				apiKey,
				options?.signal,
			)) {
				if (frame.type === "stdout" && typeof frame.data === "string") {
					stdoutParts.push(frame.data);
				} else if (frame.type === "stderr" && typeof frame.data === "string") {
					stderrParts.push(frame.data);
				} else if (frame.type === "exit") {
					exitCode = typeof frame.exitCode === "number" ? frame.exitCode : 1;
				} else if (frame.type === "error") {
					throw new Error(
						frame.message ?? "Boat command stream returned an error",
					);
				}
			}
			if (options?.signal?.aborted) {
				throw options.signal.reason ?? new Error("Command aborted");
			}
			return {
				exitCode,
				stderr: stderrParts.join(""),
				stdout: stdoutParts.join(""),
			};
		} finally {
			options?.signal?.removeEventListener("abort", onAbort);
		}
	}
	const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
	const response = await sdk.command(
		{
			commandRequest: {
				command: "bash -s",
				env: options.env,
				stdin: script,
				timeoutSeconds,
			},
			sandboxId,
		},
		apiKey,
		options.signal,
	);
	if (!isCommandFinished(response)) {
		throw new Error("Boat synchronous command unexpectedly returned detached");
	}
	return {
		exitCode: response.exitCode ?? 1,
		stderr: response.stderr,
		stdout: response.stdout,
	};
}

/**
 * Writes one file to a Boat sandbox.
 * Uses inline `writeFile` up to 4 MiB; larger files chunk via `/tmp` so they
 * work under `inbound: "boat-only"` where signed URLs answer 403.
 */
async function writeBoatFile(
	sdk: BoatSandboxSdk,
	apiKey: string,
	sandboxId: string,
	file: SandboxFile,
): Promise<void> {
	const bytes = toBytes(file.content);
	if (bytes.byteLength <= BOAT_INLINE_FILE_LIMIT_BYTES) {
		await sdk.writeFile(
			{
				fileWriteRequest: {
					content:
						typeof file.content === "string"
							? file.content
							: Buffer.from(bytes).toString("base64"),
					encoding: typeof file.content === "string" ? "utf8" : "base64",
					path: file.path,
				},
				sandboxId,
			},
			apiKey,
		);
		return;
	}
	const prefix = `/tmp/wandit-chunk-${randomUUID()}`;
	const partPaths: string[] = [];
	try {
		for (
			let offset = 0, partIndex = 0;
			offset < bytes.byteLength;
			offset += BOAT_CHUNK_SIZE_BYTES, partIndex += 1
		) {
			const slice = bytes.subarray(
				offset,
				Math.min(offset + BOAT_CHUNK_SIZE_BYTES, bytes.byteLength),
			);
			const partPath = `${prefix}-${String(partIndex).padStart(4, "0")}`;
			partPaths.push(partPath);
			await sdk.writeFile(
				{
					fileWriteRequest: {
						content: Buffer.from(slice).toString("base64"),
						encoding: "base64",
						path: partPath,
					},
					sandboxId,
				},
				apiKey,
			);
		}
		const targetDir = posix.dirname(file.path);
		const assemble = await execBoatScript(sdk, apiKey, sandboxId, "bash", [
			"-c",
			`set -e; mkdir -p -- ${shellQuote(targetDir)}; cat -- ${partPaths.map(shellQuote).join(" ")} > ${shellQuote(file.path)}`,
		]);
		if (assemble.exitCode !== 0) {
			throw new Error(
				`Failed to assemble chunked file ${file.path}: ${assemble.stderr.slice(-300)}`,
			);
		}
	} finally {
		if (partPaths.length > 0) {
			await execBoatScript(sdk, apiKey, sandboxId, "rm", [
				"-f",
				"--",
				...partPaths,
			]).catch(() => undefined);
		}
	}
}

/**
 * Reads one file from a Boat sandbox, returning null on 404.
 * Falls back to `/tmp` chunked splits when a file exceeds Boat's 5 MiB inline
 * read limit so large desktop build assets succeed under `inbound: "boat-only"`.
 */
async function readBoatFile(
	sdk: BoatSandboxSdk,
	apiKey: string,
	sandboxId: string,
	path: string,
): Promise<Uint8Array | null> {
	try {
		const res = await sdk.readFile(
			{ encoding: "base64", path, sandboxId },
			apiKey,
		);
		if (res.encoding === "base64") {
			return new Uint8Array(Buffer.from(res.content, "base64"));
		}
		return new TextEncoder().encode(res.content);
	} catch (error) {
		if (isBoatNotFound(error)) {
			return null;
		}
		if (!isBoatFileTooLarge(error)) {
			throw error;
		}
	}
	const prefix = `/tmp/wandit-read-${randomUUID()}-`;
	try {
		const split = await execBoatScript(sdk, apiKey, sandboxId, "bash", [
			"-c",
			`set -e; if [ ! -e ${shellQuote(path)} ]; then exit 44; fi; split -b ${BOAT_CHUNK_SIZE_BYTES} -d -a 4 -- ${shellQuote(path)} ${shellQuote(prefix)}; ls -1 -- ${shellQuote(prefix)}*`,
		]);
		if (split.exitCode === 44) {
			return null;
		}
		if (split.exitCode !== 0) {
			throw new Error(
				`Failed to read large file ${path}: ${split.stderr.slice(-300)}`,
			);
		}
		const partPaths = split.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		const parts: Uint8Array[] = [];
		let total = 0;
		for (const partPath of partPaths) {
			const chunkRes = await sdk.readFile(
				{ encoding: "base64", path: partPath, sandboxId },
				apiKey,
			);
			const chunk = new Uint8Array(Buffer.from(chunkRes.content, "base64"));
			parts.push(chunk);
			total += chunk.byteLength;
		}
		const combined = new Uint8Array(total);
		let offset = 0;
		for (const part of parts) {
			combined.set(part, offset);
			offset += part.byteLength;
		}
		return combined;
	} finally {
		await execBoatScript(sdk, apiKey, sandboxId, "bash", [
			"-c",
			`rm -f -- ${shellQuote(prefix)}*`,
		]).catch(() => undefined);
	}
}

/** Polls Boat until the sandbox firewall confirms the policy is enforced. */
async function waitForBoatPolicyEnforced(
	sdk: BoatSandboxSdk,
	apiKey: string,
	sandboxId: string,
	pollIntervalMs: number,
): Promise<void> {
	const deadline = Date.now() + POLICY_ENFORCE_TIMEOUT_MS;
	for (;;) {
		const res = await sdk.getNetworkPolicy({ sandboxId }, apiKey);
		if (isBoatPolicyEnforced(res.network)) {
			return;
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`Boat sandbox ${sandboxId} network policy stayed ${res.network.status} past ${POLICY_ENFORCE_TIMEOUT_MS} ms`,
			);
		}
		await sleepMs(pollIntervalMs);
	}
}

/** `SandboxHandle` over one live Boat.dev sandbox. */
class BoatSandboxHandle implements SandboxHandle {
	/**
	 * Always false on Boat: Boat policy updates never wipe an outbound proxy
	 * transform, so kept harness sessions stay valid across policy pushes.
	 */
	readonly networkPolicyReplaced = false;

	readonly networkPolicyHash: string;
	readonly workspaceDir = posix.join(BOAT_WORK_DIR, HARNESS_WORK_DIR);

	private deadlineMs: number;
	private appliedPolicy: SandboxNetworkPolicy;
	private hostGrant: Promise<void> = Promise.resolve();
	private readonly portEndpoints: Map<number, BoatPortEndpoint>;

	constructor(
		readonly projectId: string,
		readonly providerSandboxId: string,
		private readonly sdk: BoatSandboxSdk,
		private readonly apiKey: string,
		appliedPolicy: SandboxNetworkPolicy,
		initialPorts: Map<number, BoatPortEndpoint>,
		archiveAfter: Date | null,
		private readonly pollIntervalMs: number,
	) {
		this.appliedPolicy = appliedPolicy;
		this.networkPolicyHash = hashNetworkPolicy(appliedPolicy);
		this.portEndpoints = new Map(initialPorts);
		this.deadlineMs =
			archiveAfter?.getTime() ?? Date.now() + SANDBOX_TIMEOUT_MS;
	}

	async exec(
		command: string,
		args: string[],
		options?: SandboxExecOptions,
	): Promise<SandboxExecResult> {
		await this.keepAlive();
		return execBoatScript(
			this.sdk,
			this.apiKey,
			this.providerSandboxId,
			command,
			args,
			options,
		);
	}

	async writeFiles(files: SandboxFile[]): Promise<void> {
		await this.keepAlive();
		for (const file of files) {
			await writeBoatFile(this.sdk, this.apiKey, this.providerSandboxId, file);
		}
	}

	readFile(path: string): Promise<Uint8Array | null> {
		return readBoatFile(this.sdk, this.apiKey, this.providerSandboxId, path);
	}

	async listFiles(directory: string): Promise<string[]> {
		const res = await this.sdk.listFiles(
			{ path: directory, sandboxId: this.providerSandboxId },
			this.apiKey,
		);
		return res.files.map((entry) =>
			posix.join(directory, posix.basename(entry.name)),
		);
	}

	async openPort(port: number): Promise<void> {
		if (this.portEndpoints.has(port)) {
			return;
		}
		await this.resolvePort(port);
	}

	async previewUrl(port: number): Promise<string> {
		const endpoint = await this.resolvePort(port);
		// Return bare HTTPS origin without leaking the private `_token`.
		return `https://${endpoint.host}`;
	}

	/** Extends Boat's auto-stop deadline back to 30 min from now (`extendOnly`). */
	async keepAlive(): Promise<void> {
		const now = Date.now();
		if (timeoutExtensionMs(this.deadlineMs, now) === null) {
			return;
		}
		await this.sdk.update(
			{
				sandboxId: this.providerSandboxId,
				updateSandboxRequest: {
					extendOnly: true,
					ttlSeconds: SANDBOX_TTL_SECONDS,
				},
			},
			this.apiKey,
		);
		this.deadlineMs = now + SANDBOX_TIMEOUT_MS;
	}

	async setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void> {
		const request = toBoatNetworkPolicy(policy);
		const response = await this.sdk.setNetworkPolicy(
			{
				networkPolicyRequest: request,
				sandboxId: this.providerSandboxId,
			},
			this.apiKey,
		);
		if (!isBoatPolicyEnforced(response.network)) {
			await waitForBoatPolicyEnforced(
				this.sdk,
				this.apiKey,
				this.providerSandboxId,
				this.pollIntervalMs,
			);
		}
		this.appliedPolicy = policy;
	}

	async allowHost(host: string): Promise<void> {
		// Serialize concurrent grants so two calls never drop each other's host.
		const grant = this.hostGrant.then(async () => {
			const allowedHosts = [
				...new Set([...this.appliedPolicy.allowedHosts, host]),
			].sort();
			await this.setNetworkPolicy({
				allowedHosts,
				deniedRanges: this.appliedPolicy.deniedRanges,
			});
		});
		this.hostGrant = grant.catch(() => undefined);
		await grant;
	}

	async harnessSession(): Promise<HarnessSandboxSession> {
		return createBoatHarnessSession({
			defaultWorkingDirectory: BOAT_WORK_DIR,
			followProcess: (processId, signal) =>
				this.sdk.followCommand(
					this.providerSandboxId,
					processId,
					this.apiKey,
					signal,
				),
			getPorts: () => [...this.portEndpoints.keys()],
			id: this.providerSandboxId,
			readFile: (path) => this.readFile(path),
			resolvePort: (port) => this.resolvePort(port),
			setNetworkPolicy: (policy) => this.setNetworkPolicy(policy),
			startDetachedScript: async (script, cmdEnv) => {
				// Detached processes must never receive `timeoutSeconds` (10 min cap).
				const response = await this.sdk.command(
					{
						commandRequest: {
							command: "bash -s",
							detached: true,
							env: cmdEnv,
							stdin: script,
						},
						sandboxId: this.providerSandboxId,
					},
					this.apiKey,
				);
				if (!isCommandStarted(response)) {
					throw new Error("Boat detached command did not return a processId");
				}
				return response.processId;
			},
			stopProcess: (processId) =>
				this.sdk.stopCommand(
					{ processId, sandboxId: this.providerSandboxId },
					this.apiKey,
				),
			writeFile: (path, content) => this.writeFiles([{ content, path }]),
		});
	}

	/** Hosts `port` privately (`_public: false`) and caches its endpoint. */
	private async resolvePort(port: number): Promise<BoatPortEndpoint> {
		const cached = this.portEndpoints.get(port);
		if (cached !== undefined) {
			return cached;
		}
		const res = await this.sdk.hostPort(
			{
				hostPortRequest: { _public: false, port },
				sandboxId: this.providerSandboxId,
			},
			this.apiKey,
		);
		if (res.url === undefined) {
			throw new Error(
				`Boat did not return a URL when hosting port ${port} on ${this.providerSandboxId}`,
			);
		}
		const endpoint = parseBoatHostedPortUrl(res.url);
		this.portEndpoints.set(port, endpoint);
		return endpoint;
	}
}

/**
 * Boat.dev-backed `SandboxProvider` and `TemplateSnapshotProvider`.
 * Persists every transition in `sandbox_sessions`; the git store restored by
 * `RepoRestorer` remains the source of truth when a Boat disk expires (> 14 d).
 */
@Injectable()
export class BoatSandboxProvider
	implements SandboxProvider, TemplateSnapshotProvider
{
	readonly providerId = "boat";

	/** Poll interval in ms; specs inject a tiny value (e.g. 1 ms) for instant runs. */
	private readonly pollIntervalMs: number;

	/** Boot retry backoff delays; specs inject `[0]` for instant retry tests. */
	private readonly retryDelaysMs: readonly number[];

	constructor(
		@Inject(SandboxSessionsRepository)
		private readonly sessions: SandboxSessionsStore,
		@Inject(REPO_RESTORER) private readonly repoRestorer: RepoRestorer,
		@Inject(TEMPLATE_INIT) private readonly templateInit: TemplateInit,
		@Optional() private readonly logger: SandboxLogger = Sentry.logger,
		@Optional() private readonly sdk: BoatSandboxSdk = liveBoatSandboxSdk,
		@Inject(V2_ENV) private readonly envSource: V2EnvSource = env,
		@Optional()
		timing?: { pollIntervalMs?: number; retryDelaysMs?: readonly number[] },
	) {
		this.pollIntervalMs = timing?.pollIntervalMs ?? STATE_POLL_INTERVAL_MS;
		this.retryDelaysMs = timing?.retryDelaysMs ?? BOOT_RETRY_DELAYS_MS;
	}

	async getOrCreate(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle> {
		const apiKey = this.apiKey();
		const existing = await this.sessions.findLiveByProjectId(projectId);
		const row = existing ?? (await this.insertCreating(projectId, options));
		return this.start(projectId, options, row, apiKey, {
			hadLiveRow: existing !== null,
		});
	}

	async resume(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle> {
		const apiKey = this.apiKey();
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (!row) {
			throw new SandboxNotFoundError(projectId);
		}
		return this.start(projectId, options, row, apiKey, {
			hadLiveRow: true,
		});
	}

	async findRunning(projectId: string): Promise<SandboxReader | null> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row?.status !== "running" || row.providerSandboxId === null) {
			return null;
		}
		const apiKey = this.apiKey();
		const sandbox = await this.getVendorSandbox(row.providerSandboxId, apiKey);
		if (sandbox === null || !isBoatLiveState(sandbox.state)) {
			return null;
		}
		const sandboxId = sandbox.id;
		return {
			exec: (command, args, options) =>
				execBoatScript(this.sdk, apiKey, sandboxId, command, args, options),
			projectId,
			readFile: (path) => readBoatFile(this.sdk, apiKey, sandboxId, path),
			workspaceDir: posix.join(BOAT_WORK_DIR, HARNESS_WORK_DIR),
			writeFiles: async (files) => {
				for (const file of files) {
					await writeBoatFile(this.sdk, apiKey, sandboxId, file);
				}
			},
		};
	}

	async keepAliveIfRunning(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row?.status !== "running" || row.providerSandboxId === null) {
			return;
		}
		const apiKey = this.apiKey();
		const sandbox = await this.getVendorSandbox(row.providerSandboxId, apiKey);
		if (sandbox === null || !isBoatLiveState(sandbox.state)) {
			return;
		}
		const now = Date.now();
		const deadlineMs =
			sandbox.archiveAfter?.getTime() ?? now + SANDBOX_TIMEOUT_MS;
		if (timeoutExtensionMs(deadlineMs, now) === null) {
			return;
		}
		await this.sdk.update(
			{
				sandboxId: sandbox.id,
				updateSandboxRequest: {
					extendOnly: true,
					ttlSeconds: SANDBOX_TTL_SECONDS,
				},
			},
			apiKey,
		);
	}

	async stop(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (!row || row.status === "stopped") {
			return;
		}
		if (row.providerSandboxId === null) {
			await this.sessions.markError(row.id, "vendor sandbox missing at stop");
			return;
		}
		const apiKey = this.apiKey();
		const sandbox = await this.getVendorSandbox(row.providerSandboxId, apiKey);
		if (sandbox === null) {
			await this.sessions.markError(row.id, "vendor sandbox missing at stop");
			this.logger.warn("sandbox.lifecycle.missing-at-stop", {
				projectId,
				sandboxId: row.providerSandboxId,
			});
			return;
		}
		try {
			// Boat's stop snapshots asynchronously (202); if the stop fails on Boat,
			// Boat keeps the VM running only until its TTL expires.
			await this.sdk.stop({ sandboxId: sandbox.id }, apiKey);
			await this.sessions.markStopped(row.id, new Date());
			this.logLifecycle("stop", projectId, sandbox.id);
		} catch (error) {
			await this.sessions.markError(row.id, errorMessage(error));
			throw error;
		}
	}

	async destroy(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (!row) {
			return;
		}
		const apiKey = this.apiKey();
		try {
			if (row.providerSandboxId !== null) {
				try {
					await this.sdk.deleteSandbox(
						{
							sandboxId: row.providerSandboxId,
							xAsciiConfirmDelete: row.providerSandboxId,
						},
						apiKey,
					);
				} catch (error) {
					if (!isBoatNotFound(error)) {
						throw error;
					}
				}
			}
			await this.sessions.markDestroyed(row.id);
			this.logLifecycle(
				"destroy",
				projectId,
				row.providerSandboxId ?? projectId,
			);
		} catch (error) {
			await this.sessions.markError(row.id, errorMessage(error));
			throw error;
		}
	}

	/** Not built before P6 (D13). */
	fork(_projectId: string): Promise<SandboxHandle> {
		return Promise.reject(new SandboxForkNotSupportedError());
	}

	/**
	 * Builds a Boat saved snapshot for this template and harness when none is
	 * ready. Boat's Ubuntu 24.04 image pre-installs `/usr/bin/google-chrome-stable`,
	 * so this installs `agent-browser` from npm only and keeps egress locked to
	 * `registry.npmjs.org`.
	 */
	async ensureTemplateSnapshot(
		template: { framework: string; templateVersion: string },
		harness: {
			key: string;
			prepare: (sandbox: SandboxHandle) => Promise<void>;
		},
	): Promise<"exists" | "built"> {
		const apiKey = this.apiKey();
		const name = await this.templateSnapshotName(template, harness.key);
		if (await this.isSavedSnapshotReady(name, apiKey)) {
			return "exists";
		}
		// Security: builder sandbox holds no secrets and reaches only npm.
		const templatePolicy: SandboxNetworkPolicy = {
			allowedHosts: ["registry.npmjs.org"],
			deniedRanges: [...SANDBOX_DENIED_RANGES],
		};
		const created = await this.sdk.create(
			{
				createSandboxRequest: {
					labels: { wandit_template: template.framework },
					name,
					network: toBoatNetworkPolicy(templatePolicy),
					noEnv: true,
					snapshots: true,
					ttlSeconds: SANDBOX_TTL_SECONDS,
					type: BOAT_SANDBOX_TYPE,
				},
			},
			apiKey,
		);
		const sandboxId = created.sandbox.id;
		try {
			const ready = await this.waitForLiveSandbox(sandboxId, apiKey);
			await waitForBoatPolicyEnforced(
				this.sdk,
				apiKey,
				sandboxId,
				this.pollIntervalMs,
			);
			const handle = new BoatSandboxHandle(
				name,
				sandboxId,
				this.sdk,
				apiKey,
				templatePolicy,
				new Map(),
				ready.archiveAfter ?? null,
				this.pollIntervalMs,
			);
			const installAgentBrowser = await handle.exec("npm", [
				"install",
				"-g",
				AGENT_BROWSER_PACKAGE,
			]);
			if (installAgentBrowser.exitCode !== 0) {
				throw new Error(
					`Template snapshot ${name}: npm install -g ${AGENT_BROWSER_PACKAGE} exited ${installAgentBrowser.exitCode}: ${installAgentBrowser.stderr.slice(-500)}`,
				);
			}
			// Boat Ubuntu 24.04 pre-installs system Chrome with Ubuntu AppArmor support.
			const chromeProbe = await handle.exec("test", [
				"-x",
				"/usr/bin/google-chrome-stable",
			]);
			if (chromeProbe.exitCode !== 0) {
				throw new Error(
					`Template snapshot ${name}: /usr/bin/google-chrome-stable is missing from the Boat image`,
				);
			}
			await this.templateInit.apply(handle, template);
			await harness.prepare(handle);
			const commit = await handle.exec(
				"git",
				["rev-parse", "--verify", "HEAD"],
				{
					cwd: handle.workspaceDir,
				},
			);
			if (commit.exitCode !== 0) {
				throw new Error(
					`Template snapshot ${name}: the workspace has no template commit`,
				);
			}
			await this.sdk.saveSavedSnapshot(
				{ savedSnapshotSaveRequest: { name, sandboxId } },
				apiKey,
			);
			await this.waitForSavedSnapshotReady(name, apiKey);
		} finally {
			// Delete the temporary builder VM only after the saved snapshot reaches `ready` (or on failure).
			await this.sdk
				.deleteSandbox({ sandboxId, xAsciiConfirmDelete: sandboxId }, apiKey)
				.catch((deleteFailure: unknown) => {
					if (!isBoatNotFound(deleteFailure)) {
						this.logger.error("sandbox.template-snapshot.release-failed", {
							error: errorMessage(deleteFailure),
							sandboxId,
						});
					}
				});
		}
		await this.pruneOldTemplateSnapshots(template.framework, name, apiKey);
		return "built";
	}

	/** Core create / resume / rebuild flow for one project sandbox. */
	private async start(
		projectId: string,
		options: SandboxCreateOptions,
		row: SandboxSessionRow,
		apiKey: string,
		context: { hadLiveRow: boolean },
	): Promise<SandboxHandle> {
		const { mode, policy, policyHash, rejected } = resolveStartNetworkPolicy(
			options,
			this.envSource,
		);
		const vendorPolicy = toBoatNetworkPolicy(policy);
		const vmEnv = scrubBoatVmEnv(options.env);
		const requiredPorts = [
			...new Set([HARNESS_BRIDGE_PORT, options.devPort, METRO_PORT]),
		];

		let wakeReported = false;
		const reportWake = async () => {
			if (!wakeReported) {
				wakeReported = true;
				await options.onWake?.();
			}
		};
		if (row.status !== "running") {
			await reportWake();
		}

		let sandbox: Sandbox | null =
			row.providerSandboxId !== null
				? await this.getVendorSandbox(row.providerSandboxId, apiKey)
				: null;
		let created = false;
		let resumed = false;
		let templateSnapshotName: string | null = null;
		const portEndpoints = new Map<number, BoatPortEndpoint>();

		// Decide whether we reuse, resume, or rebuild from scratch.
		if (
			sandbox !== null &&
			(BOAT_DEAD_STATES.has(sandbox.state) ||
				(sandbox.dataExpiredAt !== null && sandbox.dataExpiredAt !== undefined))
		) {
			sandbox = null;
		}

		if (sandbox !== null) {
			if (BOAT_BOOTING_STATES.has(sandbox.state)) {
				sandbox = await this.waitForLiveSandbox(sandbox.id, apiKey);
				resumed = true;
			} else if (sandbox.state === "archiving") {
				sandbox = await this.waitForArchivedSandbox(sandbox.id, apiKey);
			}

			if (sandbox !== null && sandbox.state === "archived") {
				try {
					await reportWake();
					await this.resumeWithRetry(
						projectId,
						sandbox.id,
						{
							env: vmEnv,
							noEnv: true,
							ttlSeconds: SANDBOX_TTL_SECONDS,
						},
						apiKey,
					);
					sandbox = await this.waitForLiveSandbox(sandbox.id, apiKey);
					resumed = true;
				} catch (error) {
					const status = boatHttpStatus(error);
					// A 404 or 409 (expired snapshot data) triggers a clean rebuild from git.
					if (status === 404 || status === 409) {
						this.logger.warn("sandbox.lifecycle.resume-rebuild", {
							error: errorMessage(error),
							projectId,
							sandboxId: sandbox.id,
						});
						sandbox = null;
					} else {
						throw error;
					}
				}
			}
		}

		if (sandbox === null) {
			templateSnapshotName =
				options.harnessKey === undefined
					? null
					: await this.findTemplateSnapshot(
							options,
							options.harnessKey,
							apiKey,
						);
			const idempotencyKey = `wandit-create:${row.id}:${row.providerSandboxId ?? "initial"}`;
			const createBase: CreateSandboxRequest = {
				env: vmEnv,
				hostedPorts: requiredPorts.map((port) => ({ _public: false, port })),
				labels: { wandit_project: projectId },
				name: projectId,
				// Always pass explicit `network`: booting `from` a template snapshot otherwise inherits npm-only egress.
				network: vendorPolicy,
				noEnv: true,
				snapshots: true,
				ttlSeconds: SANDBOX_TTL_SECONDS,
				type: BOAT_SANDBOX_TYPE,
			};
			let createRes: CreateSandboxResponse;
			try {
				createRes = await this.createWithRetry(
					projectId,
					idempotencyKey,
					templateSnapshotName === null
						? createBase
						: { ...createBase, from: templateSnapshotName },
					apiKey,
				);
			} catch (error) {
				const status = boatHttpStatus(error);
				if (
					templateSnapshotName === null ||
					(status !== 404 && status !== 403 && status !== 400)
				) {
					throw error;
				}
				this.logger.warn("sandbox.template-snapshot.boot-failed", {
					error: errorMessage(error),
					projectId,
					snapshotId: templateSnapshotName,
				});
				templateSnapshotName = null;
				createRes = await this.createWithRetry(
					projectId,
					`${idempotencyKey}:cold`,
					createBase,
					apiKey,
				);
			}
			// Persist vendor id immediately so a mid-boot crash never leaks an untracked VM.
			await this.sessions.markProviderSandboxId(row.id, createRes.sandbox.id);
			for (const hosted of createRes.hostedPorts ?? []) {
				if (hosted.url !== undefined) {
					portEndpoints.set(hosted.port, parseBoatHostedPortUrl(hosted.url));
				}
			}
			sandbox = await this.waitForLiveSandbox(createRes.sandbox.id, apiKey);
			created = true;
		}

		const isUnfinishedBoot = !created && !resumed && row.status !== "running";
		const policyNeedsPush =
			resumed || isUnfinishedBoot || row.networkPolicyHash !== policyHash;

		const handle = new BoatSandboxHandle(
			projectId,
			sandbox.id,
			this.sdk,
			apiKey,
			policy,
			portEndpoints,
			sandbox.archiveAfter ?? null,
			this.pollIntervalMs,
		);

		try {
			if (created) {
				await reportWake();
				options.onCreated?.();
				// Wait for the host firewall to confirm enforcement before running any template/user code.
				await waitForBoatPolicyEnforced(
					this.sdk,
					apiKey,
					sandbox.id,
					this.pollIntervalMs,
				);
				this.logLifecycle(
					context.hadLiveRow ? "rebuild" : "create",
					projectId,
					sandbox.id,
					context.hadLiveRow ? "warn" : "info",
				);
				if (templateSnapshotName === null) {
					await this.templateInit.apply(handle, {
						framework: options.framework,
						templateVersion: options.templateVersion,
					});
				} else {
					this.logger.info("sandbox.template-snapshot.boot", {
						projectId,
						sandboxId: sandbox.id,
						snapshotId: templateSnapshotName,
					});
				}
				await this.repoRestorer.restore(projectId, handle);
				await this.installRestoredPackages(projectId, handle);
				await this.templateInit.replaceOldTemplateFiles(handle, options);
				for (const port of requiredPorts) {
					await handle.openPort(port);
				}
				const devEndpoint = await this.hostPortEndpoint(
					sandbox.id,
					options.devPort,
					portEndpoints,
					apiKey,
				);
				await this.bootServices(
					projectId,
					sandbox.id,
					devEndpoint.host,
					options,
					apiKey,
				);
			} else {
				if (policyNeedsPush) {
					await handle.setNetworkPolicy(policy);
				}
				if (resumed || isUnfinishedBoot) {
					await reportWake();
					this.logLifecycle(
						resumed ? "resume" : "finish-boot",
						projectId,
						sandbox.id,
						resumed ? "info" : "warn",
					);
					if (
						row.status === "creating" &&
						!(await hasUncommittedWork(handle))
					) {
						await this.repoRestorer.restore(projectId, handle);
						await this.installRestoredPackages(projectId, handle);
					}
					await this.templateInit.replaceOldTemplateFiles(handle, options);
					for (const port of requiredPorts) {
						await handle.openPort(port);
					}
					const devEndpoint = await this.hostPortEndpoint(
						sandbox.id,
						options.devPort,
						portEndpoints,
						apiKey,
					);
					await this.bootServices(
						projectId,
						sandbox.id,
						devEndpoint.host,
						options,
						apiKey,
					);
				}
			}

			const policyApplied = created || policyNeedsPush;
			this.logger[
				options.networkPolicy === undefined && mode === "open" ? "warn" : "info"
			](
				policyApplied
					? "sandbox.network-policy.applied"
					: "sandbox.network-policy.unchanged",
				{
					allowedHosts: String(policy.allowedHosts.length),
					mode: options.networkPolicy === undefined ? mode : "override",
					projectId,
					rejected: rejected.join(","),
					sandboxId: sandbox.id,
				},
			);
			if (policyApplied) {
				await this.sessions.markNetworkPolicyHash(row.id, policyHash);
			}
			if (created || resumed || isUnfinishedBoot) {
				const devEndpoint = await this.hostPortEndpoint(
					sandbox.id,
					options.devPort,
					portEndpoints,
					apiKey,
				);
				const marked = await this.sessions.markRunning(row.id, {
					expiresAt: sandbox.archiveAfter ?? null,
					image: BOAT_IMAGE_LABEL,
					previewAuthToken: devEndpoint.token,
					previewHost: devEndpoint.host,
					providerSandboxId: sandbox.id,
				});
				if (!marked) {
					this.logger.warn("sandbox.lifecycle.row-not-live", {
						projectId,
						sandboxId: sandbox.id,
					});
				}
			}
			return handle;
		} catch (error) {
			// Fresh sandboxes hold no user work and are deleted; resumed ones stop to keep their disk.
			await (created
				? this.sdk.deleteSandbox(
						{ sandboxId: sandbox.id, xAsciiConfirmDelete: sandbox.id },
						apiKey,
					)
				: this.sdk.stop({ sandboxId: sandbox.id }, apiKey)
			).catch((releaseFailure: unknown) => {
				this.logger.error("sandbox.lifecycle.release-failed", {
					error: errorMessage(releaseFailure),
					projectId,
					sandboxId: sandbox.id,
				});
			});
			await this.sessions
				.markError(row.id, errorMessage(error))
				.catch((markErrorFailure: unknown) => {
					this.logger.error("sandbox.lifecycle.mark-error-failed", {
						error: errorMessage(markErrorFailure),
						projectId,
						sandboxId: sandbox.id,
					});
				});
			throw error;
		}
	}

	/** Starts the template dev server loop (detached, no timeout) on Boat. */
	private async bootServices(
		projectId: string,
		sandboxId: string,
		previewHost: string,
		options: SandboxCreateOptions,
		apiKey: string,
	): Promise<void> {
		const commandEnv: Record<string, string> = {
			...scrubBoatVmEnv(options.env),
			HOST: "0.0.0.0",
			WANDIT_PREVIEW_HOST: previewHost,
			...(options.framework === TEMPLATE_PROFILES.mobile.framework
				? {
						EXPO_PACKAGER_PROXY_URL: `https://${packagerHostFor(projectId, requireV2Env("PREVIEW_DOMAIN", this.envSource))}`,
					}
				: {}),
		};
		const workspaceDir = posix.join(BOAT_WORK_DIR, HARNESS_WORK_DIR);
		// Detached dev loop carries no `timeoutSeconds` so it stays up for the full session.
		// LIMIT: a broken config retries every 5 s until the agent fixes it. Upgrade: back off after N fast exits.
		await this.sdk.command(
			{
				commandRequest: {
					command: "bash -s",
					detached: true,
					env: commandEnv,
					stdin: buildExecScript(
						"bash",
						["-c", `while true; do ${options.devCommand}; sleep 5; done`],
						workspaceDir,
					),
				},
				sandboxId,
			},
			apiKey,
		);
	}

	/** Installs lockfile packages after repo restore; logs and continues on failure. */
	private async installRestoredPackages(
		projectId: string,
		handle: SandboxHandle,
	): Promise<void> {
		const failure = await installWorkspacePackages(handle);
		if (failure !== null) {
			this.logger.warn("sandbox.repo-restore.install-failed", {
				error: failure,
				projectId,
				sandboxId: handle.providerSandboxId,
			});
		}
	}

	/** Resolves or creates a private Boat hosted port endpoint and caches it in `endpoints`. */
	private async hostPortEndpoint(
		sandboxId: string,
		port: number,
		endpoints: Map<number, BoatPortEndpoint>,
		apiKey: string,
	): Promise<BoatPortEndpoint> {
		const existing = endpoints.get(port);
		if (existing !== undefined) {
			return existing;
		}
		const res = await this.sdk.hostPort(
			{
				hostPortRequest: { _public: false, port },
				sandboxId,
			},
			apiKey,
		);
		if (res.url === undefined) {
			throw new Error(
				`Boat did not return a URL when hosting port ${port} on ${sandboxId}`,
			);
		}
		const endpoint = parseBoatHostedPortUrl(res.url);
		endpoints.set(port, endpoint);
		return endpoint;
	}

	/** Retries `boat.create` on 429/5xx with the same `Idempotency-Key`. */
	private async createWithRetry(
		projectId: string,
		idempotencyKey: string,
		request: CreateSandboxRequest,
		apiKey: string,
	): Promise<CreateSandboxResponse> {
		for (let attempt = 0; ; attempt += 1) {
			try {
				return await this.sdk.create(
					{ createSandboxRequest: request, idempotencyKey },
					apiKey,
				);
			} catch (error) {
				if (!isBoatRetryable(error)) {
					throw error;
				}
				const delayMs = this.retryDelaysMs[attempt];
				if (delayMs === undefined) {
					throw Object.assign(
						error instanceof Error ? error : new Error(errorMessage(error)),
						{ code: "sandbox_unavailable" },
					);
				}
				this.logger.warn("sandbox.lifecycle.boot-retry", {
					attempt: String(attempt + 1),
					delayMs: String(delayMs),
					projectId,
					status: String(boatHttpStatus(error) ?? "unknown"),
				});
				await sleepMs(delayMs);
			}
		}
	}

	/** Retries `boat.resume` on 429/5xx; tags exhaustion with `sandbox_unavailable`. */
	private async resumeWithRetry(
		projectId: string,
		sandboxId: string,
		request: ResumeRequest,
		apiKey: string,
	): Promise<void> {
		for (let attempt = 0; ; attempt += 1) {
			try {
				await this.sdk.resume({ resumeRequest: request, sandboxId }, apiKey);
				return;
			} catch (error) {
				if (!isBoatRetryable(error)) {
					throw error;
				}
				const delayMs = this.retryDelaysMs[attempt];
				if (delayMs === undefined) {
					throw Object.assign(
						error instanceof Error ? error : new Error(errorMessage(error)),
						{ code: "sandbox_unavailable" },
					);
				}
				this.logger.warn("sandbox.lifecycle.boot-retry", {
					attempt: String(attempt + 1),
					delayMs: String(delayMs),
					projectId,
					status: String(boatHttpStatus(error) ?? "unknown"),
				});
				await sleepMs(delayMs);
			}
		}
	}

	/**
	 * Polls `boat.get` until the VM enters a live state (`ready`/`idle`/`running`).
	 * Replaces SDK `waitUntilReady`, which throws on transient `archived` right after `resume`.
	 */
	private async waitForLiveSandbox(
		sandboxId: string,
		apiKey: string,
	): Promise<Sandbox> {
		const deadline = Date.now() + READY_POLL_TIMEOUT_MS;
		for (;;) {
			const res = await this.sdk.get({ sandboxId }, apiKey);
			const sandbox = res.sandbox;
			if (isBoatLiveState(sandbox.state)) {
				return sandbox;
			}
			if (BOAT_DEAD_STATES.has(sandbox.state)) {
				throw new Error(
					`Boat sandbox ${sandboxId} entered terminal state ${sandbox.state}: ${sandbox.error ?? "unknown error"}`,
				);
			}
			if (Date.now() >= deadline) {
				throw Object.assign(
					new Error(
						`Boat sandbox ${sandboxId} stayed in state ${sandbox.state} past ${READY_POLL_TIMEOUT_MS} ms`,
					),
					{ code: "sandbox_unavailable" },
				);
			}
			await sleepMs(this.pollIntervalMs);
		}
	}

	/** Polls an `archiving` sandbox until it reaches `archived` so `resume` avoids 409. */
	private async waitForArchivedSandbox(
		sandboxId: string,
		apiKey: string,
	): Promise<Sandbox | null> {
		const deadline = Date.now() + READY_POLL_TIMEOUT_MS;
		for (;;) {
			const sandbox = await this.getVendorSandbox(sandboxId, apiKey);
			if (sandbox === null || BOAT_DEAD_STATES.has(sandbox.state)) {
				return null;
			}
			if (sandbox.state === "archived" || isBoatLiveState(sandbox.state)) {
				return sandbox;
			}
			if (Date.now() >= deadline) {
				throw Object.assign(
					new Error(
						`Boat sandbox ${sandboxId} stayed archiving past ${READY_POLL_TIMEOUT_MS} ms`,
					),
					{ code: "sandbox_unavailable" },
				);
			}
			await sleepMs(this.pollIntervalMs);
		}
	}

	/** Fetches a Boat sandbox by id without waking it; returns null on 404. */
	private async getVendorSandbox(
		sandboxId: string,
		apiKey: string,
	): Promise<Sandbox | null> {
		try {
			const res = await this.sdk.get({ sandboxId }, apiKey);
			return res.sandbox;
		} catch (error) {
			if (isBoatNotFound(error)) {
				return null;
			}
			throw error;
		}
	}

	private async insertCreating(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxSessionRow> {
		try {
			return await this.sessions.insertCreating({
				organizationId: options.organizationId,
				projectId,
				provider: this.providerId,
				userId: options.ownerUserId,
			});
		} catch (error) {
			const concurrent = await this.sessions.findLiveByProjectId(projectId);
			if (!concurrent) {
				throw error;
			}
			return concurrent;
		}
	}

	private async templateSnapshotName(
		template: { framework: string; templateVersion: string },
		harnessKey: string,
	): Promise<string> {
		const key = createHash("sha256")
			.update(
				[
					TEMPLATE_SNAPSHOT_BUILD_VERSION,
					await this.templateInit.contentHash(template),
					BOAT_IMAGE_LABEL,
					harnessKey,
					AGENT_BROWSER_PACKAGE,
				].join("\n"),
			)
			.digest("hex");
		// 16 hex chars keep the name well inside Boat's 63-char saved snapshot limit.
		return `${TEMPLATE_SNAPSHOT_NAME_PREFIX}${template.framework}-${key.slice(0, 16)}`;
	}

	private async isSavedSnapshotReady(
		name: string,
		apiKey: string,
	): Promise<boolean> {
		try {
			const res = await this.sdk.getSavedSnapshot({ name }, apiKey);
			return res.snapshot.status === "ready";
		} catch (error) {
			if (isBoatNotFound(error)) {
				return false;
			}
			throw error;
		}
	}

	private async waitForSavedSnapshotReady(
		name: string,
		apiKey: string,
	): Promise<void> {
		const deadline = Date.now() + SNAPSHOT_SAVE_TIMEOUT_MS;
		for (;;) {
			const res = await this.sdk.getSavedSnapshot({ name }, apiKey);
			if (res.snapshot.status === "ready") {
				return;
			}
			if (res.snapshot.status === "failed") {
				throw new Error(`Boat saved snapshot ${name} failed`);
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`Boat saved snapshot ${name} stayed ${res.snapshot.status} past ${SNAPSHOT_SAVE_TIMEOUT_MS} ms`,
				);
			}
			await sleepMs(
				Math.min(SNAPSHOT_POLL_INTERVAL_MS, Math.max(this.pollIntervalMs, 1)),
			);
		}
	}

	/**
	 * Deletes older template snapshots of this framework when the account uses
	 * more than its included saved-snapshot allowance (extra snapshots bill daily).
	 */
	private async pruneOldTemplateSnapshots(
		framework: string,
		keepName: string,
		apiKey: string,
	): Promise<void> {
		try {
			const listed = await this.sdk.listSavedSnapshots(apiKey);
			const included = listed.allowance?.included;
			const used = listed.allowance?.used ?? listed.snapshots.length;
			if (included !== undefined && used <= included) {
				return;
			}
			const prefix = `${TEMPLATE_SNAPSHOT_NAME_PREFIX}${framework}-`;
			const older = listed.snapshots
				.filter(
					(snap) => snap.name.startsWith(prefix) && snap.name !== keepName,
				)
				.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
			for (const stale of older) {
				await this.sdk.deleteSavedSnapshot({ name: stale.name }, apiKey);
			}
		} catch (error) {
			// Pruning only saves snapshot storage cost; never fail a completed build.
			this.logger.warn("sandbox.template-snapshot.prune-failed", {
				error: errorMessage(error),
				framework,
			});
		}
	}

	/** Looks up a ready template snapshot; falls back to null on 403/404 or missing archive. */
	private async findTemplateSnapshot(
		template: { framework: string; templateVersion: string },
		harnessKey: string,
		apiKey: string,
	): Promise<string | null> {
		try {
			const name = await this.templateSnapshotName(template, harnessKey);
			return (await this.isSavedSnapshotReady(name, apiKey)) ? name : null;
		} catch (error) {
			if (!(error instanceof TemplateArchiveMissingError)) {
				this.logger.warn("sandbox.template-snapshot.lookup-failed", {
					error: errorMessage(error),
					framework: template.framework,
				});
			}
			return null;
		}
	}

	private logLifecycle(
		step: string,
		projectId: string,
		sandboxId: string,
		level: "info" | "warn" = "info",
	): void {
		this.logger[level](`sandbox.lifecycle.${step}`, {
			projectId,
			sandboxId,
		});
		Sentry.addBreadcrumb({
			category: "sandbox.lifecycle",
			data: { projectId, sandboxId },
			level: level === "warn" ? "warning" : "info",
			message: step,
		});
	}

	private apiKey(): string {
		return requireV2Env("BOAT_API_KEY", this.envSource);
	}
}
