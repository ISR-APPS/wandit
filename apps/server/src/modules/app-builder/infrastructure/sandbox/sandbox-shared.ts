/**
 * Shared constants and pure helpers for sandbox providers.
 * Both `VercelSandboxProvider` and `BoatSandboxProvider` call these helpers.
 * Calls `buildNetworkPolicy` and `SAFE_GIT_CONFIG_ARGS` only; holds no vendor SDK.
 */
import { createHash } from "node:crypto";

import type {
	SandboxCreateOptions,
	SandboxHandle,
	SandboxNetworkPolicy,
} from "../../domain/ports/sandbox-provider";
import type { V2EnvSource } from "../env/v2-env";
import { SAFE_GIT_CONFIG_ARGS } from "../git/sandbox-git";
import { buildNetworkPolicy, type SandboxEgressMode } from "./network-policy";

/**
 * 30 minutes after session start. The vendor timeout is absolute, not idle;
 * `keepAlive` moves it forward during turns and previews.
 */
export const SANDBOX_TIMEOUT_MS = 1_800_000;

/**
 * Smallest gap worth a vendor keep-alive call, 1 minute.
 * Prevents flooding the vendor API on every file write or exec.
 */
export const EXTEND_MIN_GAP_MS = 60_000;

/** Reserved for the Metro dev server (WANDIT-193). */
export const METRO_PORT = 8081;

/** Name start of a template snapshot; lookup and pruning match this prefix. */
export const TEMPLATE_SNAPSHOT_NAME_PREFIX = "wandit-template-";

/**
 * Part of the template snapshot name. Increase it when the build steps
 * change what the disk holds.
 */
export const TEMPLATE_SNAPSHOT_BUILD_VERSION = "2";

/**
 * The agent-browser CLI in the template snapshot. The agent drives Chrome
 * with it to debug its app, and the thumbnail task takes a screenshot.
 */
export const AGENT_BROWSER_PACKAGE = "agent-browser@0.41.2";

/**
 * Waits between boot retries after a 429 or 5xx, 30 s in total.
 * Shared so every vendor exposes identical retry timing.
 */
export const BOOT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000] as const;

/**
 * Returns the ms needed to push `deadlineMs` back to `nowMs + SANDBOX_TIMEOUT_MS`,
 * or null when the gap is under `EXTEND_MIN_GAP_MS`.
 */
export function timeoutExtensionMs(
	deadlineMs: number,
	nowMs: number,
): number | null {
	const extension = SANDBOX_TIMEOUT_MS - (deadlineMs - nowMs);
	// A gap under one minute is not worth a vendor round trip.
	return extension < EXTEND_MIN_GAP_MS ? null : extension;
}

/** Formats a caught error into one loggable string. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * SHA-256 hex digest of a policy, stored in `sandbox_sessions.networkPolicyHash`.
 * `buildNetworkPolicy` sorts the hosts, so equal allow lists hash identically.
 */
export function hashNetworkPolicy(policy: SandboxNetworkPolicy): string {
	return createHash("sha256")
		.update(JSON.stringify([policy.allowedHosts, policy.deniedRanges]))
		.digest("hex");
}

/**
 * True when the workspace repository has uncommitted changes.
 * Returns false when clean or when git fails because no repository exists yet.
 */
export async function hasUncommittedWork(
	handle: Pick<SandboxHandle, "exec" | "workspaceDir">,
): Promise<boolean> {
	const result = await handle.exec(
		"git",
		[...SAFE_GIT_CONFIG_ARGS, "status", "--porcelain"],
		{ cwd: handle.workspaceDir },
	);
	return result.exitCode === 0 && result.stdout.trim() !== "";
}

/**
 * Builds the start-time egress policy and effective mode from `options` and `envSource`.
 * Shared by Vercel and Boat providers so both enforce the exact same allow list rules.
 */
export function resolveStartNetworkPolicy(
	options: Pick<
		SandboxCreateOptions,
		"backendUrl" | "env" | "networkAllowedHosts" | "networkPolicy"
	>,
	envSource: V2EnvSource,
): {
	mode: SandboxEgressMode;
	policy: SandboxNetworkPolicy;
	policyHash: string;
	rejected: string[];
} {
	const mode: SandboxEgressMode = envSource.V2_SANDBOX_EGRESS_MODE ?? "strict";
	const org = envSource.CODE_STORAGE_ORG ?? null;
	const assetHost = envSource.R2_PUBLIC_BASE_URL
		? new URL(envSource.R2_PUBLIC_BASE_URL).hostname
		: null;
	if (
		mode === "strict" &&
		options.networkPolicy === undefined &&
		!options.env.ANTHROPIC_BASE_URL
	) {
		// Security: a strict sandbox without a reachable LLM proxy cannot run turns.
		throw new Error(
			"Sandbox env lacks ANTHROPIC_BASE_URL; the egress policy needs the proxy host",
		);
	}
	const backendUrl = options.backendUrl;
	const backendHost =
		backendUrl !== undefined && URL.canParse(backendUrl)
			? new URL(backendUrl).hostname
			: null;
	const built = options.networkPolicy
		? { policy: options.networkPolicy, rejected: [] }
		: buildNetworkPolicy({
				assetHost,
				backendHost,
				connectorHosts: [],
				gitHost: org ? `${org}.code.storage` : null,
				mode,
				projectHosts: options.networkAllowedHosts ?? [],
				proxyBaseUrl: options.env.ANTHROPIC_BASE_URL ?? "",
			});
	return {
		mode,
		policy: built.policy,
		policyHash: hashNetworkPolicy(built.policy),
		rejected: built.rejected,
	};
}

/**
 * Wraps one string in POSIX single quotes so `bash` never expands it.
 * Safe for untrusted file paths, git refs, and tokens passed to `bash -s`.
 */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Builds a `bash -s` script for `exec(command, args, { cwd })`.
 * Runs via `stdin` so secret arguments never enter Boat's 24-hour command history.
 */
export function buildExecScript(
	command: string,
	args: readonly string[],
	cwd?: string,
): string {
	const argv = [command, ...args].map(shellQuote).join(" ");
	// `cd --` handles paths starting with `-` and paths under `/tmp` or `/home/user`.
	const cdPrefix = cwd !== undefined ? `cd -- ${shellQuote(cwd)} && ` : "";
	return `${cdPrefix}exec ${argv}\n`;
}

/**
 * Builds a `bash -s` script for a raw shell command string (`HarnessSession.run`/`spawn`).
 * Runs via `stdin` so embedded tokens never enter Boat's command history.
 */
export function buildShellScript(command: string, cwd?: string): string {
	const cdPrefix = cwd !== undefined ? `cd -- ${shellQuote(cwd)} && ` : "";
	return `${cdPrefix}${command}\n`;
}
