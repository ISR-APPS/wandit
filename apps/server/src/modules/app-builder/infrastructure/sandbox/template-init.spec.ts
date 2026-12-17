import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { TemplateArchiveMissingError } from "../../domain/errors/template-archive-missing.error";
import type {
	SandboxCreateOptions,
	SandboxLogger,
} from "../../domain/ports/sandbox-provider";
import {
	FAKE_WORKSPACE_DIR,
	FakeSandboxProvider,
} from "./fake-sandbox.provider";
import {
	ArchiveTemplateInit,
	hashTemplateArchive,
	resolveTemplateArchiveDir,
} from "./template-init";

const CREATE_OPTIONS: SandboxCreateOptions = {
	devCommand: "pnpm dev",
	devPort: 3000,
	env: {},
	framework: "web-app",
	organizationId: null,
	ownerUserId: "user-1",
	templateVersion: "web-app@1.0.0",
};

const OK = { exitCode: 0, stderr: "", stdout: "" };
const FAIL = { exitCode: 1, stderr: "failed", stdout: "" };

async function templateDirWithArchive() {
	const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-"));
	await writeFile(join(dir, "web-app-1.0.0.tar.gz"), "fake-archive");
	return dir;
}

function execLines(provider: FakeSandboxProvider): string[] {
	return provider.calls
		.filter((call) => call.method === "exec")
		.map((call) => call.detail ?? "");
}

describe("resolveTemplateArchiveDir", () => {
	it("returns the explicit env folder unchanged", () => {
		expect(
			resolveTemplateArchiveDir("/opt/wandit/templates", "/elsewhere"),
		).toBe("/opt/wandit/templates");
	});

	it("picks <cwd>/templates when it exists", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "wandit-cwd-"));
		await mkdir(join(cwd, "templates"));

		expect(resolveTemplateArchiveDir(undefined, cwd)).toBe(
			join(cwd, "templates"),
		);
	});

	it("picks <cwd>/../../templates for a process started in apps/server", async () => {
		const root = await mkdtemp(join(tmpdir(), "wandit-root-"));
		await mkdir(join(root, "templates"));
		await mkdir(join(root, "apps", "server"), { recursive: true });

		expect(
			resolveTemplateArchiveDir(undefined, join(root, "apps", "server")),
		).toBe(join(root, "templates"));
	});

	it("falls back to the repo folder next to the source when nothing exists", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "wandit-empty-"));

		// The fallback names a real path so a missing archive error can show it.
		expect(
			resolveTemplateArchiveDir(undefined, cwd).endsWith("/templates"),
		).toBe(true);
	});
});

describe("ArchiveTemplateInit", () => {
	it("uploads, extracts, installs offline, and commits a fresh repo", async () => {
		const provider = new FakeSandboxProvider();
		for (const command of ["mkdir", "tar", "pnpm"]) {
			provider.respondTo(command, OK);
		}
		for (const result of [FAIL, OK, OK, OK]) {
			provider.respondTo("git", result);
		}
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		const init = new ArchiveTemplateInit(await templateDirWithArchive());

		await init.apply(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});

		expect(execLines(provider)).toEqual([
			`mkdir -p ${FAKE_WORKSPACE_DIR}`,
			`tar -xzf /tmp/template.tar.gz -C ${FAKE_WORKSPACE_DIR}`,
			"pnpm install --frozen-lockfile --offline",
			"git rev-parse --git-dir",
			"git init",
			"git add -A",
			"git -c user.name=wandit -c user.email=builder@wandit.dev commit -m init: template web-app@1.0.0",
		]);
		// A fixed date: the same files give the same root commit in every sandbox.
		expect(provider.execOptions.at(-1)?.env).toEqual({
			GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
			GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
		});
	});

	it("falls back to an online install when the offline install fails", async () => {
		const provider = new FakeSandboxProvider();
		provider.respondTo("mkdir", OK);
		provider.respondTo("tar", OK);
		provider.respondTo("pnpm", FAIL);
		provider.respondTo("pnpm", OK);
		provider.respondTo("git", OK);
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		const init = new ArchiveTemplateInit(await templateDirWithArchive());

		await init.apply(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});

		expect(execLines(provider)).toContain("pnpm install --frozen-lockfile");
		expect(
			execLines(provider).filter((line) => line.startsWith("git ")),
		).toEqual(["git rev-parse --git-dir"]);
	});

	it("throws TemplateArchiveMissingError naming the path when the archive is absent", async () => {
		const provider = new FakeSandboxProvider();
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		const emptyDir = await mkdtemp(join(tmpdir(), "wandit-tpl-empty-"));
		const init = new ArchiveTemplateInit(emptyDir);

		const promise = init.apply(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});
		await expect(promise).rejects.toBeInstanceOf(TemplateArchiveMissingError);
		await expect(promise).rejects.toThrow(
			join(emptyDir, "web-app-1.0.0.tar.gz"),
		);
	});

	it("installs the current template when the archive of an older pin is not shipped", async () => {
		const provider = new FakeSandboxProvider();
		for (const command of ["mkdir", "tar", "pnpm"]) {
			provider.respondTo(command, OK);
		}
		for (const result of [FAIL, OK, OK, OK]) {
			provider.respondTo("git", result);
		}
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-current-"));
		await writeFile(join(dir, "web-app-1.1.0.tar.gz"), "current-archive");
		await mkdir(join(dir, "web-app"));
		await writeFile(
			join(dir, "web-app", "template_version"),
			"web-app@1.1.0\n2026-11-03\n",
		);

		await new ArchiveTemplateInit(dir).apply(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});

		// The commit names the files on the disk, not the pin of the project.
		expect(execLines(provider).at(-1)).toContain(
			"init: template web-app@1.1.0",
		);
	});
});

// Packs `files` with the system tar, like templates/*/scripts/pack.mjs,
// with every file time set to `time` (touch -t format). `links` maps a
// symlink path to its target.
async function pack(
	files: Record<string, string>,
	time: string,
	links: Record<string, string> = {},
) {
	const root = await mkdtemp(join(tmpdir(), "wandit-pack-"));
	const source = join(root, "source");
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(source, path)), { recursive: true });
		await writeFile(join(source, path), content);
		execFileSync("touch", ["-t", time, join(source, path)]);
	}
	for (const [path, target] of Object.entries(links)) {
		await symlink(target, join(source, path));
	}
	const archive = join(root, "template.tar.gz");
	execFileSync("tar", ["-czf", archive, "-C", source, "."], {
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
	return readFile(archive);
}

describe("hashTemplateArchive", () => {
	const FILES = { "package.json": "{}", "src/app.tsx": "export {};" };

	it("gives the same hash for the same files packed at another time", async () => {
		const first = await pack(FILES, "202601010000");
		const second = await pack(FILES, "202609260000");

		// The bytes differ (file times), so the hash must read the content.
		expect(first.equals(second)).toBe(false);
		expect(hashTemplateArchive(second)).toBe(hashTemplateArchive(first));
	});

	it("gives a new hash when one file changes", async () => {
		const first = await pack(FILES, "202601010000");
		const changed = await pack(
			{ ...FILES, "src/app.tsx": "export const x = 1;" },
			"202601010000",
		);

		expect(hashTemplateArchive(changed)).not.toBe(hashTemplateArchive(first));
	});

	it("gives a new hash when a symlink gets a new target", async () => {
		const first = await pack(FILES, "202601010000", {
			"tsconfig.json": "package.json",
		});
		const moved = await pack(FILES, "202601010000", {
			"tsconfig.json": "src/app.tsx",
		});

		expect(hashTemplateArchive(moved)).not.toBe(hashTemplateArchive(first));
	});

	it("contentHash hashes the archive of the template version", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-hash-"));
		const bytes = await pack(FILES, "202601010000");
		await writeFile(join(dir, "web-app-1.0.0.tar.gz"), bytes);

		const hash = await new ArchiveTemplateInit(dir).contentHash({
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});

		expect(hash).toBe(hashTemplateArchive(bytes));
	});
});

describe("ArchiveTemplateInit.replaceOldTemplateFiles", () => {
	// templates/web-app/vite.config.ts at commit 2426225b. CI clones with
	// depth 1, so the spec cannot read it from git history.
	const OLD_VITE_CONFIG = [
		"// Vite build configuration for the generated web app.",
		"// The dev server and the Cloudflare worker build read this file.",
		"// WANDIT_PREVIEW_HOST opens the sandbox dev server to the preview iframe.",
		'import { cloudflare } from "@cloudflare/vite-plugin";',
		'import tailwindcss from "@tailwindcss/vite";',
		'import { tanstackStart } from "@tanstack/react-start/plugin/vite";',
		'import viteReact from "@vitejs/plugin-react";',
		'import { defineConfig } from "vite";',
		"",
		"// The sandbox sets this variable to the public preview hostname.",
		"const previewHost = process.env.WANDIT_PREVIEW_HOST;",
		"",
		"export default defineConfig({",
		"\tresolve: {",
		"\t\t// Vite reads the ~/* alias from tsconfig.json paths.",
		"\t\ttsconfigPaths: true,",
		"\t},",
		"\tserver: {",
		"\t\t// The preview tunnel needs an explicit host allowlist.",
		"\t\tallowedHosts: previewHost ? [previewHost] : [],",
		"\t\t// clientPort and wss point the HMR client at the HTTPS tunnel on 443.",
		"\t\t// `port` would bind a second WebSocket server that the sandbox rejects.",
		"\t\tws: previewHost",
		'\t\t\t? { host: previewHost, clientPort: 443, protocol: "wss" }',
		"\t\t\t: undefined,",
		"\t},",
		"\tplugins: [",
		'\t\tcloudflare({ viteEnvironment: { name: "ssr" } }),',
		"\t\ttanstackStart({",
		"\t\t\t// Public pages are prerendered at build time. Auth pages stay dynamic.",
		"\t\t\tprerender: { enabled: true },",
		"\t\t}),",
		"\t\tviteReact(),",
		"\t\ttailwindcss(),",
		"\t],",
		"});",
		"",
	].join("\n");
	const CURRENT_VITE_CONFIG = "export default {}; // the archive copy\n";
	const VITE_CONFIG = `${FAKE_WORKSPACE_DIR}/vite.config.ts`;

	/** A web-app archive with the current file, and a sandbox with `restored`. */
	async function setup(restored: string | null, logger?: SandboxLogger) {
		const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-vite-"));
		await writeFile(
			join(dir, "web-app-1.0.0.tar.gz"),
			await pack({ "vite.config.ts": CURRENT_VITE_CONFIG }, "202601010000"),
		);
		const provider = new FakeSandboxProvider();
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		if (restored !== null) {
			await handle.writeFiles([{ content: restored, path: VITE_CONFIG }]);
		}
		const callsBefore = provider.calls.length;
		return {
			dir,
			handle,
			init: new ArchiveTemplateInit(dir, logger),
			/** Vendor calls after the setup, by method name. */
			vendorCalls: () =>
				provider.calls.slice(callsBefore).map((call) => call.method),
			/** The sandbox file as text, or null when it is absent. */
			viteConfig: async () => {
				const bytes = await handle.readFile(VITE_CONFIG);
				return bytes === null ? null : new TextDecoder().decode(bytes);
			},
		};
	}

	it.each([
		{
			name: "replaces an old web-app file",
			framework: "web-app",
			restored: OLD_VITE_CONFIG,
			expected: CURRENT_VITE_CONFIG,
			// The next reads are `.claude/settings.json`, `.claude/hooks/pre-tool-use.mjs`, and `README.md`.
			calls: ["readFile", "writeFiles", "readFile", "readFile", "readFile"],
		},
		{
			name: "keeps an old file that the agent changed",
			framework: "web-app",
			restored: `${OLD_VITE_CONFIG}// edited\n`,
			expected: `${OLD_VITE_CONFIG}// edited\n`,
			calls: ["readFile", "readFile", "readFile", "readFile"],
		},
		{
			name: "keeps a missing file missing",
			framework: "web-app",
			restored: null,
			expected: null,
			calls: ["readFile", "readFile", "readFile", "readFile"],
		},
		{
			name: "reads no Vite config in a mobile-app project",
			framework: "mobile-app",
			restored: OLD_VITE_CONFIG,
			expected: OLD_VITE_CONFIG,
			// `.claude/settings.json`, `.claude/hooks/pre-tool-use.mjs`, and `README.md` apply to mobile-app.
			calls: ["readFile", "readFile", "readFile"],
		},
	])("$name", async ({ framework, restored, expected, calls }) => {
		const { init, handle, vendorCalls, viteConfig } = await setup(restored);

		await init.replaceOldTemplateFiles(handle, {
			framework,
			templateVersion: `${framework}@1.0.0`,
		});

		expect(vendorCalls()).toEqual(calls);
		expect(await viteConfig()).toBe(expected);
	});

	it("logs with the projectId and resolves when the archive is missing", async () => {
		const warnings: Record<string, string>[] = [];
		const logger: SandboxLogger = {
			error: () => undefined,
			info: () => undefined,
			warn: (_message, fields) => {
				warnings.push(fields);
			},
		};
		const { init, handle, viteConfig } = await setup(OLD_VITE_CONFIG, logger);

		// The sandbox start must go on with the old file.
		await init.replaceOldTemplateFiles(handle, {
			framework: "web-app",
			templateVersion: "web-app@9.9.9",
		});

		expect(warnings).toEqual([expect.objectContaining({ projectId: "p1" })]);
		expect(await viteConfig()).toBe(OLD_VITE_CONFIG);
	});

	it("keeps the old vite config of an older pin, because the current config needs a file the project lacks", async () => {
		const { dir, init, handle, viteConfig } = await setup(OLD_VITE_CONFIG);
		await mkdir(join(dir, "web-app"));
		await writeFile(
			join(dir, "web-app", "template_version"),
			"web-app@1.0.0\n",
		);

		await init.replaceOldTemplateFiles(handle, {
			framework: "web-app",
			templateVersion: "web-app@0.9.0",
		});

		expect(await viteConfig()).toBe(OLD_VITE_CONFIG);
	});

	it.each([
		["the pin", "mobile-app-1.0.0.tar.gz"],
		[
			"the current version when the pin is not shipped",
			"mobile-app-1.2.0.tar.gz",
		],
	])("replaces the settings.json that lacks the git restore, stash, and clean denies from the archive of %s", async (_case, archiveName) => {
		const current = await readFile(
			resolve(
				dirname(fileURLToPath(import.meta.url)),
				"../../../../../../../templates/mobile-app/.claude/settings.json",
			),
			"utf8",
		);
		const buildDenyBlock =
			',\n\t\t\t"Bash(pnpm run build*)",\n\t\t\t"Bash(pnpm build*)",\n\t\t\t"Bash(vite build*)",\n\t\t\t"Bash(pnpm exec vite build*)",\n\t\t\t"Bash(npx vite build*)",\n\t\t\t"Bash(pnpm run smoke*)",\n\t\t\t"Bash(pnpm smoke*)"';
		// The file of commit cca4e62c is the current file without these three lines,
		// without the deny lines of the 4 theme files, without the build/smoke denies,
		// and with matcher "*".
		const old = [
			"theme.json",
			"theme.ts",
			"theme-options.ts",
			"engine.css",
		].reduce(
			(text, file) =>
				text.replace(
					`\t\t\t"Edit(src/styles/${file})",\n\t\t\t"Write(src/styles/${file})",\n`,
					"",
				),
			current
				.replace(
					'\t\t\t"Bash(git restore*)",\n\t\t\t"Bash(git stash*)",\n\t\t\t"Bash(git clean*)",\n',
					"",
				)
				.replace(buildDenyBlock, "")
				.replace(
					'"matcher": "Bash|Edit|MultiEdit|Write|NotebookEdit"',
					'"matcher": "*"',
				),
		);
		// An unchanged string makes the case pass with no replacement.
		expect(old).not.toBe(current);
		const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-settings-"));
		await writeFile(
			join(dir, archiveName),
			await pack({ ".claude/settings.json": current }, "202601010000"),
		);
		await mkdir(join(dir, "mobile-app"));
		await writeFile(
			join(dir, "mobile-app", "template_version"),
			"mobile-app@1.2.0\n",
		);
		const provider = new FakeSandboxProvider();
		const handle = await provider.getOrCreate("p1", {
			...CREATE_OPTIONS,
			framework: "mobile-app",
		});
		const settingsPath = `${FAKE_WORKSPACE_DIR}/.claude/settings.json`;
		await handle.writeFiles([{ content: old, path: settingsPath }]);

		await new ArchiveTemplateInit(dir).replaceOldTemplateFiles(handle, {
			framework: "mobile-app",
			templateVersion: "mobile-app@1.0.0",
		});

		const restored = await handle.readFile(settingsPath);
		expect(restored === null ? null : new TextDecoder().decode(restored)).toBe(
			current,
		);
	});

	it("syncs settings.json with matcher '*' on existing projects", async () => {
		const currentSettings = await readFile(
			resolve(
				dirname(fileURLToPath(import.meta.url)),
				"../../../../../../../templates/web-app/.claude/settings.json",
			),
			"utf8",
		);
		const oldSettings = currentSettings
			.replace(
				',\n\t\t\t"Bash(pnpm run build*)",\n\t\t\t"Bash(pnpm build*)",\n\t\t\t"Bash(vite build*)",\n\t\t\t"Bash(pnpm exec vite build*)",\n\t\t\t"Bash(npx vite build*)",\n\t\t\t"Bash(pnpm run smoke*)",\n\t\t\t"Bash(pnpm smoke*)"',
				"",
			)
			.replace(
				'"matcher": "Bash|Edit|MultiEdit|Write|NotebookEdit"',
				'"matcher": "*"',
			);
		const currentHook = await readFile(
			resolve(
				dirname(fileURLToPath(import.meta.url)),
				"../../../../../../../templates/web-app/.claude/hooks/pre-tool-use.mjs",
			),
			"utf8",
		);
		const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-hooks-"));
		await writeFile(
			join(dir, "web-app-1.0.0.tar.gz"),
			await pack(
				{
					".claude/hooks/pre-tool-use.mjs": currentHook,
					".claude/settings.json": currentSettings,
				},
				"202601010000",
			),
		);
		const provider = new FakeSandboxProvider();
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		const settingsPath = `${FAKE_WORKSPACE_DIR}/.claude/settings.json`;
		await handle.writeFiles([{ content: oldSettings, path: settingsPath }]);

		await new ArchiveTemplateInit(dir).replaceOldTemplateFiles(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});

		const restored = await handle.readFile(settingsPath);
		expect(restored === null ? null : new TextDecoder().decode(restored)).toBe(
			currentSettings,
		);
	});

	it("replaces a legacy internal template README.md and keeps a custom README.md", async () => {
		const repoRoot = resolve(
			dirname(fileURLToPath(import.meta.url)),
			"../../../../../../..",
		);
		// templates/web-app/README.md at commit 2426225b.
		const legacyReadme = [
			"# web-app template",
			"",
			"TanStack Start + Vite + Cloudflare Workers starter for generated wandit sites.",
			"React 19, TanStack Router, Tailwind v4, shadcn-style UI, Supabase, i18n (en/fr/ar).",
			"",
			"## How the template reaches the sandbox",
			"",
			"1. `pnpm run pack` writes `web-app-<version>.tar.gz` next to this folder.",
			"2. The sandbox init uploads the archive through the `writeFiles` interface.",
			"3. The sandbox extracts it into `/vercel/sandbox/workspace`.",
			"4. `pnpm install` runs inside the sandbox. The image pre-warms the pnpm store",
			"   from `pnpm-lock.yaml`, so the install needs no registry.",
			"",
			"## Commands",
			"",
			"- `pnpm run dev` — dev server on `0.0.0.0:5173`, strict port.",
			"- `pnpm run build` — production build for Cloudflare Workers.",
			"- `pnpm run typecheck` — `tsc --noEmit`.",
			"- `pnpm run lint` — `biome check --error-on-warnings .`",
			"- `pnpm run smoke` — frozen install, typecheck, lint, build, output checks,",
			"  and a 600 MB ceiling on the installed dev tree (the same tree the sandbox",
			"  installs; workerd alone is about 146 MB of it).",
			"- `pnpm run pack` — write the distributable archive.",
			"",
			"## Build output",
			"",
			"`pnpm run build` writes into `dist/`:",
			"",
			"- `dist/client/` — static assets and the prerendered HTML pages",
			"  (`dist/client/assets/` holds hashed JS/CSS; `dist/client/index.html` is the",
			"  prerendered landing page; `dist/client/login/` and `dist/client/app/` hold",
			"  their prerendered shells).",
			"- `dist/server/index.js` — the Worker entry bundle.",
			"- `dist/server/wrangler.json` — the generated Wrangler config the deploy uses.",
			"",
			"One Worker serves the SSR routes and holds the static assets inside it.",
			"Public routes (`/`, `/login`) prerender to full HTML at build time.",
			"`/app` renders in the browser only (`ssr: false`); its prerendered file is a",
			"shell that the client-side code fills on load.",
			"",
			"## Environment",
			"",
			"- `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` — injected at project creation.",
			"  Missing values stop the app at start (D18).",
			"- `WANDIT_PREVIEW_HOST` — set by the sandbox in dev. Used for",
			"  `server.allowedHosts` and the HMR client host on port 443.",
			"",
			"## Skills",
			"",
			"`.claude/skills/` is generated by `apps/server/scripts/export-world-skills.ts`.",
			"The sum of all world descriptions passed 8 KB, so the index is split into",
			"three skills instead of one: `design-worlds-website`, `design-worlds-product`,",
			"`design-worlds-cod`. Each world has its own `<id>/SKILL.md`, plus the six",
			"`ads-*` playbooks. Re-run the export script to regenerate; it is idempotent.",
			"",
			"## Notes for the coding agent",
			"",
			"Read `CLAUDE.md` first. The deny rules live in `.claude/settings.json`;",
			"`.claude/hooks/pre-tool-use.mjs` enforces them before every tool call.",
			"",
			"UNVERIFIED: the exact Claude Code permission-rule syntax in",
			"`.claude/settings.json` (no `@anthropic-ai/claude-*` package was installed to",
			"check against). The PreToolUse hook enforces the same list regardless, so the",
			"guard works even if a rule string needs a different form.",
			"",
		].join("\n");
		const currentReadme = await readFile(
			resolve(repoRoot, "templates/web-app/README.md"),
			"utf8",
		);
		const dir = await mkdtemp(join(tmpdir(), "wandit-tpl-readme-"));
		await writeFile(
			join(dir, "web-app-1.0.0.tar.gz"),
			await pack({ "README.md": currentReadme }, "202601010000"),
		);
		const provider = new FakeSandboxProvider();
		const handle = await provider.getOrCreate("p1", CREATE_OPTIONS);
		const readmePath = `${FAKE_WORKSPACE_DIR}/README.md`;
		await handle.writeFiles([{ content: legacyReadme, path: readmePath }]);

		await new ArchiveTemplateInit(dir).replaceOldTemplateFiles(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});

		const upgraded = await handle.readFile(readmePath);
		expect(upgraded === null ? null : new TextDecoder().decode(upgraded)).toBe(
			currentReadme,
		);

		const customReadme = "# My custom app\n";
		await handle.writeFiles([{ content: customReadme, path: readmePath }]);
		await new ArchiveTemplateInit(dir).replaceOldTemplateFiles(handle, {
			framework: "web-app",
			templateVersion: "web-app@1.0.0",
		});
		const kept = await handle.readFile(readmePath);
		expect(kept === null ? null : new TextDecoder().decode(kept)).toBe(
			customReadme,
		);
	});
});
