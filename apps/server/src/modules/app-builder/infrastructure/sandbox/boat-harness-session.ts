/**
 * `HarnessV1NetworkSandboxSession` adapter over one live Boat.dev sandbox.
 * `BoatSandboxHandle.harnessSession()` creates it for `HarnessAgent` and
 * `prepareSandboxForHarness`. Calls Boat command streaming, file I/O, and
 * port-host callbacks provided by `BoatSandboxHandle`.
 */
import { posix } from "node:path";

import {
	HarnessCapabilityUnsupportedError,
	type HarnessV1NetworkPolicy,
	type HarnessV1NetworkSandboxSession,
	type HarnessV1PortEndpoint,
} from "@ai-sdk/harness";

import type { SandboxNetworkPolicy } from "../../domain/ports/sandbox-provider";
import { SANDBOX_DENIED_RANGES } from "./network-policy";
import { buildShellScript } from "./sandbox-shared";

/** Restricted file/process view derived from `@ai-sdk/harness` (no extra dep). */
type RestrictedSandboxSession = ReturnType<
	HarnessV1NetworkSandboxSession["restricted"]
>;

/** Spawned process handle derived from `@ai-sdk/harness`. */
type SpawnedSandboxProcess = Awaited<
	ReturnType<RestrictedSandboxSession["spawn"]>
>;

/** Returns 1-based inclusive `[startLine, endLine]` from `text`, or all of `text`. */
function sliceTextLines(
	text: string,
	startLine?: number,
	endLine?: number,
): string {
	if (startLine === undefined && endLine === undefined) {
		return text;
	}
	const lines = text.split("\n");
	const start = Math.max(1, startLine ?? 1) - 1;
	const end = endLine === undefined ? lines.length : Math.max(start, endLine);
	return lines.slice(start, end).join("\n");
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** One parsed private or public Boat hosted port endpoint. */
export type BoatPortEndpoint = {
	/** Bare hostname (`<sub-port>.on.boat.dev`). */
	host: string;
	/** Private `_port_auth` cookie token, or null when public. */
	token: string | null;
};

/** One streamed frame from Boat's `followCommand` async generator. */
export type BoatStreamFrame = {
	type: string;
	data?: string;
	exitCode?: number | null;
	message?: string;
};

/** Narrow Boat handle operations that `BoatNetworkSandboxSession` needs. */
export type BoatSessionAdapter = {
	/** Boat sandbox id (`bx_...`). */
	readonly id: string;
	/** Default working directory of the Boat VM (`/home/user`). */
	readonly defaultWorkingDirectory: string;
	/** Currently hosted ports on this sandbox. */
	getPorts(): ReadonlyArray<number>;
	/** Resolves host and `_port_auth` token for an exposed port. */
	resolvePort(port: number): Promise<BoatPortEndpoint>;
	/** Reads a file under `/home/user` or `/tmp`, or null when missing. */
	readFile(path: string): Promise<Uint8Array | null>;
	/** Writes one file (creates parent dirs and chunks files > 4 MiB). */
	writeFile(path: string, content: Uint8Array): Promise<void>;
	/** Starts a detached `bash -s` command via stdin and returns its process id. */
	startDetachedScript(
		script: string,
		env?: Record<string, string>,
	): Promise<number>;
	/** Streams a detached process's stdout/stderr/exit frames until end. */
	followProcess(
		processId: number,
		signal?: AbortSignal,
	): AsyncIterable<BoatStreamFrame>;
	/** Terminates a detached process tree. Idempotent. */
	stopProcess(processId: number): Promise<void>;
	/** Applies a live outbound network policy on the sandbox. */
	setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

/**
 * Formats a `BoatPortEndpoint` into a `HarnessV1PortEndpoint`.
 * Strips `?_token=` from the URL and passes `_port_auth` in `headers.Cookie`
 * so WebSocket clients never hit Boat's 302 cookie-set redirect.
 */
export function toHarnessPortEndpoint(
	endpoint: BoatPortEndpoint,
	protocol: "http" | "https" | "ws" = "https",
): HarnessV1PortEndpoint {
	const scheme = protocol === "ws" ? "wss" : "https";
	return {
		...(endpoint.token !== null
			? { headers: { Cookie: `_port_auth=${endpoint.token}` } }
			: {}),
		url: `${scheme}://${endpoint.host}`,
	};
}

/** Resolves a relative harness path under `defaultWorkingDirectory`. */
function resolveSandboxPath(baseDir: string, path: string): string {
	return posix.isAbsolute(path) ? path : posix.join(baseDir, path);
}

/** Collects a `ReadableStream<Uint8Array>` into one contiguous `Uint8Array`. */
async function collectBytes(
	stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Maps a `HarnessV1NetworkPolicy` to our domain `SandboxNetworkPolicy`. */
function fromHarnessNetworkPolicy(
	policy: HarnessV1NetworkPolicy,
): SandboxNetworkPolicy {
	if (policy.mode === "allow-all") {
		return { allowedHosts: ["*"], deniedRanges: [...SANDBOX_DENIED_RANGES] };
	}
	if (policy.mode === "deny-all") {
		throw new Error("Boat sandbox session does not allow deny-all policy");
	}
	const allowedHosts = [...(policy.allowedHosts ?? [])];
	if (allowedHosts.length === 0) {
		throw new Error(
			"Boat sandbox session requires non-empty allowedHosts in custom policy",
		);
	}
	return {
		allowedHosts,
		deniedRanges: [...(policy.deniedCIDRs ?? SANDBOX_DENIED_RANGES)],
	};
}

/** Converts a Node `BufferEncoding` name safely; defaults to `"utf-8"`. */
function toBufferEncoding(encoding?: string): BufferEncoding {
	const normalized = (encoding ?? "utf-8").toLowerCase();
	if (
		normalized === "utf-8" ||
		normalized === "utf8" ||
		normalized === "ascii" ||
		normalized === "latin1" ||
		normalized === "base64" ||
		normalized === "hex" ||
		normalized === "utf16le"
	) {
		return normalized;
	}
	return "utf-8";
}

/**
 * Creates a `HarnessV1NetworkSandboxSession` backed by `BoatSessionAdapter`.
 * Omits `setRequestTransformations` and `addRequestTransformations` because
 * Boat has no boundary header-injection proxy; `@ai-sdk/harness-claude-code`
 * falls back to passing the short-lived per-run proxy token in env.
 */
export function createBoatHarnessSession(
	adapter: BoatSessionAdapter,
): HarnessV1NetworkSandboxSession {
	const readBinaryFile: RestrictedSandboxSession["readBinaryFile"] = async ({
		path,
		abortSignal,
	}) => {
		abortSignal?.throwIfAborted();
		return adapter.readFile(
			resolveSandboxPath(adapter.defaultWorkingDirectory, path),
		);
	};

	const readFile: RestrictedSandboxSession["readFile"] = async (options) => {
		const bytes = await readBinaryFile(options);
		if (bytes === null) {
			return null;
		}
		return new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		});
	};

	const readTextFile: RestrictedSandboxSession["readTextFile"] = async ({
		path,
		encoding,
		startLine,
		endLine,
		abortSignal,
	}) => {
		const bytes = await readBinaryFile({ abortSignal, path });
		if (bytes === null) {
			return null;
		}
		const text = Buffer.from(bytes).toString(toBufferEncoding(encoding));
		return sliceTextLines(text, startLine, endLine);
	};

	const writeBinaryFile: RestrictedSandboxSession["writeBinaryFile"] = async ({
		path,
		content,
		abortSignal,
	}) => {
		abortSignal?.throwIfAborted();
		await adapter.writeFile(
			resolveSandboxPath(adapter.defaultWorkingDirectory, path),
			content,
		);
	};

	const writeFile: RestrictedSandboxSession["writeFile"] = async ({
		path,
		content,
		abortSignal,
	}) => {
		abortSignal?.throwIfAborted();
		const bytes = await collectBytes(content);
		await writeBinaryFile({ abortSignal, content: bytes, path });
	};

	const writeTextFile: RestrictedSandboxSession["writeTextFile"] = async ({
		path,
		content,
		encoding,
		abortSignal,
	}) => {
		const bytes = new Uint8Array(
			Buffer.from(content, toBufferEncoding(encoding)),
		);
		await writeBinaryFile({ abortSignal, content: bytes, path });
	};

	const spawn: RestrictedSandboxSession["spawn"] = async ({
		command,
		workingDirectory,
		env,
		abortSignal,
	}): Promise<SpawnedSandboxProcess> => {
		abortSignal?.throwIfAborted();
		const cwd =
			workingDirectory !== undefined
				? resolveSandboxPath(adapter.defaultWorkingDirectory, workingDirectory)
				: adapter.defaultWorkingDirectory;
		// Send the command through `bash -s` stdin so secret args never hit Boat history.
		const processId = await adapter.startDetachedScript(
			buildShellScript(command, cwd),
			env,
		);

		// `waitForBridgeReady` cancels `stdout` once `bridge-meta.json` appears.
		// Track closed flags in refs so cancelled streams never throw or abort `stderr`.
		const stdoutSink: {
			closed: boolean;
			controller: ReadableStreamDefaultController<Uint8Array> | null;
		} = { closed: false, controller: null };
		const stderrSink: {
			closed: boolean;
			controller: ReadableStreamDefaultController<Uint8Array> | null;
		} = { closed: false, controller: null };

		const stdout = new ReadableStream<Uint8Array>({
			cancel() {
				stdoutSink.closed = true;
				stdoutSink.controller = null;
			},
			start(controller) {
				stdoutSink.controller = controller;
			},
		});
		const stderr = new ReadableStream<Uint8Array>({
			cancel() {
				stderrSink.closed = true;
				stderrSink.controller = null;
			},
			start(controller) {
				stderrSink.controller = controller;
			},
		});

		const closeStreams = () => {
			for (const sink of [stdoutSink, stderrSink]) {
				if (!sink.closed && sink.controller !== null) {
					sink.closed = true;
					try {
						sink.controller.close();
					} catch {
						// Stream was already closed by the reader.
					}
					sink.controller = null;
				}
			}
		};

		let killed = false;
		const kill = async (): Promise<void> => {
			if (killed) {
				return;
			}
			killed = true;
			await adapter.stopProcess(processId);
		};

		const onAbort = () => {
			void kill().catch(() => undefined);
		};
		if (abortSignal !== undefined) {
			abortSignal.addEventListener("abort", onAbort, { once: true });
		}

		const waitPromise = (async (): Promise<{ exitCode: number }> => {
			let exitCode = 0;
			try {
				for await (const frame of adapter.followProcess(
					processId,
					abortSignal,
				)) {
					if (frame.type === "stdout" && typeof frame.data === "string") {
						if (!stdoutSink.closed && stdoutSink.controller !== null) {
							stdoutSink.controller.enqueue(textEncoder.encode(frame.data));
						}
					} else if (
						frame.type === "stderr" &&
						typeof frame.data === "string"
					) {
						if (!stderrSink.closed && stderrSink.controller !== null) {
							stderrSink.controller.enqueue(textEncoder.encode(frame.data));
						}
					} else if (frame.type === "exit") {
						exitCode = typeof frame.exitCode === "number" ? frame.exitCode : 1;
					} else if (frame.type === "error") {
						throw new Error(
							frame.message ?? "Boat command stream returned an error",
						);
					}
				}
				if (abortSignal?.aborted) {
					throw abortSignal.reason ?? new Error("Command aborted");
				}
				return { exitCode };
			} finally {
				closeStreams();
				if (abortSignal !== undefined) {
					abortSignal.removeEventListener("abort", onAbort);
				}
			}
		})();

		// Prevent unhandled rejection when callers only detach without awaiting `wait()`.
		waitPromise.catch(() => undefined);

		return {
			kill,
			pid: processId,
			stderr,
			stdout,
			wait: () => waitPromise,
		};
	};

	const run: RestrictedSandboxSession["run"] = async (options) => {
		const proc = await spawn(options);
		const [stdoutBytes, stderrBytes, exited] = await Promise.all([
			collectBytes(proc.stdout),
			collectBytes(proc.stderr),
			proc.wait(),
		]);
		return {
			exitCode: exited.exitCode,
			stderr: textDecoder.decode(stderrBytes),
			stdout: textDecoder.decode(stdoutBytes),
		};
	};

	const description = `Boat.dev Ubuntu 24.04 sandbox (default working directory: ${adapter.defaultWorkingDirectory})`;

	const restrictedView: RestrictedSandboxSession = {
		description,
		readBinaryFile,
		readFile,
		readTextFile,
		run,
		spawn,
		writeBinaryFile,
		writeFile,
		writeTextFile,
	};

	const getPortEndpoint: HarnessV1NetworkSandboxSession["getPortEndpoint"] =
		async ({ port, protocol }) => {
			const exposedPorts = adapter.getPorts();
			if (!exposedPorts.includes(port)) {
				throw new HarnessCapabilityUnsupportedError({
					harnessId: "boat-sandbox",
					message: `Port ${port} is not exposed on this sandbox. Exposed ports: [${exposedPorts.join(", ")}].`,
				});
			}
			const endpoint = await adapter.resolvePort(port);
			return toHarnessPortEndpoint(endpoint, protocol);
		};

	return {
		...restrictedView,
		defaultWorkingDirectory: adapter.defaultWorkingDirectory,
		// BoatSandboxProvider owns the VM lifecycle; harness stop/destroy are no-ops.
		destroy: () => Promise.resolve(),
		getPortEndpoint,
		getPortUrl: async (options) => (await getPortEndpoint(options)).url,
		id: adapter.id,
		get ports() {
			return adapter.getPorts();
		},
		restricted: () => restrictedView,
		setNetworkPolicy: async (policy) => {
			await adapter.setNetworkPolicy(fromHarnessNetworkPolicy(policy));
		},
		stop: () => Promise.resolve(),
	};
}
