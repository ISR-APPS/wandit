/**
 * Mints and renews the signed preview URL of the running sandbox
 * through `GET /api/v2/projects/:id/preview-token`. PreviewPanel calls
 * it; `refresh`, `retry`, and `markNotRunning` serve the preview bridge
 * and manual retry triggers. Consecutive waking, 503, and 429 retries use
 * capped exponential backoff to avoid 429 storms when a sandbox is down.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
	getApiErrorMessage,
	getGenericApiErrorMessage,
	isApiClientError,
} from "@/lib/api-client";
import { getPreviewToken } from "../api/app-builder.services";

/** Lead before `expiresAt` at which the next mint fires, ms. The token lives 15 minutes; one minute of lead keeps the frame alive across the swap. */
const TOKEN_REFRESH_LEAD_MS = 60_000;

/** Minimum delay before a scheduled renewal fires when client clock runs ahead, ms. */
const MIN_REFRESH_DELAY_MS = 3_000;

/**
 * Exponential backoff delays between consecutive waking or transient-error retries, ms.
 * Five retries cap the loop at 6 attempts over ~60 s so a dead sandbox causes no 429 storm.
 */
const RETRY_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

/**
 * Minimum delay before the next mint after a 429, or after a failed re-mint while the
 * token still lives, ms. Keeps waking tabs below the 30 requests per minute rate limit.
 */
const MINT_RETRY_MS = 10_000;

/**
 * Time a minted preview must stay live before a `markNotRunning` report counts as a
 * fresh wake rather than a repeated proxy 503 loop, ms.
 */
const HEALTHY_PREVIEW_MS = 60_000;

/** True when a failed mint means the sandbox or preview upstream is temporarily unavailable. */
function isWakingOrUnavailableError(error: unknown): boolean {
	return (
		isApiClientError(error) &&
		(error.code === "SANDBOX_NOT_RUNNING" || error.statusCode === 503)
	);
}

/**
 * The render state of the preview iframe. `previewUrl` stays null until
 * the first mint succeeds; `errorText` holds the user-facing text of a
 * non-waking failure.
 */
export type PreviewTokenState = {
	/**
	 * `loading`: no answer yet. `waking`: no sandbox runs yet; a poll mints again.
	 * `blocked`: the sandbox runs, but the proxy answers 401 to a fresh token inside the frame.
	 */
	status: "loading" | "ready" | "waking" | "error" | "blocked";
	/** The signed iframe URL on the `f-` frame host, or null while it is unknown. */
	previewUrl: string | null;
	/**
	 * The signed URL on the `r-` run host for a top-level tab, null together with `previewUrl`.
	 * `blocked` keeps a fresh one. The frame host label is a bearer secret, so no address bar may show it.
	 */
	tabUrl: string | null;
	/** User-facing error text of the last failed mint, or null. */
	errorText: string | null;
};

/** Injected services, for the spec seam. */
export type PreviewTokenDeps = {
	getPreviewToken: typeof getPreviewToken;
};

/** Return of `usePreviewToken`: the render state plus the bridge and retry commands. */
export type UsePreviewToken = PreviewTokenState & {
	/** Mints a token now and resets the retry cap. The preview bridge and the retry button call it. A token-expired report on a fresh token shows the blocked state instead of minting. */
	refresh: () => void;
	/** Resets the retry cap and blocked state, then mints immediately. Use for explicit user retries or turn changes. */
	retry: () => void;
	/** Enters the waking state and schedules a backed-off poll. Stops with an error after consecutive proxy 503 reports hit the cap. */
	markNotRunning: () => void;
};

const defaultDeps: PreviewTokenDeps = { getPreviewToken };

const INITIAL_STATE: PreviewTokenState = {
	status: "loading",
	previewUrl: null,
	tabUrl: null,
	errorText: null,
};

/**
 * Mints a token on mount and on every `reloadKey` change. A reload resets the
 * retry cap and mints a new token; the new iframe src reloads the frame. A
 * success schedules the next mint at `expiresAt - 1 min`. `SANDBOX_NOT_RUNNING`,
 * HTTP 503, and 429 responses retry with exponential backoff up to 5 times,
 * then stop in the `error` state. A failed re-mint while the current token
 * still lives keeps the frame and retries every 10 s until expiry. After a
 * blocked frame, every mint shows `blocked` until `retry` or `reloadKey` changes.
 */
export function usePreviewToken(
	projectId: string,
	/** Bump from the reload button or turn change. Every change resets retries and mints a new token. */
	reloadKey: number,
	deps: PreviewTokenDeps = defaultDeps,
): UsePreviewToken {
	const [state, setState] = useState<PreviewTokenState>(INITIAL_STATE);

	const timerIdRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const generationRef = useRef(0);
	// Expiry of the last minted token, ms since epoch. Null after a waking or failed mint.
	const expiresAtMsRef = useRef<number | null>(null);
	// Timestamp of the last successful mint, ms since epoch. Used to detect repeated proxy 503 loops.
	const lastMintAtMsRef = useRef<number | null>(null);
	// Consecutive failed mint retries (waking, 503, 429). Reset on success, retry, or reloadKey change.
	const mintRetryCountRef = useRef(0);
	// Consecutive proxy `not-running` reports without a healthy preview window.
	const notRunningCountRef = useRef(0);
	// True after a token-expired report on a fresh token: the proxy answers 401 to a live token in the frame.
	// Then the frame claims are gone, or an `r-` host lost its cookie. No frame mounts again until a reload.
	const isFrameBlockedRef = useRef(false);

	// The function is the dep, not the deps object: an inline `{ getPreviewToken }` literal must not re-mint on every render.
	const { getPreviewToken } = deps;

	const clearTimer = useCallback(() => {
		if (timerIdRef.current !== null) {
			clearTimeout(timerIdRef.current);
			timerIdRef.current = null;
		}
	}, []);

	// The timers call `mintToken` by name, so they reach this same closure.
	const mint = useCallback(
		function mintToken() {
			const generation = ++generationRef.current;
			clearTimer();
			void getPreviewToken(projectId)
				.then((token) => {
					// A stale answer must not overwrite a newer token.
					if (generation !== generationRef.current) {
						return;
					}
					mintRetryCountRef.current = 0;
					lastMintAtMsRef.current = Date.now();
					expiresAtMsRef.current = Date.parse(token.expiresAt);
					setState({
						status: isFrameBlockedRef.current ? "blocked" : "ready",
						previewUrl: token.previewUrl,
						tabUrl: token.tabUrl,
						errorText: null,
					});
					// LIMIT: the frame reloads on every re-mint. Upgrade: renew the frame claims on the proxy without a reload.
					timerIdRef.current = setTimeout(
						mintToken,
						// A client clock ahead of the server gives a delay under 0; the refresh floor prevents tight loops.
						Math.max(
							Date.parse(token.expiresAt) - Date.now() - TOKEN_REFRESH_LEAD_MS,
							MIN_REFRESH_DELAY_MS,
						),
					);
				})
				.catch((error: unknown) => {
					if (generation !== generationRef.current) {
						return;
					}
					// Sandbox starting or upstream 503: back off exponentially and stop once retries exhaust.
					if (isWakingOrUnavailableError(error)) {
						expiresAtMsRef.current = null;
						const delay = RETRY_BACKOFF_MS[mintRetryCountRef.current];
						if (delay !== undefined) {
							mintRetryCountRef.current += 1;
							setState({
								status: "waking",
								previewUrl: null,
								tabUrl: null,
								errorText: null,
							});
							timerIdRef.current = setTimeout(mintToken, delay);
							return;
						}
					}
					// A 429 keeps the current screen and backs off, capped to prevent infinite retry storms.
					if (isApiClientError(error) && error.code === "RATE_LIMITED") {
						const backoff = RETRY_BACKOFF_MS[mintRetryCountRef.current];
						if (backoff !== undefined) {
							mintRetryCountRef.current += 1;
							console.warn("Preview token mint failed, retrying", error);
							timerIdRef.current = setTimeout(
								mintToken,
								Math.max(MINT_RETRY_MS, backoff),
							);
							return;
						}
					}
					// A failed re-mint keeps the frame while its token still lives; expiry naturally caps the retries.
					const expiresAtMs = expiresAtMsRef.current;
					if (expiresAtMs !== null && expiresAtMs > Date.now()) {
						console.warn("Preview token mint failed, retrying", error);
						timerIdRef.current = setTimeout(mintToken, MINT_RETRY_MS);
						return;
					}
					expiresAtMsRef.current = null;
					setState({
						status: "error",
						previewUrl: null,
						tabUrl: null,
						errorText: getApiErrorMessage(error),
					});
				});
		},
		[clearTimer, getPreviewToken, projectId],
	);

	const markNotRunning = useCallback(() => {
		clearTimer();
		expiresAtMsRef.current = null;
		// In-flight mints lose the race with the new poll run.
		generationRef.current += 1;
		// A preview that ran past the healthy window went to sleep normally, not in a 503 crash loop.
		if (
			lastMintAtMsRef.current !== null &&
			Date.now() - lastMintAtMsRef.current >= HEALTHY_PREVIEW_MS
		) {
			notRunningCountRef.current = 0;
		}
		const delay = RETRY_BACKOFF_MS[notRunningCountRef.current];
		// Stop after consecutive proxy 503 reports exhaust the backoff schedule to prevent a 429 storm.
		if (delay === undefined) {
			setState({
				status: "error",
				previewUrl: null,
				tabUrl: null,
				errorText: getGenericApiErrorMessage(),
			});
			return;
		}
		notRunningCountRef.current += 1;
		setState({
			status: "waking",
			previewUrl: null,
			tabUrl: null,
			errorText: null,
		});
		timerIdRef.current = setTimeout(mint, delay);
	}, [clearTimer, mint]);

	// A reload or project switch resets the retry cap and mints a fresh token.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is an intentional re-mint trigger
	useEffect(() => {
		// A reload tries the frame again: the new `?wt=` stores the frame claims again, or the report was wrong.
		isFrameBlockedRef.current = false;
		mintRetryCountRef.current = 0;
		notRunningCountRef.current = 0;
		lastMintAtMsRef.current = null;
		mint();
		return () => {
			// In-flight answers of this run must not update a newer run.
			generationRef.current += 1;
			clearTimer();
		};
	}, [mint, reloadKey, clearTimer]);

	const refresh = useCallback(() => {
		const expiresAtMs = expiresAtMsRef.current;
		// The proxy posts token-expired on every 401 of a navigation, also when
		// the frame host has no claims. A token with more than the lead left
		// proves the report is not a real expiry. A mint would loop at network
		// speed until the API answers 429.
		// LIMIT: a client clock off by more than the lead breaks the auto
		// re-mint. Upgrade: measure the token age from the mint time with
		// PREVIEW_TOKEN_TTL_SECONDS from contracts.
		if (
			expiresAtMs !== null &&
			expiresAtMs - Date.now() > TOKEN_REFRESH_LEAD_MS
		) {
			// The builder frame uses the `f-` frame host, which needs no cookie. A report on a fresh
			// token then means the frame claims are gone, or an `r-` host lost its cookie.
			// The scheduled re-mint keeps running, so `tabUrl` stays valid for "Open in a new tab".
			// The new tab opens the `r-` run host, which sets a first-party cookie.
			// LIMIT: in the blocked state, nothing renews the token of the new tab. The tab works for 1 to 15 min.
			// Then it shows the proxy expired page, which posts its restart message to a parent frame only.
			// Upgrade: a top-level expired page that tells the user to open the tab again.
			isFrameBlockedRef.current = true;
			setState((current) => ({ ...current, status: "blocked" }));
			return;
		}
		// Manual retry or real expiry starts a fresh retry budget.
		mintRetryCountRef.current = 0;
		notRunningCountRef.current = 0;
		mint();
	}, [mint]);

	const retry = useCallback(() => {
		// Explicit retry clears both the retry cap and any previous blocked-frame flag.
		isFrameBlockedRef.current = false;
		mintRetryCountRef.current = 0;
		notRunningCountRef.current = 0;
		lastMintAtMsRef.current = null;
		mint();
	}, [mint]);

	return { ...state, refresh, retry, markNotRunning };
}
