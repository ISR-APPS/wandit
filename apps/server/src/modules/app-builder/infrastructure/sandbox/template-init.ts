/**
 * Initializes a fresh sandbox disk from a template archive.
 * `VercelSandboxProvider` calls `apply` when the vendor creates a new
 * sandbox without the template snapshot, and when it builds that snapshot.
 * It calls `contentHash` for the snapshot name, and `replaceOldTemplateFiles`
 * after the repo restore of a new sandbox and before the dev server starts on
 * a resume. The idle sweep never calls it.
 * Reads the archive from the repo `templates/` folder that WANDIT-168 fills.
 * A deploy ships only the current archive, so an older pin reads that one.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";

import { OLD_TEMPLATE_README_SHA256 } from "../../domain/code-tree";
import { TemplateArchiveMissingError } from "../../domain/errors/template-archive-missing.error";
import type {
	SandboxHandle,
	SandboxLogger,
} from "../../domain/ports/sandbox-provider";
import { isRegularFile, tarEntries } from "../archive/tar-gz";
import {
	profileForFramework,
	readFirstLine,
	TEMPLATE_PROFILES,
} from "./template-profiles";

/** Nest token for the `TemplateInit` implementation. */
export const TEMPLATE_INIT = Symbol.for("app-builder.template-init");

/** What a template init needs to put a project skeleton into a sandbox. */
export interface TemplateInit {
	apply(
		sandbox: SandboxHandle,
		options: { framework: string; templateVersion: string },
	): Promise<void>;
	/**
	 * SHA-256 hex of the files `apply` writes. Two packs of the same files
	 * give the same hash, so it keys the template snapshot.
	 */
	contentHash(options: {
		framework: string;
		templateVersion: string;
	}): Promise<string>;
	/**
	 * Writes the archive copy over each file of `OLD_TEMPLATE_FILES` that is
	 * byte-equal to an old template version. Any other content stays.
	 * An older pin reads the current archive, except for a `pinnedArchiveOnly` file.
	 * Never throws: a failure only logs, and the next start tries again.
	 */
	replaceOldTemplateFiles(
		sandbox: SandboxHandle,
		options: { framework: string; templateVersion: string },
	): Promise<void>;
}

/**
 * Picks the folder that holds the `<framework>-<version>.tar.gz` archives.
 * `explicitDir` is `TEMPLATE_ARCHIVE_DIR` from the env and wins when set: a
 * deployed worker or API carries the archive at a fixed path. Otherwise the
 * first existing candidate wins: `<cwd>/templates`, `<cwd>/../../templates`
 * (the Trigger dev worker, the API, and the harness host run from
 * `apps/server`), then `templates/` next to this source file. The Trigger
 * worker bundles this file under `.trigger/`, so the source path alone is
 * wrong there. The last candidate is returned even when absent, so the error
 * names a path.
 */
export function resolveTemplateArchiveDir(
	explicitDir: string | undefined,
	cwd: string = process.cwd(),
): string {
	if (explicitDir) {
		return resolve(explicitDir);
	}
	const sourceRelative = resolve(
		dirname(fileURLToPath(import.meta.url)),
		"../../../../../../../templates",
	);
	const candidates = [
		resolve(cwd, "templates"),
		resolve(cwd, "../../templates"),
		sourceRelative,
	];
	return candidates.find((dir) => existsSync(dir)) ?? sourceRelative;
}

/** The archive folder this process uses; see `resolveTemplateArchiveDir`. */
export const TEMPLATE_ARCHIVE_DIR = resolveTemplateArchiveDir(
	env.TEMPLATE_ARCHIVE_DIR,
);

/** Upload target for the archive; `tar` reads it from here. */
const ARCHIVE_PATH = "/tmp/template.tar.gz";

/**
 * Author and committer date of the template commit. A fixed date gives the
 * same commit SHA for the same files, so every sandbox of one template
 * shares its root commit with the code.storage copy.
 */
const TEMPLATE_COMMIT_DATE = "2000-01-01T00:00:00Z";

/** One template file that an old project repo can bring back. */
type OldTemplateFile = {
	/** Path from the project root. The archive uses the same path. */
	path: string;
	/** The `projects.framework` values whose template ships the file. */
	frameworks: readonly string[];
	/** SHA-256 hex of each old version, from the git history of `templates/`. */
	oldSha256: readonly string[];
	/** True when the current copy needs files that an older pin lacks. Then only the archive of the pin can replace it. */
	pinnedArchiveOnly: boolean;
};

/**
 * Template files with a known bad old version. Each project repo commits the
 * template, so a restore or a resume brings the old file back.
 */
const OLD_TEMPLATE_FILES: readonly OldTemplateFile[] = [
	{
		// `server.ws.host` sends the raw sandbox host to the browser, so HMR
		// skips the preview proxy (WANDIT-281).
		path: "vite.config.ts",
		frameworks: [TEMPLATE_PROFILES.web.framework],
		oldSha256: [
			// templates/web-app/vite.config.ts at commit 2426225b.
			"d4c38320ad9d77e2cb31adf75926e2a08f23a81007c81c6e9267faae3735b776",
		],
		// The current config imports `vite-plugins/wandit-source.ts`. An old project lacks it.
		pinnedArchiveOnly: true,
	},
	{
		// A relative hook path fails open after `cd src` (WANDIT-180), and
		// older copies used matcher "*" or lacked git/theme denies.
		path: ".claude/settings.json",
		frameworks: [
			TEMPLATE_PROFILES.web.framework,
			TEMPLATE_PROFILES.mobile.framework,
			TEMPLATE_PROFILES.desktop.framework,
		],
		oldSha256: [
			// web-app at commit 2426225b.
			"3a6541d9af588c5dcbe46aac164f5c8466020ec38cd3a40796f816e62b093212",
			// web-app at commit 92710d54, mobile-app at commit d9b8d3b9.
			"ef4b9ac841b7c18865918694971f927bdbf15fd4ef3f4619585d6051038be3af",
			// web-app and mobile-app at commit c90761e6.
			"8f303450eb4120f47a883ef7e16c30ca6ba9272b4b4b62572aabe2bc477d55a9",
			// web-app and mobile-app at commit cca4e62c. It has no git restore, stash, or clean deny.
			"92973d67fab5b79e9b8fa0f0a603acfb01571d295668c1509288c7ebb6d19732",
			// web-app and mobile-app at commit 3ddcef73. It lacks theme-file denies and uses matcher "*".
			"2b21da337a5e8fa31230a56afdfcea3297e4acaa89bd84d677bc7eedfcb211a4",
			// web-app and mobile-app at commit 2062b927. It uses matcher "*".
			"328a28f3436da3f9759291307b0e476cbcaa87318ada711a075a39772b6da246",
			// desktop-app at commit 40548c00. It uses matcher "*".
			"78678b1187926ca97fe94d3c007356fd093c4f13badbb5f04bba74b0058b09a4",
			// web-app and mobile-app before Track A build/smoke denies.
			"f3aafd21a65bd916d1db020c1482a4bd247fec42a41439042ecf3c48b326ede4",
			// desktop-app before Track A build/smoke denies.
			"3d94f6646a889250f529cc354b062fc4662b06cf673d329ca7e74f55ac0b0c5a",
		],
		// Every template version ships the hook file that the current copy calls.
		pinnedArchiveOnly: false,
	},
	{
		// Older hooks failed open on empty/invalid stdin and skipped symlink resolution.
		path: ".claude/hooks/pre-tool-use.mjs",
		frameworks: [
			TEMPLATE_PROFILES.web.framework,
			TEMPLATE_PROFILES.mobile.framework,
			TEMPLATE_PROFILES.desktop.framework,
		],
		oldSha256: [
			// web-app at commit 2426225b.
			"4a8d6418135f9fdd76f1f2f6b730e658fee2853590765f03338f56dfdbc255ac",
			// web-app at commit 92710d54.
			"2ad0d67b23a7971fc84d28ce8126f0cdaa6732ca9f61c59da31017b9cd8d129b",
			// web-app, mobile-app, and desktop-app at commit c90761e6.
			"e3be02daf00eee168a570c9da82624363879669b521306bd9955739586802e08",
			// web-app, mobile-app, and desktop-app before keyword-stripped bash deny checks.
			"8c557d7b554c7535ed44bf950a63520caf8c1dcab9fe4881b74aef575d39c675",
		],
		// The hook uses Node built-ins only and fits every older project version.
		pinnedArchiveOnly: false,
	},
	{
		// Older template READMEs hold internal repo and agent notes, not user docs.
		path: "README.md",
		frameworks: [
			TEMPLATE_PROFILES.web.framework,
			TEMPLATE_PROFILES.mobile.framework,
			TEMPLATE_PROFILES.desktop.framework,
		],
		oldSha256: OLD_TEMPLATE_README_SHA256,
		// The user-facing README needs no extra template files.
		pinnedArchiveOnly: false,
	},
	{
		// Older desktop db.ts copies lack the saveFile export helper (and 1.0.0 lacks Electron).
		path: "src/lib/db.ts",
		frameworks: [TEMPLATE_PROFILES.desktop.framework],
		oldSha256: [
			// desktop-app@1.0.0 at commit 40548c00e.
			"f48b775b6cd9e7973180a5011027827ae3513d69fa87a1f620eb98166979017e",
			// desktop-app@1.1.0 at commit 7e754084c.
			"7e0941e8b36ecfa5676ed74033cecdc0e316c78cab3cde9ba307c81d469302c4",
		],
		// Uses only existing template deps (@tauri-apps/api, zod, preview-db.ts).
		pinnedArchiveOnly: false,
	},
];

/**
 * SHA-256 hex of the regular files and symlinks in a `.tar.gz`, by path,
 * mode, and content. It ignores file times and entry order, which change
 * with each checkout that packs the same files.
 */
export function hashTemplateArchive(archive: Uint8Array): string {
	const entries: string[] = [];
	for (const entry of tarEntries(archive)) {
		if (isRegularFile(entry)) {
			entries.push(`${entry.path}\0${entry.mode}\0${sha256Hex(entry.content)}`);
		} else if (entry.type === "2") {
			entries.push(`${entry.path}\0${entry.mode}\0->${entry.linkTarget}`);
		}
	}
	return sha256Hex(entries.sort().join("\n"));
}

/** Bytes of the regular file at `path` in a `.tar.gz`, or null when absent. */
function archiveFileContent(
	archive: Uint8Array,
	path: string,
): Uint8Array | null {
	for (const entry of tarEntries(archive)) {
		if (isRegularFile(entry) && entry.path === path) {
			return entry.content;
		}
	}
	return null;
}

function sha256Hex(content: Uint8Array | string): string {
	return createHash("sha256").update(content).digest("hex");
}

/**
 * Uploads `<framework>-<semver>.tar.gz`, extracts it into
 * `sandbox.workspaceDir`, installs dependencies, and commits the result
 * so later turns diff against a clean baseline.
 */
export class ArchiveTemplateInit implements TemplateInit {
	constructor(
		/** Folder that holds the archive files, for example `templates/`. */
		private readonly templateDir: string,
		private readonly logger: SandboxLogger = Sentry.logger,
	) {}

	async apply(
		sandbox: SandboxHandle,
		options: { framework: string; templateVersion: string },
	): Promise<void> {
		const archive = await this.readArchive(options);

		await sandbox.writeFiles([{ content: archive.bytes, path: ARCHIVE_PATH }]);
		await this.mustRun(sandbox, "mkdir", ["-p", sandbox.workspaceDir]);
		await this.mustRun(sandbox, "tar", [
			"-xzf",
			ARCHIVE_PATH,
			"-C",
			sandbox.workspaceDir,
		]);

		// The image ships a warm pnpm store; offline first keeps the create fast.
		const offline = await sandbox.exec(
			"pnpm",
			["install", "--frozen-lockfile", "--offline"],
			{ cwd: sandbox.workspaceDir },
		);
		if (offline.exitCode !== 0) {
			// LIMIT: the sandbox image warms only the web-app pnpm store, so a mobile install downloads every package. Upgrade: fetch the mobile-app lockfile in the image too.
			this.logger.warn("sandbox.template-init.offline-install-miss", {
				sandboxId: sandbox.providerSandboxId,
			});
			await this.mustRun(sandbox, "pnpm", ["install", "--frozen-lockfile"], {
				cwd: sandbox.workspaceDir,
			});
		}

		const hasRepo = await sandbox.exec("git", ["rev-parse", "--git-dir"], {
			cwd: sandbox.workspaceDir,
		});
		if (hasRepo.exitCode !== 0) {
			await this.mustRun(sandbox, "git", ["init"], {
				cwd: sandbox.workspaceDir,
			});
			await this.mustRun(sandbox, "git", ["add", "-A"], {
				cwd: sandbox.workspaceDir,
			});
			await this.mustRun(
				sandbox,
				"git",
				[
					"-c",
					"user.name=wandit",
					"-c",
					"user.email=builder@wandit.dev",
					"commit",
					"-m",
					`init: template ${archive.templateVersion}`,
				],
				{
					cwd: sandbox.workspaceDir,
					env: {
						GIT_AUTHOR_DATE: TEMPLATE_COMMIT_DATE,
						GIT_COMMITTER_DATE: TEMPLATE_COMMIT_DATE,
					},
				},
			);
		}
	}

	async contentHash(options: {
		framework: string;
		templateVersion: string;
	}): Promise<string> {
		return hashTemplateArchive((await this.readArchive(options)).bytes);
	}

	async replaceOldTemplateFiles(
		sandbox: SandboxHandle,
		options: { framework: string; templateVersion: string },
	): Promise<void> {
		for (const file of OLD_TEMPLATE_FILES) {
			// A file of another template makes no vendor call.
			if (!file.frameworks.includes(options.framework)) {
				continue;
			}
			const path = posix.join(sandbox.workspaceDir, file.path);
			try {
				const current = await sandbox.readFile(path);
				// A missing file or other bytes are the work of the agent or the user.
				if (current === null || !file.oldSha256.includes(sha256Hex(current))) {
					continue;
				}
				const archive = await this.readArchive(options, file.pinnedArchiveOnly);
				const replacement = archiveFileContent(archive.bytes, file.path);
				// An archive packed before the fix holds an old file too.
				if (
					replacement === null ||
					file.oldSha256.includes(sha256Hex(replacement))
				) {
					throw new Error(
						`Template ${archive.templateVersion} has no current ${file.path}`,
					);
				}
				await sandbox.writeFiles([{ content: replacement, path }]);
				this.logger.info("sandbox.template-init.old-file-replaced", {
					path: file.path,
					projectId: sandbox.projectId,
					sandboxId: sandbox.providerSandboxId,
				});
			} catch (error) {
				// The sandbox start goes on with the old file; the next start tries again.
				this.logger.warn("sandbox.template-init.old-file-replace-failed", {
					error: getErrorMessage(error),
					path: file.path,
					projectId: sandbox.projectId,
					sandboxId: sandbox.providerSandboxId,
				});
			}
		}
	}

	/**
	 * The archive bytes and the version they hold. A deploy ships only the
	 * current archive, so a missing older archive falls back to the current
	 * version, unless `pinnedOnly` is true. The repo restore then puts back the
	 * project files. Throws `TemplateArchiveMissingError` when no archive exists.
	 */
	private async readArchive(
		options: { framework: string; templateVersion: string },
		pinnedOnly = false,
	): Promise<{ bytes: Buffer; templateVersion: string }> {
		const pinnedPath = this.archivePath(options);
		try {
			return {
				bytes: await this.readArchiveFile(pinnedPath),
				templateVersion: options.templateVersion,
			};
		} catch (error) {
			// Line 1 of the version file is the version a new project gets.
			const templateVersion = pinnedOnly
				? null
				: readFirstLine(
						join(
							this.templateDir,
							profileForFramework(options.framework).versionFile,
						),
					);
			// With no other version to try, the error names the pinned path.
			if (
				templateVersion === null ||
				this.archivePath({ ...options, templateVersion }) === pinnedPath
			) {
				throw error;
			}
			const bytes = await this.readArchiveFile(
				this.archivePath({ ...options, templateVersion }),
			);
			this.logger.info("sandbox.template-init.archive-fallback", {
				currentVersion: templateVersion,
				framework: options.framework,
				pinnedVersion: options.templateVersion,
			});
			return { bytes, templateVersion };
		}
	}

	private archivePath(options: {
		framework: string;
		templateVersion: string;
	}): string {
		// "web-app@1.0.0" and "1.0.0" both map to `web-app-1.0.0.tar.gz`.
		const version = options.templateVersion.split("@").pop();
		return join(this.templateDir, `${options.framework}-${version}.tar.gz`);
	}

	private readArchiveFile(archivePath: string): Promise<Buffer> {
		return readFile(archivePath).catch((error: unknown) => {
			throw new TemplateArchiveMissingError(archivePath, error);
		});
	}

	private async mustRun(
		sandbox: SandboxHandle,
		command: string,
		args: string[],
		options?: { cwd: string; env?: Record<string, string> },
	): Promise<void> {
		const result = await sandbox.exec(command, args, options);
		if (result.exitCode !== 0) {
			throw new Error(
				`Template init failed at "${command} ${args.join(" ")}" ` +
					`in sandbox ${sandbox.providerSandboxId}: ${result.stderr}`,
			);
		}
	}
}
