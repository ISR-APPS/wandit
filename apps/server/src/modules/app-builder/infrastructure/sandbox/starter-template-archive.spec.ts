import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
	SandboxExecOptions,
	SandboxFile,
} from "../../domain/ports/sandbox-provider";
import { applyStarterTemplateArchive } from "./starter-template-archive";

const STARTER_TEMPLATE_ID = "stillwater-sauna";

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { force: true, recursive: true });
	}
});

// A sandbox whose "/" is a new temp folder. It runs the real tar, cp, rm, and mkdir.
// The prefix is a string join: path.join removes a last "/.", the bug that this spec catches.
function folderSandbox() {
	const root = mkdtempSync(join(tmpdir(), "starter-archive-"));
	tempRoots.push(root);
	const inRoot = (path: string) =>
		path.startsWith("/") ? `${root}${path}` : path;
	const workspaceDir = "/workspace";
	mkdirSync(inRoot(workspaceDir));
	return {
		root,
		sandbox: {
			exec: async (
				command: string,
				args: string[],
				options?: SandboxExecOptions,
			) => {
				const result = spawnSync(command, args.map(inRoot), {
					cwd: options?.cwd === undefined ? undefined : inRoot(options.cwd),
					encoding: "utf8",
				});
				if (result.error !== undefined) {
					throw result.error;
				}
				return {
					exitCode: result.status ?? 1,
					stderr: result.stderr,
					stdout: result.stdout,
				};
			},
			readFile: async (path: string) =>
				existsSync(inRoot(path)) ? readFileSync(inRoot(path)) : null,
			workspaceDir,
			writeFiles: async (files: SandboxFile[]) => {
				for (const file of files) {
					mkdirSync(dirname(inRoot(file.path)), { recursive: true });
					writeFileSync(inRoot(file.path), file.content);
				}
			},
		},
	};
}

// The bytes of a `starter-<id>.tar.gz` with `manifest.json` and `files/src/app.tsx`.
function archiveBytes(): Uint8Array {
	const source = mkdtempSync(join(tmpdir(), "starter-source-"));
	tempRoots.push(source);
	writeFileSync(
		join(source, "manifest.json"),
		JSON.stringify({ id: STARTER_TEMPLATE_ID, removed: [] }),
	);
	mkdirSync(join(source, "files", "src"), { recursive: true });
	writeFileSync(join(source, "files", "src", "app.tsx"), "export {};\n");
	const archivePath = join(source, "archive.tar.gz");
	// COPYFILE_DISABLE stops macOS tar from adding "._" metadata files.
	const tar = spawnSync(
		"tar",
		["-czf", archivePath, "-C", source, "manifest.json", "files"],
		{ encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } },
	);
	expect(tar.status, tar.stderr).toBe(0);
	return readFileSync(archivePath);
}

describe("applyStarterTemplateArchive", () => {
	it("copies the content of files/ into the workspace, not the folder itself", async () => {
		const { root, sandbox } = folderSandbox();

		await applyStarterTemplateArchive(sandbox, {
			bytes: archiveBytes(),
			starterTemplateId: STARTER_TEMPLATE_ID,
		});

		expect(existsSync(join(root, "workspace", "src", "app.tsx"))).toBe(true);
		expect(existsSync(join(root, "workspace", "files"))).toBe(false);
	});
});
