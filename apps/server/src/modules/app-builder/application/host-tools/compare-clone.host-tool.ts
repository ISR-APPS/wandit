/**
 * The `compare_clone` host tool of the builder turn. The agent calls it to
 * measure how close its page is to a page that `capture_site` captured.
 * `BuilderHostToolRegistry` builds it once per build turn of a web app.
 * It reads the capture folder and the screenshot from the sandbox, compares
 * them with `diffCloneBands`, and writes the diff images back. It is free.
 */
import { posix } from "node:path";

import {
	type CompareCloneHostToolInput,
	type CompareCloneHostToolOutput,
	compareCloneHostToolInputSchema,
	type SiteCaptureManifest,
	siteCaptureManifestSchema,
} from "@wandit/contracts";
import { getErrorMessage } from "@wandit/observability/error";
import { type Tool, tool } from "ai";

import type { HostToolContext } from "../../domain/ports/host-tools";
import type {
	SandboxFile,
	SandboxHandle,
} from "../../domain/ports/sandbox-provider";
import {
	CLONE_BAND_PASS_PERCENT,
	CLONE_CAPTURE_ROOT_DIR,
	cloneFileNumberOf,
} from "../../domain/site-clone";
import { diffCloneBands } from "../../infrastructure/site-clone/band-images";

/** The tool name that the registry and the clone rules of `site-clone.ts` share. */
export const COMPARE_CLONE_TOOL_NAME = "compare_clone";

/**
 * Hard cap of `compare_clone` calls in one builder turn. The clone rules ask
 * for 4 desktop and 3 mobile calls. The cap stops an endless fix loop.
 */
export const BUILDER_MAX_CLONE_COMPARES_PER_TURN = 8;

// The image types that `agent-browser screenshot` can write.
const SCREENSHOT_EXTENSION = /\.(?:jpe?g|png)$/;
// 20 MiB combined cap across capture.json, the clone screenshot, and all source bands.
// Keeps task RAM bounded and prevents OOM when diffing long captures.
const MAX_TOTAL_COMPARE_BYTES = 20 * 1024 * 1024;
// 10 s cap on the sandbox `stat` preflight command.
const STAT_TIMEOUT_MS = 10_000;
// 30 s cap on image decoding and diffing so a malformed image cannot stall the turn.
const DIFF_TIMEOUT_MS = 30_000;

// Security check: `readFile` loads the full file into the task process. A symlink
// to a device (such as /dev/zero), a FIFO, or oversized files would exhaust RAM.
// Runs `stat` without `-L` so symlinks report as "symbolic link" and are rejected.
// Returns total bytes of existing regular files when within `remainingBytes`, or null on failure.
async function measureRegularFiles(
	sandbox: SandboxHandle,
	paths: string[],
	remainingBytes: number,
): Promise<number | null> {
	// No `-L`: symlinks must not be followed. "%F|%s" prints file kind and byte size.
	const result = await sandbox.exec("stat", ["-c", "%F|%s", "--", ...paths], {
		timeoutMs: STAT_TIMEOUT_MS,
	});
	// Exit 1 means only that a path is missing. A higher code means stat did not run.
	if (result.exitCode > 1) {
		return null;
	}
	let totalBytes = 0;
	for (const line of result.stdout
		.split("\n")
		.filter((entry) => entry !== "")) {
		const [kind, sizeText] = line.split("|");
		const size = Number(sizeText);
		if (
			(kind !== "regular file" && kind !== "regular empty file") ||
			!Number.isFinite(size) ||
			size < 0
		) {
			return null;
		}
		totalBytes += size;
		if (totalBytes > remainingBytes) {
			return null;
		}
	}
	return totalBytes;
}

// Races `work` against a timer and clears the timer on settle so no handle leaks.
async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`Operation timed out after ${timeoutMs} ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

// Reads `capture.json` of one capture folder. Null means no capture: the file is absent or is not a manifest.
async function readCaptureManifest(
	sandbox: SandboxHandle,
	captureDir: string,
): Promise<SiteCaptureManifest | null> {
	const bytes = await sandbox.readFile(`${captureDir}/capture.json`);
	if (bytes === null) {
		return null;
	}
	let json: unknown;
	try {
		json = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		// The agent can write this file. A text that is not JSON is the same as no capture.
		return null;
	}
	const manifest = siteCaptureManifestSchema.safeParse(json);
	return manifest.success ? manifest.data : null;
}

/**
 * Builds the AI SDK tool the harness sees. The call counter is a closure
 * here because the registry calls this factory once per turn. A bad input
 * and a sandbox failure answer `failed`. The tool never throws.
 */
export function createCompareCloneTool(
	deps: { logger: Pick<Console, "info" | "warn"> },
	context: HostToolContext,
): Tool<CompareCloneHostToolInput, CompareCloneHostToolOutput> {
	let compareSequence = 0;

	return tool({
		description:
			"Compare a full-page screenshot of your preview with the captured " +
			"page. First save the screenshot under /tmp with `agent-browser " +
			"screenshot --full`. Returns the mismatch percent of each band. For " +
			`each band above ${CLONE_BAND_PASS_PERCENT} %, it writes an image of ` +
			"your band with the different pixels in red. Free. Max " +
			`${BUILDER_MAX_CLONE_COMPARES_PER_TURN} calls per turn.`,
		inputSchema: compareCloneHostToolInputSchema,
		execute: async ({
			captureId,
			screenshotPath,
			viewport,
		}): Promise<CompareCloneHostToolOutput> => {
			const startedAt = Date.now();
			const finish = (
				output: CompareCloneHostToolOutput,
			): CompareCloneHostToolOutput => {
				deps.logger.info("host-tool.compare_clone", {
					durationMs: Date.now() - startedAt,
					status: output.status,
					turnId: context.turnId,
					viewport,
					worstPercent:
						output.status === "compared" ? output.worstPercent : null,
				});
				return output;
			};
			const fail = (message: string): CompareCloneHostToolOutput =>
				finish({ message, status: "failed" });

			// Security check: the host reads this file, so the agent must not name a project file.
			// `normalize` resolves each ".." segment, so a path that starts with /tmp/ after it stays in /tmp.
			const clonePath = posix.normalize(screenshotPath);
			if (
				!clonePath.startsWith("/tmp/") ||
				!SCREENSHOT_EXTENSION.test(clonePath)
			) {
				return fail(
					"screenshotPath must be a .jpg, .jpeg, or .png file under /tmp.",
				);
			}

			if (compareSequence >= BUILDER_MAX_CLONE_COMPARES_PER_TURN) {
				return fail(
					`Compare budget exhausted (${BUILDER_MAX_CLONE_COMPARES_PER_TURN} per turn)`,
				);
			}
			// The tool calls of one step run at the same time. Each call takes its slot
			// before the first await, so they cannot pass the cap together.
			compareSequence += 1;
			const callsLeft = BUILDER_MAX_CLONE_COMPARES_PER_TURN - compareSequence;

			// The input schema permits only 16 hex chars in `captureId`, so this path stays in the folder.
			const captureDir = `${CLONE_CAPTURE_ROOT_DIR}/${captureId}`;
			const sourcePathOf = (band: number) =>
				`${captureDir}/${viewport}/${cloneFileNumberOf(band)}.jpg`;

			try {
				const initialBytes = await measureRegularFiles(
					context.sandbox,
					[`${captureDir}/capture.json`, clonePath],
					MAX_TOTAL_COMPARE_BYTES,
				);
				if (initialBytes === null) {
					return fail(
						"The screenshot or capture.json is above 20 MB or is not a regular file. Save the screenshot as a JPEG of quality 80.",
					);
				}
				const manifest = await readCaptureManifest(context.sandbox, captureDir);
				if (manifest === null) {
					return fail("No capture with this id. Call capture_site first.");
				}
				const source = manifest[viewport];
				// `capture_site` keeps a capture whose mobile screenshot failed.
				if (source === null) {
					return fail(
						"This capture has no mobile bands. Compare the desktop viewport only.",
					);
				}

				const sourcePaths = Array.from(
					{ length: source.bandCount },
					(_, index) => sourcePathOf(index + 1),
				);
				// Security check: verify combined size across screenshot and all bands before reading them into RAM.
				const bandBytes = await measureRegularFiles(
					context.sandbox,
					sourcePaths,
					MAX_TOTAL_COMPARE_BYTES - initialBytes,
				);
				if (bandBytes === null) {
					return fail(
						"The capture bands and screenshot exceed 20 MB total or contain a non-regular file. Call capture_site again.",
					);
				}

				const cloneScreenshot = await context.sandbox.readFile(clonePath);
				if (cloneScreenshot === null) {
					return fail(
						`No file at ${clonePath}. Save the screenshot there first.`,
					);
				}
				let totalReadBytes = cloneScreenshot.byteLength;
				if (totalReadBytes > MAX_TOTAL_COMPARE_BYTES) {
					return fail(
						"The screenshot is above 20 MB. Save the screenshot as a JPEG of quality 80.",
					);
				}

				// Read bands sequentially and track actual bytes to avoid parallel RAM spikes or TOCTOU growth.
				const sourceBands: Uint8Array[] = [];
				for (const path of sourcePaths) {
					const bandFile = await context.sandbox.readFile(path);
					// The agent can delete a file of the capture folder.
					if (bandFile === null) {
						return fail(
							"A band file of the capture is missing. Call capture_site again.",
						);
					}
					totalReadBytes += bandFile.byteLength;
					if (totalReadBytes > MAX_TOTAL_COMPARE_BYTES) {
						return fail(
							"The capture bands and screenshot exceed 20 MB total. Call capture_site again.",
						);
					}
					sourceBands.push(bandFile);
				}

				let diff: Awaited<ReturnType<typeof diffCloneBands>>;
				try {
					diff = await withTimeout(
						diffCloneBands(sourceBands, cloneScreenshot, viewport),
						DIFF_TIMEOUT_MS,
					);
				} catch (error) {
					// sharp throws on a file that is not an image, or timeout fires on a stalled decode.
					deps.logger.warn("host-tool.compare_clone.unreadable-image", {
						message: getErrorMessage(error),
						turnId: context.turnId,
					});
					return fail("The screenshot is not a readable image.");
				}

				const diffFiles: SandboxFile[] = [];
				const bands = diff.bands.map(
					({ diffImage, mismatchPercent }, index) => {
						const band = index + 1;
						let diffPath: string | null = null;
						if (diffImage !== null) {
							diffPath = `${captureDir}/diff/${viewport}-${cloneFileNumberOf(band)}.jpg`;
							diffFiles.push({ content: diffImage, path: diffPath });
						}
						return {
							band,
							diffPath,
							mismatchPercent,
							sourcePath: sourcePathOf(band),
						};
					},
				);
				if (diffFiles.length > 0) {
					await context.sandbox.writeFiles(diffFiles);
				}

				return finish({
					bands,
					callsLeft,
					cloneHeightCssPx: diff.cloneHeightCssPx,
					passed: bands.every(
						(band) => band.mismatchPercent <= CLONE_BAND_PASS_PERCENT,
					),
					sourceHeightCssPx: source.pageHeightCssPx,
					status: "compared",
					viewport,
					worstPercent: Math.max(...bands.map((band) => band.mismatchPercent)),
				});
			} catch (error) {
				// A sandbox read or write failed. Nothing is half done: a later call writes the diff files again.
				deps.logger.warn("host-tool.compare_clone.sandbox-failed", {
					message: getErrorMessage(error),
					turnId: context.turnId,
				});
				return fail("The sandbox did not answer. Try once more.");
			}
		},
	});
}
