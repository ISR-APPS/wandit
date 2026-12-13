/**
 * Full-area error fallback for routes and the root Sentry ErrorBoundary.
 * main.tsx mounts RouteError as the router defaultErrorComponent and ErrorScreen as the root fallback.
 * Reloads the page once on stale deploy chunk errors, guarded by sessionStorage.
 */

import type { ErrorComponentProps } from "@tanstack/react-router";
import { useEffect } from "react";

// Browser and bundler error messages emitted when a fresh deploy invalidates an old JS/CSS chunk.
const CHUNK_LOAD_ERROR_PATTERN =
	/failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading (?:css )?chunk|unable to preload css/i;

/** Prefix of the per-path sessionStorage guard key. */
const CHUNK_RELOAD_KEY_PREFIX = "wandit:chunk-reload:";

/** Window during which a second chunk error on the same path does not auto-reload, ms. */
const CHUNK_RELOAD_TTL_MS = 60_000;

/** Browser dependencies of `reloadOnceForChunkError`, injectable for unit specs. */
export type ChunkReloadDeps = {
	/** Current route pathname used to scope the one-shot reload guard. */
	pathname: string;
	/** Session storage that persists the last reload timestamp across one page reload. */
	storage: Pick<Storage, "getItem" | "setItem">;
	/** Reloads the current page. Defaults to `window.location.reload`. */
	reload: () => void;
	/** Current epoch timestamp in ms. Defaults to `Date.now()`. */
	now: number;
};

/** True when a route error comes from a stale dynamic-import chunk after a deploy. */
export function isChunkLoadError(error: unknown): boolean {
	if (error instanceof Error && error.name === "ChunkLoadError") {
		return true;
	}
	const message = error instanceof Error ? error.message : String(error);
	return CHUNK_LOAD_ERROR_PATTERN.test(message);
}

/**
 * Reloads the page once per pathname within `CHUNK_RELOAD_TTL_MS` to recover from a stale deploy.
 * Returns true when it triggers a reload, false when the guard blocks a repeat reload or storage fails.
 */
export function reloadOnceForChunkError(
	deps?: Partial<ChunkReloadDeps>,
): boolean {
	const pathname = deps?.pathname ?? window.location.pathname;
	const now = deps?.now ?? Date.now();
	const reload = deps?.reload ?? (() => window.location.reload());
	const key = `${CHUNK_RELOAD_KEY_PREFIX}${pathname}`;
	try {
		const storage = deps?.storage ?? window.sessionStorage;
		const raw = storage.getItem(key);
		// sessionStorage is untrusted input: only a finite recent timestamp blocks the reload.
		const lastReloadAt = raw === null ? Number.NaN : Number(raw);
		if (
			Number.isFinite(lastReloadAt) &&
			now >= lastReloadAt &&
			now - lastReloadAt < CHUNK_RELOAD_TTL_MS
		) {
			return false;
		}
		storage.setItem(key, String(now));
	} catch (storageError) {
		// Without a stored guard, auto-reloading risks an infinite reload loop.
		console.warn("Chunk reload guard unavailable", storageError);
		return false;
	}
	reload();
	return true;
}

/** Generic full-area error state, also used as the Sentry.ErrorBoundary fallback. */
export function ErrorScreen({ message }: { message?: string }) {
	return (
		<div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 p-8 text-center">
			<h1 className="font-semibold text-xl">Something went wrong</h1>
			{message ? (
				<p className="max-w-md text-muted-foreground text-sm">{message}</p>
			) : null}
			<button
				type="button"
				className="rounded-md border px-4 py-2 text-sm hover:bg-accent"
				onClick={() => window.location.reload()}
			>
				Reload page
			</button>
		</div>
	);
}

/**
 * Router defaultErrorComponent. Presentation plus a one-shot reload on stale
 * deploy chunk errors; Sentry capture already happened in defaultOnCatch.
 */
export default function RouteError({ error }: ErrorComponentProps) {
	const isChunkError = isChunkLoadError(error);
	useEffect(() => {
		if (!isChunkError) return;
		reloadOnceForChunkError();
	}, [isChunkError]);

	return (
		<ErrorScreen
			message={error instanceof Error ? error.message : String(error)}
		/>
	);
}
