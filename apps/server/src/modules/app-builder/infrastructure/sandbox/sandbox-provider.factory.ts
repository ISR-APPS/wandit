/**
 * Factory and cutover router for V2 sandbox providers (`vercel` and `boat`).
 * `AppBuilderModule`, every Trigger task, and the harness host call
 * `createSandboxProvider` instead of instantiating a vendor class directly.
 * Routes operations on existing live rows to the row's owning vendor so
 * switching `SANDBOX_PROVIDER` never leaks or orphans running sandboxes.
 */
import { env } from "@wandit/env/server";
import { Sentry } from "@wandit/observability/node";

import type { RepoRestorer } from "../../domain/ports/git-store";
import type {
	SandboxCreateOptions,
	SandboxHandle,
	SandboxLogger,
	SandboxProvider,
	SandboxReader,
	TemplateSnapshotProvider,
} from "../../domain/ports/sandbox-provider";
import type { V2EnvSource } from "../env/v2-env";
import type { SandboxSessionsStore } from "../persistence/sandbox-sessions.repository";
import { BoatSandboxProvider } from "./boat-sandbox.provider";
import type { TemplateInit } from "./template-init";
import { VercelSandboxProvider } from "./vercel-sandbox.provider";

/** Supported production sandbox vendor names from `SANDBOX_PROVIDER`. */
export type ActiveSandboxVendor = "vercel" | "boat";

/** Dependencies needed to construct the configured sandbox provider. */
export type SandboxProviderFactoryDeps = {
	sessions: SandboxSessionsStore;
	repoRestorer: RepoRestorer;
	templateInit: TemplateInit;
	logger?: SandboxLogger;
	envSource?: V2EnvSource;
};

/** Full provider surface combining lifecycle and template snapshot pre-warming. */
export type ManagedSandboxProvider = SandboxProvider & TemplateSnapshotProvider;

/** Env variable names that authenticate either supported sandbox vendor. */
export type SandboxCredentialName =
	| "BOAT_API_KEY"
	| "VERCEL_PROJECT_ID"
	| "VERCEL_SANDBOX_TOKEN"
	| "VERCEL_TEAM_ID";

/** Returns the active vendor selected by `SANDBOX_PROVIDER` (default `"vercel"`). */
export function activeSandboxVendor(
	envSource: Pick<V2EnvSource, "SANDBOX_PROVIDER"> = env,
): ActiveSandboxVendor {
	return envSource.SANDBOX_PROVIDER === "boat" ? "boat" : "vercel";
}

/**
 * Env variable names required by the active sandbox vendor.
 * `template-snapshot.runtime.ts` uses this to skip ticks when V2 is unconfigured.
 */
export function sandboxCredentialNames(
	vendor: ActiveSandboxVendor,
): readonly SandboxCredentialName[] {
	return vendor === "boat"
		? (["BOAT_API_KEY"] as const)
		: ([
				"VERCEL_SANDBOX_TOKEN",
				"VERCEL_TEAM_ID",
				"VERCEL_PROJECT_ID",
			] as const);
}

/**
 * Routes sandbox lifecycle calls between the active vendor and the retiring
 * vendor during a `SANDBOX_PROVIDER` cutover.
 * Never marks a retiring vendor row destroyed when its credentials are missing,
 * because doing so would leak a persistent sandbox on the old vendor.
 */
export class CutoverSandboxProvider implements ManagedSandboxProvider {
	readonly providerId: ActiveSandboxVendor;

	constructor(
		private readonly active: ManagedSandboxProvider,
		private readonly fallback: SandboxProvider,
		private readonly sessions: SandboxSessionsStore,
	) {
		this.providerId = active.providerId === "boat" ? "boat" : "vercel";
	}

	async getOrCreate(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle> {
		await this.retireForeignRowIfNeeded(projectId);
		return this.active.getOrCreate(projectId, options);
	}

	async resume(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle> {
		const retired = await this.retireForeignRowIfNeeded(projectId);
		// Retiring a foreign row marks it destroyed; call `getOrCreate` so the
		// active provider creates a fresh row and restores from git instead of throwing.
		if (retired) {
			return this.active.getOrCreate(projectId, options);
		}
		return this.active.resume(projectId, options);
	}

	async findRunning(projectId: string): Promise<SandboxReader | null> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row === null) {
			return null;
		}
		return this.providerForRow(row.provider).findRunning(projectId);
	}

	async keepAliveIfRunning(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row === null) {
			return;
		}
		await this.providerForRow(row.provider).keepAliveIfRunning(projectId);
	}

	async stop(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row === null) {
			return;
		}
		await this.providerForRow(row.provider).stop(projectId);
	}

	async destroy(projectId: string): Promise<void> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row === null) {
			return;
		}
		await this.providerForRow(row.provider).destroy(projectId);
	}

	fork(projectId: string): Promise<SandboxHandle> {
		return this.active.fork(projectId);
	}

	ensureTemplateSnapshot(
		template: { framework: string; templateVersion: string },
		harness: {
			key: string;
			prepare: (sandbox: SandboxHandle) => Promise<void>;
		},
	): Promise<"exists" | "built"> {
		return this.active.ensureTemplateSnapshot(template, harness);
	}

	/** Destroys a live row owned by the non-active vendor; returns true when one was retired. */
	private async retireForeignRowIfNeeded(projectId: string): Promise<boolean> {
		const row = await this.sessions.findLiveByProjectId(projectId);
		if (row === null || row.provider === this.active.providerId) {
			return false;
		}
		await this.providerForRow(row.provider).destroy(projectId);
		return true;
	}

	private providerForRow(provider: string): SandboxProvider {
		return provider === this.fallback.providerId ? this.fallback : this.active;
	}
}

/**
 * Builds the configured `ManagedSandboxProvider` for NestJS DI, Trigger tasks,
 * and the harness host. Selects `BoatSandboxProvider` or `VercelSandboxProvider`
 * from `SANDBOX_PROVIDER` and keeps the other vendor routable for live rows.
 */
export function createSandboxProvider(
	deps: SandboxProviderFactoryDeps,
): ManagedSandboxProvider {
	const envSource = deps.envSource ?? env;
	const logger = deps.logger ?? Sentry.logger;
	const vercel = new VercelSandboxProvider(
		deps.sessions,
		deps.repoRestorer,
		deps.templateInit,
		logger,
		undefined,
		envSource,
	);
	const boat = new BoatSandboxProvider(
		deps.sessions,
		deps.repoRestorer,
		deps.templateInit,
		logger,
		undefined,
		envSource,
	);
	const vendor = activeSandboxVendor(envSource);
	return vendor === "boat"
		? new CutoverSandboxProvider(boat, vercel, deps.sessions)
		: new CutoverSandboxProvider(vercel, boat, deps.sessions);
}
