/**
 * `SandboxProvider` on Vercel Sandbox (D1): one persistent named sandbox
 * per project in `cdg1`, resumed from its snapshot and rebuilt from the
 * template when the vendor lost it. A new sandbox boots from the template
 * snapshot when one is ready. Trigger tasks and API services call it
 * through the `SANDBOX_PROVIDER` port. All `@vercel/sandbox` /
 * `@ai-sdk/sandbox-vercel` imports live in this folder (vendor isolation).
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { HarnessV1NetworkPolicy } from "@ai-sdk/harness";
import { createVercelSandbox } from "@ai-sdk/sandbox-vercel";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
	APIError,
	type NetworkPolicy,
	Sandbox,
	type SandboxRegion,
	Snapshot,
} from "@vercel/sandbox";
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
import { SAFE_GIT_CONFIG_ARGS } from "../git/sandbox-git";
import {
	type SandboxSessionRow,
	SandboxSessionsRepository,
	type SandboxSessionsStore,
} from "../persistence/sandbox-sessions.repository";
import { buildNetworkPolicy, SANDBOX_DENIED_RANGES } from "./network-policy";
import { stripLlmProxyEnv } from "./sandbox-env";
import { installWorkspacePackages } from "./sandbox-start";
import { TEMPLATE_INIT, type TemplateInit } from "./template-init";
import { TEMPLATE_PROFILES } from "./template-profiles";

/**
 * 30 minutes after the session start. The vendor timeout is absolute,
 * not idle; `keepAlive` moves it.
 */
const SANDBOX_TIMEOUT_MS = 1_800_000;

/**
 * Smallest gap worth a vendor call, 1 minute. The vendor rejects a
 * `duration` under 1000 ms, and a call per file write would flood the API.
 */
const EXTEND_MIN_GAP_MS = 60_000;

/**
 * The ms to add so the vendor deadline sits `SANDBOX_TIMEOUT_MS` after
 * `nowMs`, or null when the gap is under `EXTEND_MIN_GAP_MS`. The vendor
 * adds to the current deadline, so a flat full timeout per call would
 * outgrow the cap.
 */
function timeoutExtensionMs(deadlineMs: number, nowMs: number): number | null {
	const extension = SANDBOX_TIMEOUT_MS - (deadlineMs - nowMs);
	// A gap under one minute is not worth a call; the vendor rejects tiny ones.
	return extension < EXTEND_MIN_GAP_MS ? null : extension;
}

/** Reserved for the Metro dev server (WANDIT-193). */
const METRO_PORT = 8081;

/** Pilot size: 2 vCPU / 4 GB, per the issue. */
const SANDBOX_VCPUS = 2;

/** Vendor managed image when `VERCEL_SANDBOX_IMAGE` is unset. */
const DEFAULT_IMAGE = "vercel/sandbox/node:22";

/** Name start of a template snapshot builder; `listSnapshots` finds the snapshot by that name. */
const TEMPLATE_SNAPSHOT_NAME_PREFIX = "wandit-template-";

/**
 * Part of the template snapshot name. Increase it when the build steps
 * change what the disk holds: `ensureTemplateSnapshot`,
 * `ArchiveTemplateInit.apply`, or `BuilderHarness.prepareSandbox`.
 * A new `AGENT_BROWSER_PACKAGE` pin needs no increase: the name hashes it.
 */
const TEMPLATE_SNAPSHOT_BUILD_VERSION = "2";

/**
 * The agent-browser CLI in the template snapshot. The agent drives Chrome
 * with it to debug its app, and the thumbnail task takes a screenshot.
 */
const AGENT_BROWSER_PACKAGE = "agent-browser@0.41.2";

/**
 * Hosts that only the template snapshot builder reaches, for the
 * agent-browser install. Never add them to `GLOBAL_ALLOWED_HOSTS`:
 * storage.googleapis.com serves every GCS bucket, so turn code could
 * send data out through it.
 */
const TEMPLATE_SNAPSHOT_INSTALL_HOSTS = [
	// The apt mirrors give the system libraries of Chrome.
	"archive.ubuntu.com",
	"security.ubuntu.com",
	// Chrome for Testing: the version list, then the browser download.
	"googlechromelabs.github.io",
	"storage.googleapis.com",
] as const;

/**
 * 30 days, the vendor default. Each boot from the snapshot resets the
 * count, so only an unused old snapshot expires. A project sandbox made
 * from it still resumes after that (checked on the vendor).
 */
const TEMPLATE_SNAPSHOT_EXPIRATION_MS = 30 * 24 * 60 * 60 * 1000;

/** One command the provider runs in the sandbox, as the SDK takes it. */
type VercelRunCommandParams = {
	args?: string[];
	cmd: string;
	cwd?: string;
	env?: Record<string, string>;
	signal?: AbortSignal;
	/** True runs the command as root. The default user is `ubuntu`, with HOME `/vercel`. */
	sudo?: boolean;
	timeoutMs?: number;
};

/** A command that ran to its end, as the SDK answers it. */
type VercelCommandFinished = {
	readonly exitCode: number;
	stderr(): Promise<string>;
	stdout(): Promise<string>;
};

/**
 * The slice of `@vercel/sandbox` `Sandbox` this provider calls. Structural
 * so specs can fake it; the real `Sandbox` class satisfies it.
 */
export type VercelSandboxInstance = {
	readonly name: string;
	/**
	 * The vendor state of the current session, for example "running". The
	 * SDK stores it at the last vendor call, so a cached instance can be old.
	 */
	readonly status: Sandbox["status"];
	/**
	 * The vendor session; `cwd` is the default working directory of the
	 * image. `networkPolicy` is the policy the vendor read back with the
	 * session, or undefined when the answer carried none. Its `runCommand`,
	 * its file calls, its `extendTimeout`, and its `snapshot` fail on a
	 * stopped session; the `Sandbox` methods resume it first.
	 */
	currentSession(): {
		readonly cwd: string;
		readonly networkPolicy: NetworkPolicy | undefined;
		runCommand(params: VercelRunCommandParams): Promise<VercelCommandFinished>;
		/** Adds `duration` ms to the current vendor deadline. */
		extendTimeout(duration: number): Promise<void>;
		writeFiles(
			files: ReadonlyArray<{ content: string | Uint8Array; path: string }>,
		): Promise<void>;
		readFileToBuffer(file: { path: string }): Promise<Uint8Array | null>;
		/**
		 * Saves the disk as a snapshot and stops the sandbox. `expiration` is
		 * in ms; the vendor counts it from the last boot from the snapshot.
		 */
		snapshot(opts: { expiration: number }): Promise<{
			readonly snapshotId: string;
		}>;
	};
	readonly expiresAt: Date | undefined;
	readonly routes: ReadonlyArray<{ readonly port: number }>;
	readonly fs: {
		readdir(path: string): Promise<string[]>;
	};
	runCommand(
		params: VercelRunCommandParams & { detached: true },
	): Promise<{ readonly cmdId: string }>;
	runCommand(params: VercelRunCommandParams): Promise<VercelCommandFinished>;
	writeFiles(
		files: ReadonlyArray<{
			content: string | Uint8Array;
			mode?: number;
			path: string;
		}>,
	): Promise<void>;
	readFileToBuffer(file: { path: string }): Promise<Uint8Array | null>;
	domain(port: number): string;
	update(params: {
		keepLastSnapshots?: {
			count: number;
			deleteEvicted?: boolean;
			expiration?: number;
		} | null;
		ports?: number[];
	}): Promise<void>;
	extendTimeout(duration: number): Promise<void>;
	/**
	 * The SDK marks this `@deprecated` in favor of `Sandbox.update`, but its
	 * implementation is `session.update({ networkPolicy })` on the live
	 * session — no restart — while `Sandbox.update` writes the sandbox
	 * config through `updateSandbox`.
	 */
	updateNetworkPolicy(policy: NetworkPolicy): Promise<NetworkPolicy>;
	/** The real SDK resolves to the final session state; we read none of it. */
	stop(): Promise<{ readonly status: string }>;
	delete(opts?: { deleteOrphanSnapshots?: boolean }): Promise<void>;
};

/** Vercel API credentials; read from env at call time, never stored. */
export type VercelCredentials = {
	projectId: string;
	teamId: string;
	token: string;
};

/**
 * Parameters the provider passes to `Sandbox.getOrCreate`. Hooks are typed
 * on `VercelSandboxInstance`, not the vendor class, so spec fakes can call
 * them without a cast. A create boots from `image` or from a snapshot
 * `source`, never both: the SDK types `image` as `never` next to `source`.
 */
export type VercelGetOrCreateParams = VercelCredentials & {
	name?: string;
	region: SandboxRegion;
	env?: Record<string, string>;
	persistent?: boolean;
	ports?: number[];
	resources?: { vcpus: number };
	timeout?: number;
	resume?: boolean;
	keepLastSnapshots?: {
		count: number;
		deleteEvicted?: boolean;
		expiration?: number;
	};
	networkPolicy?: NetworkPolicy;
	/** Fires when the call created a fresh sandbox. */
	onCreate?: (sandbox: VercelSandboxInstance) => Promise<void>;
	/** Fires when the call resumed a stopped sandbox. */
	onResume?: (sandbox: VercelSandboxInstance) => Promise<void>;
} & (
		| { image?: string; source?: undefined }
		| {
				image?: undefined;
				/** The template snapshot a new sandbox boots from; ignored when the sandbox exists. */
				source: { type: "snapshot"; snapshotId: string };
		  }
	);

/** Parameters the provider passes to `Sandbox.get`. */
export type VercelGetParams = VercelCredentials & {
	name: string;
	resume?: boolean;
};

/** Parameters the provider passes to `Snapshot.list`. */
export type VercelListSnapshotsParams = VercelCredentials & {
	/** Name of the sandbox that took the snapshots. */
	name: string;
	limit: number;
	/** "desc" answers the newest snapshot first. */
	sortOrder: "asc" | "desc";
};

/** One page of `Snapshot.list`, with the fields the provider reads. */
export type VercelSnapshotList = {
	readonly snapshots: ReadonlyArray<{
		readonly id: string;
		/** Only a "created" snapshot can boot a sandbox. */
		readonly status: "created" | "deleted" | "failed";
	}>;
};

/**
 * Wraps the static `Sandbox` and `Snapshot` entry points the provider uses.
 * The default is the real SDK; specs inject a fake through the constructor.
 */
export type VercelSandboxSdk = {
	get(params: VercelGetParams): Promise<VercelSandboxInstance>;
	getOrCreate(params: VercelGetOrCreateParams): Promise<VercelSandboxInstance>;
	listSnapshots(params: VercelListSnapshotsParams): Promise<VercelSnapshotList>;
};

/** The live binding; a spec replaces it through the constructor. */
const vercelSandboxSdk: VercelSandboxSdk = {
	get: (params) => Sandbox.get(params),
	getOrCreate: (params) => Sandbox.getOrCreate(params),
	listSnapshots: (params) => Snapshot.list(params),
};

/** The project root: the harness work dir under the vendor default cwd. */
function workspaceDirOf(sandbox: VercelSandboxInstance): string {
	return posix.join(sandbox.currentSession().cwd, HARNESS_WORK_DIR);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// One command, run to its end. The handle runs it on the sandbox, which
// resumes a stopped session; the `findRunning` reader runs it on the
// session, which does not.
async function runCommandToEnd(
	runner: {
		runCommand(params: VercelRunCommandParams): Promise<VercelCommandFinished>;
	},
	command: string,
	args: string[],
	options?: SandboxExecOptions,
): Promise<SandboxExecResult> {
	const finished = await runner.runCommand({
		args,
		cmd: command,
		cwd: options?.cwd,
		env: options?.env,
		signal: options?.signal,
		timeoutMs: options?.timeoutMs,
	});
	return {
		exitCode: finished.exitCode,
		stderr: await finished.stderr(),
		stdout: await finished.stdout(),
	};
}

/** The vendor answers 404 when the named sandbox is gone. */
function isSandboxNotFound(error: unknown): boolean {
	return error instanceof APIError && error.response.status === 404;
}

/**
 * A 4xx answer from the vendor, except a 429. A create from a deleted
 * snapshot gets one; the vendor does not document which code.
 */
function isVendorClientError(error: unknown): boolean {
	return (
		error instanceof APIError &&
		error.response.status >= 400 &&
		error.response.status < 500 &&
		// A 429 is a rate limit, not a refused snapshot. An image boot then
		// asks for the same vCPUs again and gets a 429 too.
		error.response.status !== 429
	);
}

/**
 * The base waits between the boot attempts of `start`, 30 s in all before jitter.
 * The SDK retries for about 1.2 s only, and gives up at once on a Retry-After above
 * 20 s. The vendor asks a rate-limited caller to retry shortly.
 */
const BOOT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000] as const;

// Spreads retries across +/- 25% of the base wait to avoid a thundering herd on vendor 429/5xx.
function jitteredRetryDelayMs(baseMs: number): number {
	const factor = 0.75 + Math.random() * 0.5;
	return Math.round(baseMs * factor);
}

/**
 * Max live sandbox handles cached per provider process. Caps long-lived
 * `harness-host` memory by evicting the least-recently-used handle.
 */
export const MAX_LIVE_SANDBOX_CACHE = 200;

/**
 * Builds the detached bash loop for the dev server. Uses a lockfile guard so
 * duplicate boots exit cleanly, backs off exponentially (2 s to 60 s) on fast
 * exits, and stops after 10 consecutive fast crashes so broken projects cannot
 * burn sandbox CPU indefinitely.
 */
export function buildDevServerLoopScript(devCommand: string): string {
	return [
		"if command -v flock >/dev/null 2>&1; then exec 9>/tmp/wandit-dev-server.lock && flock -n 9 || exit 0; fi",
		"fails=0; delay=2",
		`while true; do started=$(date +%s); ${devCommand}; elapsed=$(( $(date +%s) - started )); if [ "$elapsed" -ge 10 ]; then fails=0; delay=2; else fails=$((fails + 1)); if [ "$fails" -ge 10 ]; then exit 1; fi; sleep "$delay"; delay=$((delay * 2)); if [ "$delay" -gt 60 ]; then delay=60; fi; continue; fi; sleep "$delay"; done`,
	].join("; ");
}

/**
 * True when the workspace repository has uncommitted changes. False when it
 * is clean, or when git fails because the disk has no repository yet.
 * A dead create has a clean template commit, so only a resumed disk is dirty.
 */
async function hasUncommittedWork(
	handle: Pick<SandboxHandle, "exec" | "workspaceDir">,
): Promise<boolean> {
	const result = await handle.exec(
		"git",
		[...SAFE_GIT_CONFIG_ARGS, "status", "--porcelain"],
		{ cwd: handle.workspaceDir },
	);
	return result.exitCode === 0 && result.stdout.trim() !== "";
}

/** `SandboxHandle` over one live vendor sandbox. */
class VercelSandboxHandle implements SandboxHandle {
	/**
	 * Ports currently exposed. `update({ports})` replaces the full set, so
	 * this cache tracks what the sandbox opened beyond its create ports.
	 */
	private readonly openedPorts: Set<number>;

	/**
	 * Vendor expiry deadline in ms. `extendTimeout` adds to the current
	 * deadline, so each activity requests only the gap back to a full
	 * timeout — a flat `SANDBOX_TIMEOUT_MS` per call would outgrow the cap.
	 */
	private deadlineMs: number;

	/**
	 * The egress policy now applied to the live sandbox. `allowHost` merges a
	 * new host into it and re-applies. `start` seeds it with the create-time
	 * policy.
	 */
	private appliedPolicy: SandboxNetworkPolicy;

	/**
	 * The live harness session, once `harnessSession` created one. `allowHost`
	 * routes through it so the proxy auth transformation survives; null before
	 * a session exists.
	 */
	private liveHarnessSession: HarnessSandboxSession | null = null;

	/**
	 * The last `allowHost` push. The next call chains on it, so its merge
	 * reads the policy that the push before it applied.
	 */
	private hostGrant: Promise<void> = Promise.resolve();

	/** See `SandboxHandle`. `start` sets it after its raw policy push. */
	networkPolicyReplaced = false;

	/** See `SandboxHandle`. The start policy; `allowHost` does not change it. */
	readonly networkPolicyHash: string;

	readonly workspaceDir: string;

	constructor(
		readonly projectId: string,
		private readonly sandbox: VercelSandboxInstance,
		appliedPolicy: SandboxNetworkPolicy,
	) {
		this.workspaceDir = workspaceDirOf(sandbox);
		this.openedPorts = new Set(sandbox.routes.map((route) => route.port));
		this.deadlineMs =
			sandbox.expiresAt?.getTime() ?? Date.now() + SANDBOX_TIMEOUT_MS;
		this.appliedPolicy = appliedPolicy;
		this.networkPolicyHash = hashNetworkPolicy(appliedPolicy);
	}

	get providerSandboxId(): string {
		return this.sandbox.name;
	}

	async exec(
		command: string,
		args: string[],
		options?: SandboxExecOptions,
	): Promise<SandboxExecResult> {
		await this.keepAlive();
		return runCommandToEnd(this.sandbox, command, args, options);
	}

	async writeFiles(files: SandboxFile[]): Promise<void> {
		await this.keepAlive();
		await this.sandbox.writeFiles(files);
	}

	async readFile(path: string): Promise<Uint8Array | null> {
		const buffer = await this.sandbox.readFileToBuffer({ path });
		return buffer === null ? null : new Uint8Array(buffer);
	}

	async listFiles(directory: string): Promise<string[]> {
		const names = await this.sandbox.fs.readdir(directory);
		return names.map((name) => posix.join(directory, name));
	}

	async openPort(port: number): Promise<void> {
		if (this.openedPorts.has(port)) {
			return;
		}
		this.openedPorts.add(port);
		await this.sandbox.update({ ports: [...this.openedPorts] });
	}

	async previewUrl(port: number): Promise<string> {
		// The vendor builds the URL; callers must never assemble one.
		return this.sandbox.domain(port);
	}

	/** Tops the vendor timeout back up to `SANDBOX_TIMEOUT_MS` from now. */
	async keepAlive(): Promise<void> {
		const now = Date.now();
		const extension = timeoutExtensionMs(this.deadlineMs, now);
		if (extension === null) {
			return;
		}
		await this.sandbox.extendTimeout(extension);
		this.deadlineMs = now + SANDBOX_TIMEOUT_MS;
	}

	async setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void> {
		await this.applyPolicy(policy);
	}

	async allowHost(host: string): Promise<void> {
		// Two grants can overlap in one turn (the keep-alive tick and the
		// `request_network_host` tool). Without the chain, the later push
		// drops the host of the earlier one.
		const grant = this.hostGrant.then(async () => {
			// Merge the host into the current allow list, deduped and sorted, and
			// keep the deny ranges. A repeated grant maps to the same policy.
			const allowedHosts = [
				...new Set([...this.appliedPolicy.allowedHosts, host]),
			].sort();
			await this.applyPolicy({
				allowedHosts,
				deniedRanges: this.appliedPolicy.deniedRanges,
			});
		});
		// The caller gets the error of its own grant; the chain only waits.
		this.hostGrant = grant.catch(() => undefined);
		await grant;
	}

	/**
	 * Applies `policy` to the live sandbox and remembers it. It prefers the
	 * harness session's `setNetworkPolicy`, which keeps the proxy auth
	 * transformation the session added. Before a session exists it writes the
	 * raw vendor policy directly.
	 */
	private async applyPolicy(policy: SandboxNetworkPolicy): Promise<void> {
		const session = this.liveHarnessSession;
		if (session?.setNetworkPolicy !== undefined) {
			// Call as a method so the session stays the receiver.
			await session.setNetworkPolicy(toHarnessNetworkPolicy(policy));
		} else {
			await this.sandbox.updateNetworkPolicy(toVendorNetworkPolicy(policy));
		}
		this.appliedPolicy = policy;
	}

	async harnessSession(): Promise<HarnessSandboxSession> {
		// `{ sandbox }` wraps this sandbox; a sessionId/identity settings path
		// would let the adapter create a second sandbox of its own.
		// SAFETY: vercelSandboxSdk returns real Sandbox instances; the spec
		// that injects a fake also mocks createVercelSandbox.
		const provider = createVercelSandbox({
			sandbox: this.sandbox as Sandbox,
		});
		const session = await provider.createSession();
		// `allowHost` mid-turn routes policy updates through this session, so
		// the proxy auth transformation the SDK adds next stays in place.
		this.liveHarnessSession = session;
		return session;
	}
}

/**
 * Vercel-backed `SandboxProvider`. Persists every transition in
 * `sandbox_sessions`; the vendor snapshot is only a disk cache — the git
 * copy restored by `RepoRestorer` is the source of truth.
 */
@Injectable()
export class VercelSandboxProvider
	implements SandboxProvider, TemplateSnapshotProvider
{
	readonly providerId = "vercel";

	/** Project → live vendor sandbox (LRU-capped at MAX_LIVE_SANDBOX_CACHE), to skip a vendor `get` on stop/destroy. */
	private readonly live = new Map<string, VercelSandboxInstance>();

	constructor(
		// The Pick type, not the class: specs pass the fake without a cast.
		@Inject(SandboxSessionsRepository)
		private readonly sessions: SandboxSessionsStore,
		@Inject(REPO_RESTORER) private readonly repoRestorer: RepoRestorer,
		@Inject(TEMPLATE_INIT) private readonly templateInit: TemplateInit,
		@Optional() private readonly logger: SandboxLogger = Sentry.logger,
		@Optional() private readonly sdk: VercelSandboxSdk = vercelSandboxSdk,
		@Inject(V2_ENV) private readonly envSource: V2EnvSource = env,
	) {}

	async getOrCreate(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle> {
		const credentials = this.credentials();
		const existing = await this.sessions.findLiveByProjectId(projectId);
		const row = existing ?? (await this.insertCreating(projectId, options));
		return this.start(projectId, options, row, credentials, {
			hadLiveRow: existing !== null,
		});
	}

	async resume(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle> {
		const credentials = this.credentials();
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (!row) {
			throw new SandboxNotFoundError(projectId);
		}
		return this.start(projectId, options, row, credentials, {
			hadLiveRow: true,
		});
	}

	async findRunning(projectId: string): Promise<SandboxReader | null> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		// Only a running row can have a live vendor sandbox. A stopped one
		// stays stopped: this path has no env to boot the dev server with.
		if (row?.status !== "running") {
			return null;
		}
		// Not the `live` cache: its status can be old. The row can lag the
		// vendor too, because the vendor timeout stops a sandbox and writes
		// no row.
		const sandbox = await this.getVendorSandbox(projectId);
		if (sandbox?.status !== "running") {
			this.live.delete(projectId);
			return null;
		}
		// The session fails on a stop between this check and a call; it
		// never resumes. No `keepAlive`: turns and the preview own the vendor
		// deadline, and a read must not keep a sandbox alive.
		const session = sandbox.currentSession();
		return {
			exec: (command, args, options) =>
				runCommandToEnd(session, command, args, options),
			projectId,
			readFile: async (path) => {
				const buffer = await session.readFileToBuffer({ path });
				return buffer === null ? null : new Uint8Array(buffer);
			},
			workspaceDir: workspaceDirOf(sandbox),
			writeFiles: (files) => session.writeFiles(files),
		};
	}

	async keepAliveIfRunning(projectId: string): Promise<void> {
		// Not the `live` cache: its status and deadline can be old. This read
		// never resumes a stopped sandbox.
		const sandbox = await this.getVendorSandbox(projectId);
		if (sandbox?.status !== "running") {
			this.live.delete(projectId);
			return;
		}
		const now = Date.now();
		// An answer with no deadline counts as full, so no time is bought.
		const extension = timeoutExtensionMs(
			sandbox.expiresAt?.getTime() ?? now + SANDBOX_TIMEOUT_MS,
			now,
		);
		if (extension === null) {
			return;
		}
		// The session call, not `Sandbox.extendTimeout`: the session fails on a
		// stop after the read, but the `Sandbox` method resumes the sandbox.
		await sandbox.currentSession().extendTimeout(extension);
	}

	async stop(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (!row || row.status === "stopped") {
			this.live.delete(projectId);
			return;
		}
		const sandbox = await this.findSandbox(projectId);
		if (!sandbox) {
			this.live.delete(projectId);
			// The vendor lost the sandbox: mark the row error; the next
			// getOrCreate starts a new row.
			await this.sessions.markError(row.id, "vendor sandbox missing at stop");
			this.logger.warn("sandbox.lifecycle.missing-at-stop", {
				projectId,
				sandboxId: row.providerSandboxId ?? "",
			});
			return;
		}
		try {
			await sandbox.stop();
			await this.sessions.markStopped(row.id, new Date());
			this.logLifecycle("stop", projectId, sandbox.name);
		} catch (error) {
			await this.sessions.markError(row.id, errorMessage(error));
			throw error;
		} finally {
			this.live.delete(projectId);
		}
	}

	async destroy(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (!row) {
			this.live.delete(projectId);
			return;
		}
		const sandbox = await this.findSandbox(projectId);
		try {
			if (sandbox) {
				await sandbox.delete({ deleteOrphanSnapshots: true });
			}
			await this.sessions.markDestroyed(row.id);
			this.logLifecycle(
				"destroy",
				projectId,
				sandbox?.name ?? row.providerSandboxId ?? projectId,
			);
		} catch (error) {
			await this.sessions.markError(row.id, errorMessage(error));
			throw error;
		} finally {
			this.live.delete(projectId);
		}
	}

	/** Not built before P6 (D13). */
	fork(_projectId: string): Promise<SandboxHandle> {
		return Promise.reject(new SandboxForkNotSupportedError());
	}

	/**
	 * Builds the template snapshot of this template, image, and harness when
	 * none is ready. A new project sandbox then boots with the template, its
	 * packages, the harness, and agent-browser with its Chrome already on
	 * disk. The `template-snapshot` task calls it; a failure throws and
	 * leaves no snapshot.
	 */
	async ensureTemplateSnapshot(
		template: { framework: string; templateVersion: string },
		harness: {
			/** `BuilderHarness.bootstrapKey`; part of the snapshot name. */
			key: string;
			/** `BuilderHarness.prepareSandbox`; installs the harness. */
			prepare: (sandbox: SandboxHandle) => Promise<void>;
		},
	): Promise<"exists" | "built"> {
		const image = this.image();
		const name = await this.templateSnapshotName(template, image, harness.key);
		if ((await this.readySnapshotId(name)) !== null) {
			return "exists";
		}
		// A crashed build leaves its sandbox with no snapshot. Delete it, so
		// the new build gets the name.
		await (await this.getVendorSandbox(name))?.delete();
		// The build holds no secret and no user code. The template and the
		// harness install only npm packages, so the npm registry is their only host.
		const templatePolicy: SandboxNetworkPolicy = {
			allowedHosts: ["registry.npmjs.org"],
			deniedRanges: [...SANDBOX_DENIED_RANGES],
		};
		// The agent-browser install runs first and also needs apt and Chrome for Testing.
		const installPolicy: SandboxNetworkPolicy = {
			allowedHosts: [
				...templatePolicy.allowedHosts,
				...TEMPLATE_SNAPSHOT_INSTALL_HOSTS,
			],
			deniedRanges: templatePolicy.deniedRanges,
		};
		const sandbox = await this.sdk.getOrCreate({
			...this.credentials(),
			image,
			name,
			networkPolicy: toVendorNetworkPolicy(installPolicy),
			// Not persistent: a persistent sandbox takes a snapshot at each stop,
			// so a crashed build would leave a half-built snapshot.
			persistent: false,
			region: "cdg1",
			resources: { vcpus: SANDBOX_VCPUS },
			timeout: SANDBOX_TIMEOUT_MS,
		});
		// The handle methods resume a stopped session on an empty disk. The
		// installs, the check, and the snapshot use this first session, so a
		// lost disk fails the build and never becomes the shared snapshot.
		const session = sandbox.currentSession();
		try {
			const handle = new VercelSandboxHandle(name, sandbox, installPolicy);
			const installSteps = [
				// The vendor firewall allows a host only over HTTPS, and the image
				// lists its apt mirrors with http://.
				{
					args: [
						"-i",
						"s#http://#https://#g",
						"/etc/apt/sources.list.d/ubuntu.sources",
					],
					cmd: "sed",
					sudo: true,
				},
				// The npm prefix belongs to the default user, so no sudo.
				{ args: ["install", "-g", AGENT_BROWSER_PACKAGE], cmd: "npm" },
				// Not sudo: as root, Chrome lands under /root. The agent runs the
				// CLI as the default user, so it looks under /vercel. The CLI calls
				// sudo for apt itself.
				{ args: ["install", "--with-deps"], cmd: "agent-browser" },
			] satisfies VercelRunCommandParams[];
			for (const step of installSteps) {
				const result = await session.runCommand(step);
				if (result.exitCode !== 0) {
					// The last 500 characters of stderr hold the cause and keep the log short.
					throw new Error(
						`Template snapshot ${name}: "${step.cmd} ${step.args.join(" ")}" exited ${result.exitCode}: ${(await result.stderr()).slice(-500)}`,
					);
				}
			}
			// Security: the template and harness install code runs next. It must
			// not reach the install hosts.
			await handle.setNetworkPolicy(templatePolicy);
			await this.templateInit.apply(handle, template);
			await harness.prepare(handle);
			const commit = await session.runCommand({
				args: ["rev-parse", "--verify", "HEAD"],
				cmd: "git",
				cwd: handle.workspaceDir,
			});
			if (commit.exitCode !== 0) {
				throw new Error(
					`Template snapshot ${name}: the workspace has no template commit`,
				);
			}
			// The snapshot stops the sandbox.
			await session.snapshot({ expiration: TEMPLATE_SNAPSHOT_EXPIRATION_MS });
		} catch (error) {
			await sandbox.delete().catch((deleteFailure: unknown) => {
				this.logger.error("sandbox.template-snapshot.release-failed", {
					error: errorMessage(deleteFailure),
					sandboxId: name,
				});
			});
			throw error;
		}
		// LIMIT: the stopped builder of each old name stays in the vendor list;
		// it runs no compute. Upgrade: delete the builders of old names here.
		return "built";
	}

	/**
	 * The vendor `getOrCreate` of `start`, tried again after a 429 or a 5xx.
	 * When the last attempt fails the same way, the error gets the code
	 * `sandbox_unavailable`. The builder turn writes it as the failure code.
	 */
	private async bootWithRetry(
		projectId: string,
		params: VercelGetOrCreateParams,
	): Promise<VercelSandboxInstance> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.sdk.getOrCreate(params);
			} catch (error) {
				// Only a 429 rate limit or a 5xx can pass on a later attempt.
				if (
					!(error instanceof APIError) ||
					(error.response.status !== 429 && error.response.status < 500)
				) {
					throw error;
				}
				const baseDelayMs = BOOT_RETRY_DELAYS_MS[attempt];
				if (baseDelayMs === undefined) {
					// The turn catch reads `code`. Without it, a vendor outage counts as our bug.
					throw Object.assign(error, { code: "sandbox_unavailable" });
				}
				const delayMs = jitteredRetryDelayMs(baseDelayMs);
				this.logger.warn("sandbox.lifecycle.boot-retry", {
					attempt: String(attempt + 1),
					delayMs: String(delayMs),
					projectId,
					status: String(error.response.status),
				});
				await new Promise<void>((resolve) => {
					setTimeout(resolve, delayMs);
				});
			}
		}
	}

	/**
	 * The shared get/resume flow: the vendor `getOrCreate` resumes a stopped
	 * sandbox, no-ops on a live one, and creates — firing `onCreate` — when
	 * the named sandbox is gone (`not_found` or an expired snapshot).
	 */
	private async start(
		projectId: string,
		options: SandboxCreateOptions,
		row: SandboxSessionRow,
		credentials: VercelCredentials,
		context: { hadLiveRow: boolean },
	): Promise<SandboxHandle> {
		const image = this.image();
		// Specs pass a subset of the env; the zod default sets it in production.
		const mode = this.envSource.V2_SANDBOX_EGRESS_MODE ?? "strict";
		const org = this.envSource.CODE_STORAGE_ORG ?? null;
		const assetHost = this.envSource.R2_PUBLIC_BASE_URL
			? new URL(this.envSource.R2_PUBLIC_BASE_URL).hostname
			: null;
		if (
			mode === "strict" &&
			options.networkPolicy === undefined &&
			!options.env.ANTHROPIC_BASE_URL
		) {
			// A sandbox with no reachable proxy can never run a turn.
			throw new Error(
				"Sandbox env lacks ANTHROPIC_BASE_URL; the egress policy needs the proxy host",
			);
		}
		// WANDIT-283: the only Supabase host is the project's own. The caller
		// passes `backendUrl` only while the backend is active. So a new
		// active backend reaches the policy on the next turn. A value that is
		// not a URL gives no backend host.
		const backendUrl = options.backendUrl;
		const backendHost =
			backendUrl !== undefined && URL.canParse(backendUrl)
				? new URL(backendUrl).hostname
				: null;
		const built: ReturnType<typeof buildNetworkPolicy> = options.networkPolicy
			? { policy: options.networkPolicy, rejected: [] }
			: buildNetworkPolicy({
					assetHost,
					backendHost,
					connectorHosts: [],
					gitHost: org ? `${org}.code.storage` : null,
					mode,
					// Layer 3: the project's approved hosts. `buildNetworkPolicy`
					// drops any that fail validation into `rejected`.
					projectHosts: options.networkAllowedHosts ?? [],
					proxyBaseUrl: options.env.ANTHROPIC_BASE_URL ?? "",
				});
		const vendorPolicy = toVendorNetworkPolicy(built.policy);
		const policyHash = hashNetworkPolicy(built.policy);
		// A new or stopped row boots for sure: report it before the vendor
		// call, so the progress card moves at once. A running row reports
		// only when the vendor created or resumed anyway (below).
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
		// The vendor reads a boot source only on a create, so a running row
		// skips the lookup: a warm turn makes no extra vendor call.
		let templateSnapshotId =
			row.status === "running" || options.harnessKey === undefined
				? null
				: await this.findTemplateSnapshot(options, image, options.harnessKey);
		let created = false;
		let resumed = false;
		const bootParams = {
			...credentials,
			env: options.env,
			keepLastSnapshots: { count: 1 },
			name: projectId,
			networkPolicy: vendorPolicy,
			persistent: true,
			// The builder-turn task passes `HARNESS_BRIDGE_PORT` to the
			// adapter as `port`; the create call only opens it.
			ports: [...new Set([HARNESS_BRIDGE_PORT, options.devPort, METRO_PORT])],
			region: "cdg1",
			resources: { vcpus: SANDBOX_VCPUS },
			resume: true,
			timeout: SANDBOX_TIMEOUT_MS,
			onCreate: async () => {
				created = true;
			},
			onResume: async () => {
				resumed = true;
			},
		} satisfies VercelGetOrCreateParams;
		let sandbox: VercelSandboxInstance;
		try {
			sandbox = await this.bootWithRetry(
				projectId,
				templateSnapshotId === null
					? { ...bootParams, image }
					: {
							...bootParams,
							source: { snapshotId: templateSnapshotId, type: "snapshot" },
						},
			);
		} catch (error) {
			if (templateSnapshotId === null || !isVendorClientError(error)) {
				throw error;
			}
			// The snapshot only saves time. When the vendor refuses it, for
			// example after a delete, the sandbox boots from the image.
			this.logger.warn("sandbox.template-snapshot.boot-failed", {
				error: errorMessage(error),
				projectId,
				snapshotId: templateSnapshotId,
			});
			templateSnapshotId = null;
			sandbox = await this.bootWithRetry(projectId, { ...bootParams, image });
		}
		this.cacheLiveSandbox(projectId, sandbox);
		const handle = new VercelSandboxHandle(projectId, sandbox, built.policy);
		// A start that died after the vendor call leaves a row that is not
		// `running`. The vendor sandbox runs. This start finishes that boot
		// like a resume, or the preview stays at 409.
		// LIMIT: a live start in another process looks the same as a dead one.
		// A publish starts without the project lock. During the boot of a turn
		// or a wake, it boots the sandbox a second time. On a `creating` row it
		// restores again, and it starts a second dev loop that retries every
		// 5 s. It also marks the row `running` before the first boot ends.
		// A start that died after `bootServices` also gets a second loop. So
		// does a failed stop: it marks the row `error` while the loop runs. A
		// dead rebuild of a `stopped` row finishes without the restore and
		// keeps the template.
		// A dead resume of a `running` row stays `running`, so no later
		// start finishes its boot.
		// Upgrade: a boot lease on the row, and a dev port probe before the loop.
		const isUnfinishedBoot = !created && !resumed && row.status !== "running";
		// The row keeps the digest of the policy last pushed to the vendor. A
		// plain reuse with the same digest skips the update: one vendor round
		// trip less per warm turn. A resume and an unfinished boot always push,
		// because the vendor may keep the policy of the snapshot. The harness
		// session composes its policy from the vendor read-back and reads a
		// missing one as allow-all, so a read-back without a policy also gets
		// the push.
		const policyApplied =
			created ||
			resumed ||
			isUnfinishedBoot ||
			row.networkPolicyHash !== policyHash ||
			sandbox.currentSession().networkPolicy === undefined;
		try {
			if (created) {
				await reportWake();
				options.onCreated?.();
				// A live row means the vendor lost the sandbox — this is a rebuild.
				this.logLifecycle(
					context.hadLiveRow ? "rebuild" : "create",
					projectId,
					sandbox.name,
					context.hadLiveRow ? "warn" : "info",
				);
				// The template snapshot already holds the template, its packages,
				// its commit, and the harness install.
				if (templateSnapshotId === null) {
					await this.templateInit.apply(handle, {
						framework: options.framework,
						templateVersion: options.templateVersion,
					});
				} else {
					this.logger.info("sandbox.template-snapshot.boot", {
						projectId,
						sandboxId: sandbox.name,
						snapshotId: templateSnapshotId,
					});
				}
				await this.repoRestorer.restore(projectId, handle);
				await this.installRestoredPackages(projectId, handle);
				// The restored repo can bring back an old template file.
				await this.templateInit.replaceOldTemplateFiles(handle, options);
				await this.bootServices(projectId, sandbox, options);
			} else {
				if (policyApplied) {
					// A changed allow list reaches a live sandbox only through an
					// update call, and it needs no restart. It runs before
					// bootServices, or the dev command starts under the stored
					// policy.
					await sandbox.updateNetworkPolicy(vendorPolicy);
					// The push has no proxy run-token rule. A kept harness session
					// that added one must not serve this turn.
					handle.networkPolicyReplaced = true;
				}
				if (resumed || isUnfinishedBoot) {
					await reportWake();
					this.logLifecycle(
						resumed ? "resume" : "finish-boot",
						projectId,
						sandbox.name,
						resumed ? "info" : "warn",
					);
					// A `creating` row with a vendor sandbox follows a dead or failed
					// start, so the disk can lack the repository. Without the restore,
					// the preview shows the template. A resumed disk can hold the
					// uncommitted work of a failed turn: the reset would delete it.
					if (
						row.status === "creating" &&
						!(await hasUncommittedWork(handle))
					) {
						await this.repoRestorer.restore(projectId, handle);
						await this.installRestoredPackages(projectId, handle);
					}
					// A sandbox from before the template fix still holds the old files.
					await this.templateInit.replaceOldTemplateFiles(handle, options);
					await this.bootServices(projectId, sandbox, options);
				}
			}
			this.logger[
				options.networkPolicy === undefined && mode === "open" ? "warn" : "info"
			](
				policyApplied
					? "sandbox.network-policy.applied"
					: "sandbox.network-policy.unchanged",
				{
					projectId,
					sandboxId: sandbox.name,
					mode: options.networkPolicy === undefined ? mode : "override",
					allowedHosts: String(built.policy.allowedHosts.length),
					rejected: built.rejected.join(","),
				},
			);
			if (policyApplied) {
				await this.sessions.markNetworkPolicyHash(row.id, policyHash);
			}
			// A plain reuse reports neither hook: the row already carries the
			// vendor fields, so writing again would only add log noise.
			if (created || resumed || isUnfinishedBoot) {
				const marked = await this.sessions.markRunning(row.id, {
					expiresAt: sandbox.expiresAt ?? null,
					image,
					previewHost: this.previewHost(sandbox, options.devPort),
					providerSandboxId: sandbox.name,
				});
				if (!marked) {
					// The row left the live set between the read and this
					// write — a destroy or an error won; the new sandbox runs
					// untracked.
					this.logger.warn("sandbox.lifecycle.row-not-live", {
						projectId,
						sandboxId: sandbox.name,
					});
				}
			}
			return handle;
		} catch (error) {
			// After markError the row is not live, so destroy() skips this
			// sandbox and it bills until the vendor timeout. A fresh one holds
			// no user work and is deleted; a resumed one keeps its snapshot.
			await (created
				? sandbox.delete({ deleteOrphanSnapshots: true })
				: sandbox.stop()
			).catch((releaseFailure: unknown) => {
				this.logger.error("sandbox.lifecycle.release-failed", {
					error: errorMessage(releaseFailure),
					projectId,
					sandboxId: sandbox.name,
				});
			});
			this.live.delete(projectId);
			// The failure itself must reach the row; a failed mark only logs.
			await this.sessions
				.markError(row.id, errorMessage(error))
				.catch((markErrorFailure: unknown) => {
					this.logger.error("sandbox.lifecycle.mark-error-failed", {
						error: errorMessage(markErrorFailure),
						projectId,
						sandboxId: sandbox.name,
					});
				});
			throw error;
		}
	}

	/**
	 * Installs the packages of the restored lockfile. The disk still holds
	 * the template packages. A failed install only logs: the dev server
	 * starts, and a turn can install.
	 */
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

	/**
	 * The onResume steps: the dev server on its fixed port in a restart loop,
	 * the Playwright service when the image carries one, and the caller env
	 * on each command.
	 * A mobile-app project also gets `EXPO_PACKAGER_PROXY_URL`; it throws a
	 * 503 when `PREVIEW_DOMAIN` is unset.
	 */
	private async bootServices(
		projectId: string,
		sandbox: VercelSandboxInstance,
		options: SandboxCreateOptions,
	): Promise<void> {
		// Security check: strip LLM proxy auth tokens so user dev-server code and
		// background services never see `ANTHROPIC_AUTH_TOKEN` or proxy headers.
		// The dev server must bind 0.0.0.0 for the vendor route to reach it;
		// the preview host env is refreshed so a rebuilt sandbox serves its
		// new vendor host, not a stale one.
		const commandEnv = {
			...stripLlmProxyEnv(options.env),
			HOST: "0.0.0.0",
			WANDIT_PREVIEW_HOST: this.previewHost(sandbox, options.devPort),
			// Expo CLI reads this before `.env` and puts its host in every
			// manifest URL. The preview proxy swaps it for the phone host, so
			// the vendor host never reaches Expo Go (WANDIT-193).
			...(options.framework === TEMPLATE_PROFILES.mobile.framework
				? {
						EXPO_PACKAGER_PROXY_URL: `https://${packagerHostFor(projectId, requireV2Env("PREVIEW_DOMAIN", this.envSource))}`,
					}
				: {}),
		};
		// The dev server restarts on unexpected exit with a lockfile guard,
		// exponential backoff, and a consecutive fast-crash cap.
		await sandbox.runCommand({
			args: ["-c", buildDevServerLoopScript(options.devCommand)],
			cmd: "bash",
			cwd: workspaceDirOf(sandbox),
			detached: true,
			env: commandEnv,
		});
		// WANDIT-180 fills PLAYWRIGHT_SERVICE with the launch command; the
		// image recipe installs the browser but leaves the variable unset.
		const probe = await sandbox.runCommand({
			args: ["PLAYWRIGHT_SERVICE"],
			cmd: "printenv",
			cwd: workspaceDirOf(sandbox),
			env: commandEnv,
		});
		if (probe.exitCode === 0) {
			const command = (await probe.stdout()).trim();
			if (command.length > 0) {
				await sandbox.runCommand({
					args: ["-c", command],
					cmd: "bash",
					cwd: workspaceDirOf(sandbox),
					detached: true,
					env: commandEnv,
				});
			}
		}
	}

	/** The public preview host of the dev port, from the vendor route. */
	private previewHost(sandbox: VercelSandboxInstance, devPort: number): string {
		return new URL(sandbox.domain(devPort)).host;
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
			// The partial unique index rejects a concurrent create; the winner's
			// live row is the one to use. Any other failure has no row — rethrow.
			const concurrent = await this.sessions.findLiveByProjectId(projectId);
			if (!concurrent) {
				throw error;
			}
			return concurrent;
		}
	}

	// Inserts or refreshes `projectId` in the LRU-capped live cache and evicts the oldest entry past the cap.
	private cacheLiveSandbox(
		projectId: string,
		sandbox: VercelSandboxInstance,
	): void {
		this.live.delete(projectId);
		this.live.set(projectId, sandbox);
		while (this.live.size > MAX_LIVE_SANDBOX_CACHE) {
			const oldest = this.live.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.live.delete(oldest);
		}
	}

	private async findSandbox(
		projectId: string,
	): Promise<VercelSandboxInstance | null> {
		const cached = this.live.get(projectId);
		if (cached !== undefined) {
			// Touch entry to keep LRU order accurate.
			this.live.delete(projectId);
			this.live.set(projectId, cached);
			return cached;
		}
		return this.getVendorSandbox(projectId);
	}

	// Always a vendor call, never a resume. Null when the vendor lost it.
	private async getVendorSandbox(
		projectId: string,
	): Promise<VercelSandboxInstance | null> {
		try {
			return await this.sdk.get({
				...this.credentials(),
				name: projectId,
				resume: false,
			});
		} catch (error) {
			if (isSandboxNotFound(error)) {
				return null;
			}
			throw error;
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

	private credentials(): VercelCredentials {
		return {
			projectId: requireV2Env("VERCEL_PROJECT_ID", this.envSource),
			teamId: requireV2Env("VERCEL_TEAM_ID", this.envSource),
			token: requireV2Env("VERCEL_SANDBOX_TOKEN", this.envSource),
		};
	}

	private image(): string {
		return this.envSource.VERCEL_SANDBOX_IMAGE ?? DEFAULT_IMAGE;
	}

	/**
	 * `wandit-template-<framework>-<16 hex>`. A change of the build steps, the
	 * template files, the image, the harness install, or the agent-browser pin
	 * gives a new name, so a new build.
	 */
	private async templateSnapshotName(
		template: { framework: string; templateVersion: string },
		image: string,
		harnessKey: string,
	): Promise<string> {
		const key = createHash("sha256")
			.update(
				[
					TEMPLATE_SNAPSHOT_BUILD_VERSION,
					await this.templateInit.contentHash(template),
					image,
					harnessKey,
					AGENT_BROWSER_PACKAGE,
				].join("\n"),
			)
			.digest("hex");
		// 16 hex chars (64 bits) keep the name short; a clash needs about 2^32 keys.
		return `${TEMPLATE_SNAPSHOT_NAME_PREFIX}${template.framework}-${key.slice(0, 16)}`;
	}

	/** The id of the newest ready snapshot of this builder name, or null. */
	private async readySnapshotId(name: string): Promise<string | null> {
		const listed = await this.sdk.listSnapshots({
			...this.credentials(),
			limit: 1,
			name,
			sortOrder: "desc",
		});
		const newest = listed.snapshots[0];
		return newest?.status === "created" ? newest.id : null;
	}

	/**
	 * The template snapshot a new project sandbox boots from, or null. A
	 * failed lookup answers null too: the boot from the image still works.
	 */
	private async findTemplateSnapshot(
		template: { framework: string; templateVersion: string },
		image: string,
		harnessKey: string,
	): Promise<string | null> {
		try {
			return await this.readySnapshotId(
				await this.templateSnapshotName(template, image, harnessKey),
			);
		} catch (error) {
			// The snapshot only saves time, so the boot continues from the image.
			// An older pin reads the current archive. This error means that no
			// archive is packed, as in a local run, so it logs nothing.
			if (!(error instanceof TemplateArchiveMissingError)) {
				this.logger.warn("sandbox.template-snapshot.lookup-failed", {
					error: errorMessage(error),
					framework: template.framework,
				});
			}
			return null;
		}
	}
}

/**
 * SHA-256 hex digest of a policy, stored in `sandbox_sessions.networkPolicyHash`.
 * `buildNetworkPolicy` sorts the hosts, so the same allow list always hashes
 * the same; a different host order counts as a change and only costs one
 * extra vendor update.
 */
function hashNetworkPolicy(policy: SandboxNetworkPolicy): string {
	return createHash("sha256")
		.update(JSON.stringify([policy.allowedHosts, policy.deniedRanges]))
		.digest("hex");
}

/**
 * Translates our port policy into the vendor shape. `["*"]` allows every
 * host (open mode). An empty `allowedHosts` is a caller bug that `start`
 * and `setNetworkPolicy` reject.
 */
function toVendorNetworkPolicy(policy: SandboxNetworkPolicy): NetworkPolicy {
	// An empty list must fail closed: mapping it to `["*"]` opens every host.
	if (policy.allowedHosts.length === 0) {
		throw new Error("Sandbox egress: an empty allowedHosts is a caller bug");
	}
	return {
		allow: policy.allowedHosts,
		subnets:
			policy.deniedRanges.length > 0
				? { deny: policy.deniedRanges }
				: undefined,
	};
}

/**
 * Maps our policy into the harness session's `custom` policy. The session
 * manager recomposes the vendor policy from this access policy plus the
 * request transformations it already holds, so the proxy auth survives.
 * An empty allow list is the same caller bug `toVendorNetworkPolicy` rejects.
 */
function toHarnessNetworkPolicy(
	policy: SandboxNetworkPolicy,
): HarnessV1NetworkPolicy {
	if (policy.allowedHosts.length === 0) {
		throw new Error("Sandbox egress: an empty allowedHosts is a caller bug");
	}
	return {
		mode: "custom",
		allowedHosts: policy.allowedHosts,
		deniedCIDRs: policy.deniedRanges,
	};
}
