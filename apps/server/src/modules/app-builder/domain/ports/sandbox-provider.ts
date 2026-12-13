/**
 * Port: the sandbox that hosts one V2 app project.
 * The builder-turn task, the preview route, and the project-create flow
 * call it; WANDIT-164 implements it on Vercel Sandbox (D1).
 * Vendor packages stay out of this file — the harness session type comes
 * from `@ai-sdk/harness` only.
 */
import type { HarnessV1NetworkSandboxSession } from "@ai-sdk/harness";

/** Nest token for the `SandboxProvider` implementation. */
export const SANDBOX_PROVIDER = Symbol.for("app-builder.sandbox-provider");

/**
 * The relative `sandboxConfig.workDir` the builder-turn task passes to
 * `HarnessAgent`. The harness runs Claude Code in `<vendor cwd>/<workDir>`,
 * so the project root is `SandboxHandle.workspaceDir`, the same path. The
 * vendor cwd differs per image (`/vercel` on the node:22 image), so no
 * absolute path is hardcoded.
 */
export const HARNESS_WORK_DIR = "workspace";

/**
 * The port the claude-code bridge listens on. The builder-turn task
 * passes it to `createClaudeCode({ port })`; the provider opens it at
 * create.
 */
export const HARNESS_BRIDGE_PORT = 4000;

/**
 * The session the HarnessAgent attaches to. Alias of the network sandbox
 * session type that `HarnessV1SandboxProvider.createSession` returns in
 * `@ai-sdk/harness`.
 */
export type HarnessSandboxSession = HarnessV1NetworkSandboxSession;

/**
 * Hosts a sandbox may reach. `["*"]` means every host (open mode); an empty
 * `allowedHosts` is a caller bug that `start` and `setNetworkPolicy` reject.
 */
export type SandboxNetworkPolicy = {
	allowedHosts: string[];
	/** CIDR blocks the sandbox must not reach, for example "10.0.0.0/8". */
	deniedRanges: string[];
};

/** What a sandbox needs to boot a project. */
export type SandboxCreateOptions = {
	/** Template id, for example "web-app". Comes from the projects row. */
	framework: string;
	/** Template version, for example "web-app@1.0.0". Comes from the projects row. */
	templateVersion: string;
	/** The dev server command of the template, run on every resume. */
	devCommand: string;
	/** The fixed dev server port of the template. */
	devPort: number;
	/**
	 * Values for the sandbox process env: the per-run proxy values and the
	 * preview host. Never a platform secret, and never a Supabase value: those
	 * go to the `.env` file of `syncBackendEnvFile`.
	 */
	env: Record<string, string>;
	/**
	 * `https://<ref>.supabase.co` of the project's `active` backend. The
	 * egress policy allows its host. Absent while the backend is not active.
	 */
	backendUrl?: string;
	/**
	 * `user.id` of the project owner. The provider writes it on the
	 * `sandbox_sessions` row it creates; it reads no other table.
	 */
	ownerUserId: string;
	/**
	 * Org workspace of the project, or null for a personal project. Stored
	 * on the `sandbox_sessions` row.
	 */
	organizationId: string | null;
	/**
	 * Override for specs and tools. When absent the provider builds the
	 * default policy from the env and the sandbox env.
	 */
	networkPolicy?: SandboxNetworkPolicy;
	/**
	 * Per-project egress hosts from `projects.networkAllowedHosts`, layer 3
	 * of the allow list. The provider validates each one and drops invalid
	 * ones. Absent means none.
	 */
	networkAllowedHosts?: string[];
	/**
	 * Called once, before the slow work, when the sandbox really boots:
	 * a create, a resume from the snapshot, or a rebuild. Never called on
	 * a plain reuse of a running sandbox. The builder-turn runtime writes
	 * the `sandbox_waking` status from it.
	 */
	onWake?: () => Promise<void>;
	/**
	 * Called when the vendor created a new sandbox: a first boot, or a
	 * rebuild after the vendor lost the old one. Its disk holds no Claude
	 * Code transcript, so a stored agent session cannot resume.
	 */
	onCreated?: () => void;
	/**
	 * Hash of the harness install, from `BuilderHarness.bootstrapKey`. With
	 * it, a new sandbox boots from the template snapshot of the same key
	 * when one exists. Absent, it boots from the image; a restore passes none.
	 */
	harnessKey?: string;
};

/** How one `exec` runs inside the sandbox. */
export type SandboxExecOptions = {
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
};

/** One finished `exec`. */
export type SandboxExecResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
};

/** One file write; `content` is text or raw bytes. */
export type SandboxFile = { path: string; content: string | Uint8Array };

/** A live sandbox for one project. */
export interface SandboxHandle {
	readonly projectId: string;
	/**
	 * The project root inside the sandbox: `<vendor cwd>/HARNESS_WORK_DIR`.
	 * The template, git, and Claude Code all work in this folder.
	 */
	readonly workspaceDir: string;
	/** The vendor id of the sandbox. Logged with every lifecycle step. */
	readonly providerSandboxId: string;
	/**
	 * True when the `getOrCreate` or `resume` call that gave this handle pushed
	 * a raw policy to an existing sandbox. That push deletes the proxy run-token
	 * rule of a harness session that the harness host keeps between turns.
	 */
	readonly networkPolicyReplaced: boolean;
	/**
	 * Hash of the network policy that this start gave the vendor, or null.
	 * Another process (a restore, a wake, a publish) can push a new policy
	 * between two turns. A kept harness session then serves only the same hash.
	 */
	readonly networkPolicyHash: string | null;
	exec(
		command: string,
		args: string[],
		options?: SandboxExecOptions,
	): Promise<SandboxExecResult>;
	writeFiles(files: SandboxFile[]): Promise<void>;
	/** File contents, or null when the path does not exist. */
	readFile(path: string): Promise<Uint8Array | null>;
	listFiles(directory: string): Promise<string[]>;
	openPort(port: number): Promise<void>;
	/** The vendor URL of one port. Callers never build this URL themselves. */
	previewUrl(port: number): Promise<string>;
	/**
	 * Moves the vendor deadline back to a full timeout from now. The
	 * builder-turn task calls it every 60 s during a turn because the
	 * vendor timeout is absolute, not idle.
	 */
	keepAlive(): Promise<void>;
	/**
	 * Replaces the whole vendor network policy on the live sandbox — no
	 * restart. The integration spec calls it before a harness session runs.
	 * A caller during a harness session must use `allowHost`, which keeps
	 * the proxy auth transformation the session added.
	 */
	setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
	/**
	 * Adds one host to the live allow list and applies it, no restart.
	 * `request_network_host` calls it after approval. It merges the host
	 * into the current policy and keeps the proxy auth transformation,
	 * because a live harness session injects the run token there. The
	 * caller validates `host` with `isValidNetworkHost` first.
	 */
	allowHost(host: string): Promise<void>;
	/** The session the HarnessAgent attaches to. */
	harnessSession(): Promise<HarnessSandboxSession>;
}

/**
 * The command and file part of a running sandbox. `SandboxProvider.findRunning`
 * answers it for the Code view routes and for the provision-backend `.env`
 * write. It cannot change the network policy or the ports. Its calls fail
 * on a stopped sandbox instead of a wake.
 */
export type SandboxReader = Pick<
	SandboxHandle,
	"projectId" | "workspaceDir" | "exec" | "readFile" | "writeFiles"
>;

/**
 * Lifecycle of the per-project sandbox. `getOrCreate` is idempotent:
 * a second call for a live project returns the same handle.
 */
export interface SandboxProvider {
	readonly providerId: "vercel" | "boat" | "fake";
	getOrCreate(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle>;
	/**
	 * Wake the project's existing sandbox. Throws when none exists.
	 * Takes the same options as `getOrCreate`: a resume re-runs the dev
	 * command with the caller's current env.
	 */
	resume(
		projectId: string,
		options: SandboxCreateOptions,
	): Promise<SandboxHandle>;
	/**
	 * The project's sandbox when it runs now, else null. It never creates,
	 * resumes, or boots a sandbox. It never pushes a network policy or a
	 * process env, and never writes the `sandbox_sessions` row. The Code view
	 * reads through it, so a read never wakes a stopped sandbox.
	 */
	findRunning(projectId: string): Promise<SandboxReader | null>;
	/**
	 * Moves the vendor deadline of the project's running sandbox back to a
	 * full timeout. The preview-token mint calls it, so an open preview keeps
	 * the sandbox up. It never creates or resumes; a stopped one stays stopped.
	 */
	keepAliveIfRunning(projectId: string): Promise<void>;
	stop(projectId: string): Promise<void>;
	destroy(projectId: string): Promise<void>;
	/**
	 * Not built before P6 (D13). Every implementation throws
	 * `SandboxForkNotSupportedError`.
	 */
	fork(projectId: string): Promise<SandboxHandle>;
}

/**
 * Pre-warms template snapshots for new project sandboxes.
 * The `template-snapshot` cron calls it; each vendor provider implements it.
 */
export interface TemplateSnapshotProvider {
	ensureTemplateSnapshot(
		template: { framework: string; templateVersion: string },
		harness: {
			/** `BuilderHarness.bootstrapKey`; hashed into the snapshot name. */
			key: string;
			/** `BuilderHarness.prepareSandbox`; installs the harness into the snapshot. */
			prepare: (sandbox: SandboxHandle) => Promise<void>;
		},
	): Promise<"exists" | "built">;
}

/**
 * The narrow logger the sandbox lifecycle writes to. `Sentry.logger` and
 * the Trigger.dev `logger` both satisfy it; specs pass a fake.
 */
export type SandboxLogger = {
	error(message: string, fields: Record<string, string>): void;
	info(message: string, fields: Record<string, string>): void;
	warn(message: string, fields: Record<string, string>): void;
};
