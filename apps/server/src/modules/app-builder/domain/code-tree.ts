/**
 * Pure helpers of the Code view (WANDIT-271): the path rule, the file tree,
 * the file the view opens first, the files the tree answer carries, and the
 * legacy template README hash check.
 * `CodeService` calls them with the blob paths of the stored commit. A
 * project with no commit gives the `git ls-files` paths of its sandbox.
 * `McpChangesService` calls `isWritableCodePath`, `VersionsService` calls
 * `isAgentFilePath`, and `ArchiveTemplateInit` reads `OLD_TEMPLATE_README_SHA256`.
 * This file does no I/O.
 */
import { createHash } from "node:crypto";

import type { CodeTreeNode } from "@wandit/contracts";

/**
 * The files the Code view opens first, in this order (WANDIT-271). The
 * web-app template has `src/routes/index.tsx`; another project opens the
 * first file of the tree.
 */
const DEFAULT_FILE_PATHS = ["src/routes/index.tsx", "src/app.tsx"];

/**
 * Most paths that one prefetch command reads. The paths travel as command
 * arguments: 300 paths of at most 4096 bytes stay under the Linux
 * ARG_MAX of about 2 MB.
 */
const PREFETCH_MAX_PATHS = 300;

/** 4096 bytes, the Linux PATH_MAX. A longer path cannot name a file. */
const PREFETCH_MAX_PATH_BYTES = 4_096;

// Folders that the Code view hides, at any depth. `.git` holds the repository internals.
// `.claude` holds the agent settings, hooks, and skills: not app code.
const HIDDEN_FOLDER_NAMES = new Set([".git", ".claude"]);

// Agent instruction files that the Code view hides, at any depth. They are not app code.
const HIDDEN_FILE_NAMES = new Set([
	"CLAUDE.md",
	"CLAUDE.local.md",
	"AGENTS.md",
	"STARTER.md",
]);

// Root host metadata files that the Code view hides. Only the root file has this meaning.
const HIDDEN_ROOT_PATHS = new Set(["template_version"]);

/**
 * SHA-256 hex digests of internal template README.md files shipped before
 * user-facing READMEs replaced them. `CodeService` hides matching root READMEs,
 * and `ArchiveTemplateInit.replaceOldTemplateFiles` replaces them on sandbox start.
 */
export const OLD_TEMPLATE_README_SHA256: readonly string[] = [
	// templates/web-app/README.md at commits b6f4ebd2 through 2426225b.
	"b89fcb0617678b8b0b7e15a9c6fa1e00370340b06da9193c86e8ce4f38320833",
	"07c7f33e4f4f0a0a7b939d4fd0a4406db87fdf1370e955061253259bf88d8461",
	"c71a164e1cd8fa6eb2cda8c8377824465065dac4c3bc0da43b78b3dedd6f756d",
	"d0a264ff5cad73ea3e6c34ea262eff83e5cde23f4a15ef0a23ab099e5a404f01",
	"907d5f8f1ee78bf00d451e35b5e61367130b04de01c51b71c0886f2fa2f7b018",
	"0b79951ab22f3b877c05b3d976f4af112357b635ff6120c09852b53223d319fb",
	"aa1b2762a3e61d9960e58b0880a80f412b24c7feff84d697dcd8a0df125bb17d",
	"2b68167247252f567063aab431773c3b1209af14ed0be393cbf0c489f05f8534",
	"10cb2805de2639738e9072250a210eabd230f5e30eafeca7496fb23e95e3312f",
	"1eed0aebe33324cd5b14bee1ed57b96a6804abb1eb67eec81f29792af62bf26d",
	// templates/mobile-app/README.md at commits c697dc42 through d9b8d3b9.
	"2275625d7259566b0f0422585fad0ba6776203730cde4cb5f3bb4d348f555547",
	"76d8dc1c70e75d6388e82eecf350015845a917d9e8c3d10ff2a1e33e4080674f",
	"983257e8d642882d9af5b23e1e5ccf3d9d1faa3758181da17b582fa8de69bf5a",
	"c05c6b2d73bfacfc7840112a79cff5aaa76857594d4c585d7022d4215c27fee6",
	"b33da45f95ce32340843e8ebb492fe93c3565cc947f8dfe669be05af36598d9c",
	"94322992aaa7d0ed09c656100d927759a1dc28a1cd849e38dffd1881833f41cf",
	// templates/desktop-app/README.md at commits 7e754084 and 40548c00.
	"b7ca9c2a1f043b411d48ab39153c2c51b544f70fc19191cf62cd5b0ee804326a",
	"10c9db041c43e5468253b76de908029c2bb0e34c675e238c2b1e4d995b6b5649",
];

const OLD_TEMPLATE_README_HASH_SET = new Set(OLD_TEMPLATE_README_SHA256);

/**
 * True when `bytes` match an internal template README from git history.
 * `CodeService` uses this check to hide legacy READMEs without hiding user edits.
 */
export function isOldTemplateReadme(bytes: Uint8Array): boolean {
	return OLD_TEMPLATE_README_HASH_SET.has(
		createHash("sha256").update(bytes).digest("hex"),
	);
}

/**
 * True when the Code view and the MCP `list_files` and `read_file` tools may
 * list and read `path`, a path relative to the worktree root. A `.env*` file
 * holds env values, for example the backend `.env` that the host writes. So
 * it stays hidden, with the folders and files of the sets above.
 */
export function isReadableCodePath(path: string): boolean {
	if (path.startsWith("/") || path.includes("\0")) {
		return false;
	}
	// A segment test, not a substring test: "src/a..b.ts" stays readable.
	const hasBadSegment = path
		.split("/")
		.some(
			(segment) =>
				segment === "" ||
				segment === "." ||
				segment === ".." ||
				HIDDEN_FOLDER_NAMES.has(segment),
		);
	const fileName = path.slice(path.lastIndexOf("/") + 1);
	return (
		!hasBadSegment &&
		!fileName.startsWith(".env") &&
		!HIDDEN_FILE_NAMES.has(fileName) &&
		!HIDDEN_ROOT_PATHS.has(path)
	);
}

// The agent folder, at any depth: Claude Code loads its settings, hooks, and skills.
const AGENT_FOLDER_NAME = ".claude";

// Agent file names, at any depth. Agents load a nested CLAUDE.md or AGENTS.md as instructions.
const AGENT_FILE_NAMES = new Set([
	"CLAUDE.md",
	"CLAUDE.local.md",
	"AGENTS.md",
	".mcp.json",
	"opencode.json",
]);

/**
 * True when `path`, relative to the worktree root, is an agent instruction or config file.
 * `isWritableCodePath` denies these paths. The GitHub Update in `VersionsService` keeps their pre-merge state.
 * The match is case-sensitive, like the Linux sandbox.
 */
export function isAgentFilePath(path: string): boolean {
	const segments = path.split("/");
	return (
		segments.includes(AGENT_FOLDER_NAME) ||
		AGENT_FILE_NAMES.has(segments[segments.length - 1] ?? "")
	);
}

// Folders that an `apply_changes` path must not enter, at any depth: git internals
// and installed packages. `isAgentFilePath` covers the agent folder.
const PROTECTED_FOLDER_NAMES = new Set([".git", "node_modules"]);

// File names that `apply_changes` must not write, at any depth, after the agent files.
// pnpm and git read a nested config file too.
const PROTECTED_FILE_NAMES = new Set([
	".npmrc",
	".pnpmfile.cjs",
	".pnpmfile.mjs",
	"pnpm-workspace.yaml",
	".gitignore",
]);

// Root files that the host and the Thème sheet own. Only the file at the root has this meaning.
const PROTECTED_ROOT_PATHS = new Set([
	"template_version",
	"native-modules.json",
	"src/styles/theme.json",
	"src/styles/theme.ts",
	"src/styles/theme-options.ts",
	"src/styles/engine.css",
]);

/**
 * True when `path` holds a control character (Unicode category Cc: U+0000 to U+001F, U+007F to U+009F).
 * Security: the guarded write script reads `$(dirname -- "$1")`, and bash `$(...)` drops a trailing newline.
 * So "CLAUDE.md\n" writes CLAUDE.md. `mcpPathSchema` in `@wandit/contracts` uses the same category.
 */
function hasControlCharacter(path: string): boolean {
	return /\p{Cc}/u.test(path);
}

/**
 * True when the `apply_changes` MCP tool may write or delete `path`, a path relative to the worktree root.
 * The sandbox hook does not see these writes, so the API applies the deny list of
 * docs/features/coding-agents-mcp.md. The match is case-sensitive: the Vercel sandbox runs Linux.
 * Every `.env*` file name is denied at any depth, as `isReadableCodePath` hides them.
 * A path with a control character is denied before the segment checks.
 */
export function isWritableCodePath(path: string): boolean {
	if (
		path.startsWith("/") ||
		hasControlCharacter(path) ||
		path.includes("\\")
	) {
		return false;
	}
	const segments = path.split("/");
	const fileName = segments[segments.length - 1] ?? "";
	const hasBadSegment = segments.some(
		(segment) =>
			segment === "" ||
			segment === "." ||
			segment === ".." ||
			PROTECTED_FOLDER_NAMES.has(segment),
	);
	return (
		!hasBadSegment &&
		!fileName.startsWith(".env") &&
		!isAgentFilePath(path) &&
		!PROTECTED_FILE_NAMES.has(fileName) &&
		!PROTECTED_ROOT_PATHS.has(path)
	);
}

/** One folder while the tree builds: child folders by name, file names. */
type FolderDraft = {
	folders: Map<string, FolderDraft>;
	files: Set<string>;
};

/**
 * Builds the Code view tree from worktree paths such as `src/app.tsx`.
 * It drops each path that `isReadableCodePath` rejects and each duplicate.
 * Each level lists its folders first, then its files, both sorted by name.
 */
export function buildCodeTree(paths: string[]): CodeTreeNode[] {
	const root: FolderDraft = { files: new Set(), folders: new Map() };
	for (const path of paths) {
		if (!isReadableCodePath(path)) {
			continue;
		}
		const segments = path.split("/");
		const fileName = segments.pop() ?? path;
		let folder = root;
		for (const segment of segments) {
			let child = folder.folders.get(segment);
			if (child === undefined) {
				child = { files: new Set(), folders: new Map() };
				folder.folders.set(segment, child);
			}
			folder = child;
		}
		folder.files.add(fileName);
	}
	return toNodes(root, "");
}

// `prefix` is the folder path with a trailing "/", or "" at the root.
function toNodes(folder: FolderDraft, prefix: string): CodeTreeNode[] {
	const byName = (a: string, b: string) => a.localeCompare(b, "en");
	const folders: CodeTreeNode[] = [...folder.folders]
		.sort(([a], [b]) => byName(a, b))
		.map(([name, child]) => ({
			children: toNodes(child, `${prefix}${name}/`),
			kind: "folder",
			name,
			path: `${prefix}${name}`,
		}));
	// A turn can replace a tracked file with a folder of the same name
	// before its commit; git then lists both. The folder wins.
	const files: CodeTreeNode[] = [...folder.files]
		.filter((name) => !folder.folders.has(name))
		.sort(byName)
		.map((name) => ({ kind: "file", name, path: `${prefix}${name}` }));
	return [...folders, ...files];
}

/**
 * The file the Code view opens first: the first of `DEFAULT_FILE_PATHS`
 * that the tree holds, else the first file in display order. Null only
 * when the tree holds no file.
 */
export function pickDefaultFilePath(tree: CodeTreeNode[]): string | null {
	const filePaths = listFilePaths(tree);
	return (
		DEFAULT_FILE_PATHS.find((path) => filePaths.includes(path)) ??
		filePaths[0] ??
		null
	);
}

/**
 * The files that `GET /code` reads with the tree, so a click on them needs
 * no request: the default file first, then `src/`, then the others, in
 * display order. A skipped file still loads on a click through
 * `GET /code/file`.
 */
export function pickPrefetchPaths(tree: CodeTreeNode[]): string[] {
	const picked = listFilePaths(tree).filter(
		(path) => Buffer.byteLength(path) <= PREFETCH_MAX_PATH_BYTES,
	);
	// The Code view opens the default file first, so the path cap and the
	// byte budget must not drop it.
	const defaultPath = pickDefaultFilePath(tree);
	const isFirst = (path: string) => path === defaultPath;
	const first = picked.filter(isFirst);
	const source = picked.filter(
		(path) => !isFirst(path) && path.startsWith("src/"),
	);
	const others = picked.filter(
		(path) => !isFirst(path) && !path.startsWith("src/"),
	);
	return [...first, ...source, ...others].slice(0, PREFETCH_MAX_PATHS);
}

// Depth first, in display order: the folders of a level before its files.
function listFilePaths(nodes: CodeTreeNode[]): string[] {
	return nodes.flatMap((node) =>
		node.kind === "file" ? [node.path] : listFilePaths(node.children),
	);
}
