/**
 * `commitTurn`: the one-commit-per-turn write (WANDIT-171).
 * The builder-turn task and the restore flow call it after a turn's file
 * changes; the theme save calls it for theme.json only; the GitHub Update
 * calls it for its merge commit. The MCP `apply_changes` tool calls it for
 * the paths that the agent changed. The `apply-starter-template` task calls
 * it for the files of a starter template. It runs git inside the sandbox through
 * `SandboxHandle.exec`. It stores the patch and numstat in R2, pushes to
 * code.storage, writes the `app_commits` row, and moves the `main` head
 * compare-and-swap. Then it schedules the GitHub sync through
 * `GithubSyncScheduler`. The task calls it through `commitTurnUnlessClean`,
 * which skips a turn with no change.
 */
import { type GitNumstatEntry, parseNumstat } from "../../domain/git-numstat";
import type { GitStore } from "../../domain/ports/git-store";
import type { GithubSyncScheduler } from "../../domain/ports/github-sync-scheduler";
import type {
	SandboxExecResult,
	SandboxHandle,
	SandboxReader,
} from "../../domain/ports/sandbox-provider";
import type {
	AppCommitRow,
	AppCommitsRepository,
} from "../persistence/app-commits.repository";
import { VersionConflictError } from "../persistence/app-commits.repository";
import { authenticatedRemoteUrl, redactRemoteUrl } from "./git-remote-url";
import { mustRunGit, SAFE_GIT_CONFIG_ARGS } from "./sandbox-git";

// LIMIT: 1 MiB of patch bytes per commit. Upgrade: diff on demand through
// `git diff` in the sandbox for larger commits.
const PATCH_MAX_BYTES = 1_048_576;
// A short life limits the use of a stolen push JWT (WANDIT-282). A push
// fails when its JWT expires during the upload: a live probe saw a 7 s JWT
// fail a 10 s push. So the TTL covers one whole push, and each push mints a
// new JWT.
// LIMIT: one push uploads in 120 s, about 240 MB at the 2 MB/s of the probe
// link. Upgrade: scale the TTL with the pack size.
const PUSH_CREDENTIAL_TTL_SECONDS = 120;

// Security: the agent can edit .gitignore. So the server keeps the build
// output of the three templates and the sandbox env file out of every
// full-tree commit.
// Only the exact name .env: the templates track .env.example, and the server
// writes only <workspaceDir>/.env.
// LIMIT: a file that the agent force-adds to the index, or that an old commit
// already tracks, stays in git. The clean check does not see a force-added
// file, so the next commit takes it. Upgrade: git rm -r --cached on these
// paths before the commit.
const FULL_TREE_PATHSPEC = [
	".",
	":(exclude,glob)**/node_modules/**",
	":(exclude,glob)**/dist/**",
	":(exclude,glob)**/.wrangler/**",
	":(exclude,glob)**/.expo/**",
	":(exclude,glob)**/.env",
] as const;

/** What `commitTurn` persists; `VersionsService` answers it on restore. */
export type CommitTurnResult = {
	sha: string;
	parentSha: string | null;
	numstat: GitNumstatEntry[];
	/** R2 key of the stored patch, `git/<projectId>/patches/<sha>.diff`. */
	patchKey: string;
	/** The `app_commits` row written (or found again on a retry). */
	commit: AppCommitRow;
};

/**
 * One `app_commits` row, the CAS head write, and the `main` head read.
 * The head read decides the ensure before the first push and the crash
 * recovery.
 */
export type CommitTurnStore = Pick<
	AppCommitsRepository,
	"findBranch" | "insert" | "upsertBranchHead"
>;

/** Writes one object to durable storage (R2 `putSiteFile` wrapper). */
export type PutPatch = (
	key: string,
	body: string | Uint8Array,
) => Promise<void>;

/**
 * Dependencies `commitTurn` needs. The builder-turn deps, `VersionsService`,
 * and `AppThemeService` build them.
 */
export type CommitTurnDeps = {
	gitStore: GitStore;
	appCommits: CommitTurnStore;
	putPatch: PutPatch;
	/** Queues the GitHub push after the head moves. It does nothing for a project without a link. */
	githubSync: GithubSyncScheduler;
};

/**
 * One commit input. The task fills the turn fields. A restore, a theme save,
 * and a GitHub Update set them to null. A starter template commit sets only the chat.
 */
export type CommitTurnInput = {
	projectId: string;
	/** The user whose action made the commit: the turn author, the restorer, or the user who saved the theme. */
	userId: string;
	/** Org workspace of the project, or null on a personal project. */
	organizationId: string | null;
	/** The chat whose turn produced the commit, or the first chat of a starter template project; null on a restore, a theme save, and a GitHub Update. */
	chatId: string | null;
	/** The `builder_turns` row; null on a restore, a theme save, a GitHub Update, an MCP edit, and a starter template, which are not turns. */
	turnId: string | null;
	/**
	 * Assistant message id; `restore-<uuid>` or `pre-restore-<uuid>` (its wip save) on a restore,
	 * `theme-<uuid>` on a theme save, `github-<uuid>` or `pre-github-<uuid>` on a GitHub Update,
	 * `mcp-<uuid>` on an `apply_changes` call. On a starter template commit, the id of the first user message.
	 */
	messageId: string;
	/**
	 * The `app_commit_source` value. "github" is the merge commit of a GitHub Update; the sandbox then has MERGE_HEAD set.
	 * "mcp" is a direct file edit of an external coding agent. "starter" is the overlay of a starter template.
	 */
	source: "agent" | "wip" | "restore" | "theme" | "github" | "mcp" | "starter";
	summary: string;
	restoredFromSha?: string;
	/**
	 * Worktree paths that the commit holds. Without it, the commit holds every change (`git add -A`)
	 * except the build output and the `.env` files that `FULL_TREE_PATHSPEC` excludes.
	 * The theme save names only src/styles/theme.json, so the files of a failed turn stay uncommitted.
	 * Each path is a file name, never a glob or a pathspec magic word.
	 */
	paths?: string[];
};

/**
 * One sandbox `exec` failure. The message carries the command line and the
 * stderr text. For `git add` and `git commit`, it carries only the step name
 * in place of the command line. Each credential in the text shows as `***`.
 */
export class CommitTurnError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CommitTurnError";
	}
}

/** R2 key of the stored patch text of one commit. */
export function versionPatchKey(projectId: string, sha: string): string {
	return `git/${projectId}/patches/${sha}.diff`;
}

/** R2 key of the stored numstat JSON of one commit. */
export function versionNumstatKey(projectId: string, sha: string): string {
	return `git/${projectId}/patches/${sha}.numstat`;
}

/**
 * Commits the sandbox worktree as one version and pushes it to
 * code.storage. Write order per WANDIT-171: patch files to R2, push to the
 * remote, the `app_commits` row, the `main` head CAS, then the GitHub sync
 * schedule. The
 * `msg/<messageId>` tag is the idempotency key: a retried call does not
 * add a second commit for the same message. With `input.paths`, the commit
 * holds only those paths, also when other files are staged.
 */
export async function commitTurn(
	sandbox: SandboxReader,
	deps: CommitTurnDeps,
	input: CommitTurnInput,
): Promise<CommitTurnResult> {
	const exec = (args: string[], label?: string) =>
		mustRunGit(sandbox, args, CommitTurnError, { label });
	// A pathspec after `--` makes `git commit` take only these paths and leave
	// the rest of the index out of the commit. `--literal-pathspecs` reads each
	// path as a file name: an MCP path such as `src/*` must not add other files.
	const pathspec = input.paths === undefined ? [] : ["--", ...input.paths];
	const literal = input.paths === undefined ? [] : ["--literal-pathspecs"];

	// Security: the fixed labels keep the paths and the summary out of logs and Sentry. MCP agents send both.
	await exec(
		input.paths === undefined
			? ["add", "-A", "--", ...FULL_TREE_PATHSPEC]
			: [...literal, "add", ...pathspec],
		"git add",
	);

	// A retried turn must not add a second commit for the same message. The
	// Wandit-Message trailer on HEAD means the commit already exists.
	// `git log` exits non-zero on an empty repository; no HEAD means the
	// message commit cannot exist.
	const headMessage = await sandbox.exec("git", ["log", "-1", "--format=%B"], {
		cwd: sandbox.workspaceDir,
	});
	const alreadyCommitted =
		headMessage.exitCode === 0 &&
		headMessage.stdout
			.split("\n")
			.some((line) => line.trim() === `Wandit-Message: ${input.messageId}`);
	if (!alreadyCommitted) {
		const trailers = [
			"-m",
			input.summary,
			"-m",
			`Wandit-Message: ${input.messageId}`,
		];
		if (input.chatId !== null) {
			trailers.push("-m", `Wandit-Chat: ${input.chatId}`);
		}
		if (input.restoredFromSha !== undefined) {
			trailers.push("-m", `Wandit-Restore-From: ${input.restoredFromSha}`);
		}
		// `--no-verify` skips the pre-commit and commit-msg hooks a second way,
		// next to the `core.hooksPath` flag of `mustRunGit` (WANDIT-282).
		await exec(
			[
				"-c",
				"user.name=wandit",
				"-c",
				"user.email=builder@wandit.dev",
				...literal,
				"commit",
				"--no-verify",
				"--allow-empty",
				...trailers,
				...pathspec,
			],
			"git commit",
		);
	}

	// `tag -f` is idempotent: a retry points the tag at the same commit.
	await exec(["tag", "-f", `msg/${input.messageId}`]);

	const head = await exec(["rev-parse", "HEAD"]);
	const sha = head.stdout.trim();
	// HEAD~1 fails on the root commit; a missing parent is null, not an error.
	const parent = await sandbox.exec("git", ["rev-parse", "HEAD~1"], {
		cwd: sandbox.workspaceDir,
	});
	const parentSha = parent.exitCode === 0 ? parent.stdout.trim() : null;

	// A merge commit of a GitHub Update prints a combined diff, which is empty
	// for a clean merge. The first-parent diff shows what the merge changed.
	// Other commits have one parent, so the flag changes nothing for them.
	const numstatOutput = await exec([
		"show",
		"--diff-merges=first-parent",
		"--numstat",
		"--format=",
		"HEAD",
	]);
	const numstat = parseNumstat(numstatOutput.stdout);

	const patchOutput = await exec([
		"show",
		"--diff-merges=first-parent",
		"--format=",
		"HEAD",
	]);
	// The cap counts bytes, not UTF-16 units, so a patch full of multibyte
	// characters still stays under 1 MiB. A cut tail character is lost.
	const patch = Buffer.from(patchOutput.stdout, "utf8").subarray(
		0,
		PATCH_MAX_BYTES,
	);
	const patchKey = versionPatchKey(input.projectId, sha);
	// R2 before the database: a stored patch outlives a failed row write.
	await deps.putPatch(patchKey, patch);
	await deps.putPatch(
		versionNumstatKey(input.projectId, sha),
		JSON.stringify(numstat),
	);

	// A project with no branch head never pushed, so its repository does not
	// exist yet. Create it first, so the one push retry stays for a real failure.
	if ((await deps.appCommits.findBranch(input.projectId, "main")) === null) {
		await deps.gitStore.ensureRepository(input.projectId);
	}
	const pushed = await pushOnce(sandbox, deps.gitStore, input.projectId);
	if (pushed.result.exitCode !== 0) {
		// A transient error or a lost repository fails a push. `ensureRepository`
		// is idempotent, so one ensure and one retry cover both.
		await deps.gitStore.ensureRepository(input.projectId);
		const retried = await pushOnce(sandbox, deps.gitStore, input.projectId);
		if (retried.result.exitCode !== 0) {
			// Git echoes the remote URL in stderr; the JWT it carries is masked.
			const stderr = retried.result.stderr.replaceAll(retried.password, "***");
			throw new CommitTurnError(
				`git push ${redactRemoteUrl(retried.pushUrl)} failed (${retried.result.exitCode}): ${stderr}`,
			);
		}
	}

	const commit = await deps.appCommits.insert({
		projectId: input.projectId,
		userId: input.userId,
		organizationId: input.organizationId,
		chatId: input.chatId,
		turnId: input.turnId,
		messageId: input.messageId,
		sha,
		parentSha,
		message: input.summary,
		source: input.source,
		restoredFromSha: input.restoredFromSha ?? null,
		numstat,
		patchKey,
	});

	const swapped = await deps.appCommits.upsertBranchHead(
		input.projectId,
		"main",
		{
			headSha: sha,
			expectedHeadSha: parentSha,
			userId: input.userId,
			organizationId: input.organizationId,
		},
	);
	if (!swapped) {
		await recoverPushedHead(sandbox, deps, input, sha);
	}
	// Only after the head moved: the sync run reads `app_branches(main)`.
	await deps.githubSync.scheduleIfLinked(input.projectId, `push:${sha}`);

	return { sha, parentSha, numstat, patchKey, commit };
}

/**
 * The builder-turn commit: `commitTurn`, or null when the turn changed no
 * file outside the `FULL_TREE_PATHSPEC` excludes. A text-only turn then
 * costs one sandbox command and one row read instead of about 7 s of git,
 * R2, and push work. A failed status read
 * commits as before: an unknown tree must not lose work. The restore also
 * calls it to save uncommitted files before its reset.
 */
export async function commitTurnUnlessClean(
	sandbox: SandboxHandle,
	deps: CommitTurnDeps,
	input: CommitTurnInput,
): Promise<CommitTurnResult | null> {
	// One command: `git status` lists every changed or new file, and the
	// marker line carries HEAD. An empty list plus the stored head means
	// the code.storage history already holds this tree.
	// The status uses the same excludes as the add. Without them, an un-ignored node_modules makes
	// each turn look changed, and each text-only turn then pushes an empty commit.
	// No list value holds a single quote, so the quotes are safe.
	const state = await sandbox.exec(
		"sh",
		[
			"-c",
			`git status --porcelain -- ${FULL_TREE_PATHSPEC.map((spec) => `'${spec}'`).join(" ")} && echo "HEAD=$(git rev-parse HEAD)"`,
		],
		{ cwd: sandbox.workspaceDir },
	);
	const lines = state.stdout.split("\n").filter((line) => line.trim() !== "");
	const headLine = lines.at(-1);
	const isClean =
		state.exitCode === 0 &&
		lines.length === 1 &&
		headLine?.startsWith("HEAD=") === true;
	if (isClean && headLine !== undefined) {
		const branch = await deps.appCommits.findBranch(input.projectId, "main");
		if (branch?.headSha === headLine.slice("HEAD=".length).trim()) {
			return null;
		}
	}
	return commitTurn(sandbox, deps, input);
}

// A crash between the push and the CAS leaves `app_branches.headSha`
// behind the pushed history, and every later `commitTurn` then fails the
// CAS forever. When the stored head is an ancestor of the pushed commit,
// the remote history already contains it and the head may advance past
// it. A diverged head is a real conflict. A missing row is not a lost
// CAS: `upsertBranchHead` creates it for any parent sha.
async function recoverPushedHead(
	sandbox: SandboxReader,
	deps: CommitTurnDeps,
	input: CommitTurnInput,
	sha: string,
): Promise<void> {
	const stored = await deps.appCommits.findBranch(input.projectId, "main");
	const storedHead = stored?.headSha ?? null;
	// A lost CAS leaves a committed row with another head, so this read
	// finds one. A null head means another writer removed the row after the
	// CAS, for example a project delete. Nothing here can repair that.
	if (storedHead === null) {
		throw new VersionConflictError();
	}
	const ancestor = await sandbox.exec(
		"git",
		["merge-base", "--is-ancestor", storedHead, sha],
		{ cwd: sandbox.workspaceDir },
	);
	const advanced =
		ancestor.exitCode === 0 &&
		(await deps.appCommits.upsertBranchHead(input.projectId, "main", {
			headSha: sha,
			expectedHeadSha: storedHead,
			userId: input.userId,
			organizationId: input.organizationId,
		}));
	if (!advanced) {
		throw new VersionConflictError();
	}
}

// One push gets a new "push-main" credential. The retry runs after
// `ensureRepository`, which can take minutes, so it never reuses the first
// JWT. It must not throw on the first failure; a missing repository earns
// one retry after `ensure`. The push carries the JWT inside the URL.
// LIMIT: sandbox code can still get the JWT while the push runs. A same-user
// process reads it from /proc/<pid>/cmdline (the Vercel sandbox has no
// hidepid). These git config keys in `.git/config` or `~/.gitconfig` still
// apply: `url.<base>.insteadOf`, `include.path`, and `http.*`. A live probe
// sent the JWT to the host that `insteadOf` set. An `http.proxy` with
// `http.sslVerify=false` also exposes the JWT. The refs claim and the TTL
// stop a force push, a push to another ref, and a late use. They do not stop
// a delete of `main` (see the LIMIT at `PUSH_MAIN_REFS`).
// Upgrade: push from the Trigger worker with a git bundle made in the
// sandbox, or through the code.storage commit API.
async function pushOnce(
	sandbox: SandboxReader,
	gitStore: GitStore,
	projectId: string,
): Promise<{
	result: SandboxExecResult;
	/** The JWT of this push, to mask in an error message. */
	password: string;
	/** The authenticated URL; print it only through `redactRemoteUrl`. */
	pushUrl: string;
}> {
	const credential = await gitStore.issueCredential(
		projectId,
		PUSH_CREDENTIAL_TTL_SECONDS,
		"push-main",
	);
	const pushUrl = authenticatedRemoteUrl(credential.remoteUrl, credential);
	// `--no-verify` skips the pre-push hook a second way, next to the flags.
	const result = await sandbox.exec(
		"git",
		[...SAFE_GIT_CONFIG_ARGS, "push", "--no-verify", pushUrl, "HEAD:main"],
		{ cwd: sandbox.workspaceDir },
	);
	return { result, password: credential.password, pushUrl };
}
