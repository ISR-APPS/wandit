// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import type { PreviewTokenResponse } from "@wandit/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiClientError } from "@/lib/api-client";
import { type PreviewTokenDeps, usePreviewToken } from "./use-preview-token";

const PROJECT_ID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const NOW = "2026-01-01T12:00:00.000Z";

function tokenResponse(
	token: string,
	expiresAt = "2026-01-01T12:15:00.000Z",
): PreviewTokenResponse {
	return {
		token,
		previewUrl: `https://f-abcdefghijklmnopqrs27--p-${PROJECT_ID}.wanditpreview.app/?wt=${token}`,
		tabUrl: `https://r-abcdef123456--p-${PROJECT_ID}.wanditpreview.app/?wt=${token}`,
		expiresAt,
	};
}

function sandboxNotRunning() {
	return new ApiClientError({
		code: "SANDBOX_NOT_RUNNING",
		message: "No sandbox runs for this project.",
		path: `/api/v2/projects/${PROJECT_ID}/preview-token`,
		requestId: "req-1",
		statusCode: 409,
		timestamp: NOW,
	});
}

function rateLimited() {
	return new ApiClientError({
		code: "RATE_LIMITED",
		message: "Rate limit exceeded",
		path: `/api/v2/projects/${PROJECT_ID}/preview-token`,
		requestId: "req-2",
		statusCode: 429,
		timestamp: NOW,
	});
}

function serviceUnavailable() {
	return new ApiClientError({
		code: "SERVICE_UNAVAILABLE",
		message: "Preview sandbox unavailable",
		path: `/api/v2/projects/${PROJECT_ID}/preview-token`,
		requestId: "req-3",
		statusCode: 503,
		timestamp: NOW,
	});
}

// Lets the pending mint promise resolve inside act while the clock stays fake.
async function flushMints() {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0);
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("usePreviewToken", () => {
	it("mints a token on mount and shows the ready url", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValue(tokenResponse("t1"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		expect(result.current.status).toBe("loading");

		await flushMints();

		expect(getPreviewToken).toHaveBeenCalledTimes(1);
		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(tokenResponse("t1").previewUrl);
		expect(result.current.errorText).toBeNull();
	});

	it("shows waking on SANDBOX_NOT_RUNNING and polls every 3 s", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockRejectedValueOnce(sandboxNotRunning())
			.mockResolvedValueOnce(tokenResponse("t2"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();

		expect(result.current.status).toBe("waking");
		expect(result.current.previewUrl).toBeNull();
		expect(getPreviewToken).toHaveBeenCalledTimes(1);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);
	});

	it("keeps the waking screen on a 429 and polls again after 10 s", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockRejectedValueOnce(sandboxNotRunning())
			.mockRejectedValueOnce(rateLimited())
			.mockResolvedValueOnce(tokenResponse("t1"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);
		await flushMints();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.status).toBe("waking");

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(3);
		expect(result.current.status).toBe("ready");
	});

	it("keeps the frame while failed re-mints retry before expiresAt, then shows the error", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValueOnce(tokenResponse("t1"))
			.mockRejectedValue(new Error("Network Error"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);
		await flushMints();

		// The re-mint at 12:14 fails; t1 lives until 12:15.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(14 * 60_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(tokenResponse("t1").previewUrl);

		// Retries fail every 10 s. The retry at 12:15 finds t1 expired and stops.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(61_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(8);
		expect(result.current.status).toBe("error");
		expect(result.current.previewUrl).toBeNull();
	});

	it("re-mints one minute before expiresAt and swaps the url", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValueOnce(tokenResponse("t1", "2026-01-01T12:02:00.000Z"))
			.mockResolvedValueOnce(tokenResponse("t2"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();
		expect(result.current.previewUrl).toBe(tokenResponse("t1").previewUrl);

		// The token expires at 12:02; the re-mint fires at 12:01.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(61_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);
	});

	it("re-mints on the poll floor when expiresAt lands inside the lead", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValueOnce(tokenResponse("t1", "2026-01-01T12:00:30.000Z"))
			.mockResolvedValueOnce(tokenResponse("t2"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();
		expect(result.current.previewUrl).toBe(tokenResponse("t1").previewUrl);

		// expiresAt minus the 1 min lead is 30 s in the past, so the 3 s floor sets the delay.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);
	});

	it("mints a new token when reloadKey changes", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValueOnce(tokenResponse("t1"))
			.mockResolvedValueOnce(tokenResponse("t2"));
		const { result, rerender } = renderHook(
			({ reloadKey }) =>
				usePreviewToken(PROJECT_ID, reloadKey, { getPreviewToken }),
			{ initialProps: { reloadKey: 0 } },
		);

		await flushMints();
		expect(result.current.previewUrl).toBe(tokenResponse("t1").previewUrl);

		rerender({ reloadKey: 1 });
		await flushMints();

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);
	});

	it("enters the waking state from markNotRunning and polls until a mint succeeds", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValueOnce(tokenResponse("t1"))
			.mockResolvedValueOnce(tokenResponse("t2"));
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();
		expect(result.current.status).toBe("ready");

		act(() => result.current.markNotRunning());
		expect(result.current.status).toBe("waking");
		expect(result.current.previewUrl).toBeNull();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);
	});

	it("ignores the late answer of a mint a newer mint replaced", async () => {
		// Each mint call queues its resolver, so the spec answers them out of order.
		const resolvers: Array<(token: PreviewTokenResponse) => void> = [];
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockImplementation(
				() =>
					new Promise<PreviewTokenResponse>((resolve) => {
						resolvers.push(resolve);
					}),
			);
		const { result, rerender } = renderHook(
			({ reloadKey }) =>
				usePreviewToken(PROJECT_ID, reloadKey, { getPreviewToken }),
			{ initialProps: { reloadKey: 0 } },
		);

		// Mint 1 stays pending while the reload starts mint 2.
		rerender({ reloadKey: 1 });
		expect(resolvers).toHaveLength(2);

		await act(async () => {
			resolvers[1](tokenResponse("t2"));
		});
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);

		// The late mint-1 answer must not overwrite the newer token.
		await act(async () => {
			resolvers[0](tokenResponse("t1"));
		});
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);
	});

	it("keeps the blocked state and a fresh url across re-mints after a token-expired report on a fresh token, until a reload", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValueOnce(tokenResponse("t1"))
			.mockResolvedValueOnce(tokenResponse("t2", "2026-01-01T12:30:00.000Z"))
			.mockResolvedValueOnce(tokenResponse("t3", "2026-01-01T12:45:00.000Z"));
		const { result, rerender } = renderHook(
			({ reloadKey }) =>
				usePreviewToken(PROJECT_ID, reloadKey, { getPreviewToken }),
			{ initialProps: { reloadKey: 0 } },
		);

		await flushMints();
		expect(result.current.status).toBe("ready");

		// A report 1 s after the mint: the token still has 14 minutes left, so
		// the proxy report is the dropped-cookie case, not a real expiry.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_000);
		});
		act(() => result.current.refresh());

		expect(result.current.status).toBe("blocked");
		expect(result.current.previewUrl).toBe(tokenResponse("t1").previewUrl);
		expect(getPreviewToken).toHaveBeenCalledTimes(1);

		// The re-mint at 12:14 renews the new-tab URL but mounts no frame.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(14 * 60_000);
		});

		expect(getPreviewToken).toHaveBeenCalledTimes(2);
		expect(result.current.status).toBe("blocked");
		expect(result.current.previewUrl).toBe(tokenResponse("t2").previewUrl);

		rerender({ reloadKey: 1 });
		await flushMints();

		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(tokenResponse("t3").previewUrl);
	});

	it("stops the scheduled re-mint on unmount", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValue(tokenResponse("t1", "2026-01-01T12:02:00.000Z"));
		const { unmount } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();
		expect(getPreviewToken).toHaveBeenCalledTimes(1);

		unmount();

		// The re-mint was set for 12:01; past it, the fake must stay silent.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(120_000);
		});
		expect(getPreviewToken).toHaveBeenCalledTimes(1);
	});

	it.each([
		["503 Service Unavailable", serviceUnavailable],
		["SANDBOX_NOT_RUNNING", sandboxNotRunning],
	])("backs off exponentially and stops after 5 consecutive retries on %s, then resets on retry()", async (_, makeError) => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockRejectedValue(makeError());
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();
		expect(getPreviewToken).toHaveBeenCalledTimes(1);
		expect(result.current.status).toBe("waking");

		const expectedDelays = [2_000, 4_000, 8_000, 16_000, 30_000];
		for (const [index, delay] of expectedDelays.entries()) {
			// Nothing fires one millisecond before the scheduled backoff step.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(delay - 1);
			});
			expect(getPreviewToken).toHaveBeenCalledTimes(index + 1);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(getPreviewToken).toHaveBeenCalledTimes(index + 2);
		}

		// After the 5th retry (6th total attempt), polling stops in the error state.
		expect(result.current.status).toBe("error");
		expect(result.current.errorText).toBe(
			"Something went wrong. Please try again.",
		);

		// Long after the cap, no further mints run.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5 * 60_000);
		});
		expect(getPreviewToken).toHaveBeenCalledTimes(6);

		// Explicit retry() resets the budget and recovers once the sandbox answers.
		getPreviewToken.mockResolvedValueOnce(tokenResponse("t-recovered"));
		act(() => result.current.retry());
		await flushMints();

		expect(getPreviewToken).toHaveBeenCalledTimes(7);
		expect(result.current.status).toBe("ready");
		expect(result.current.previewUrl).toBe(
			tokenResponse("t-recovered").previewUrl,
		);
	});

	it("backs off and caps consecutive markNotRunning proxy 503 loops, resetting on reloadKey change", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockResolvedValue(tokenResponse("t1"));
		const { result, rerender } = renderHook(
			({ reloadKey }) =>
				usePreviewToken(PROJECT_ID, reloadKey, { getPreviewToken }),
			{ initialProps: { reloadKey: 0 } },
		);

		await flushMints();
		expect(getPreviewToken).toHaveBeenCalledTimes(1);

		const expectedDelays = [2_000, 4_000, 8_000, 16_000, 30_000];
		for (const [index, delay] of expectedDelays.entries()) {
			act(() => result.current.markNotRunning());
			expect(result.current.status).toBe("waking");

			await act(async () => {
				await vi.advanceTimersByTimeAsync(delay - 1);
			});
			expect(getPreviewToken).toHaveBeenCalledTimes(index + 1);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(getPreviewToken).toHaveBeenCalledTimes(index + 2);
			expect(result.current.status).toBe("ready");
		}

		// The 6th immediate not-running report exhausts the cap and stops polling.
		act(() => result.current.markNotRunning());
		expect(result.current.status).toBe("error");
		expect(result.current.previewUrl).toBeNull();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5 * 60_000);
		});
		expect(getPreviewToken).toHaveBeenCalledTimes(6);

		// A reloadKey bump (such as a new turn or manual reload) resets the cap.
		rerender({ reloadKey: 1 });
		await flushMints();
		expect(getPreviewToken).toHaveBeenCalledTimes(7);
		expect(result.current.status).toBe("ready");
	});

	it("caps consecutive 429 responses instead of retrying forever", async () => {
		const getPreviewToken = vi
			.fn<PreviewTokenDeps["getPreviewToken"]>()
			.mockRejectedValue(rateLimited());
		const { result } = renderHook(() =>
			usePreviewToken(PROJECT_ID, 0, { getPreviewToken }),
		);

		await flushMints();
		expect(getPreviewToken).toHaveBeenCalledTimes(1);

		// 10 s, 10 s, 10 s, 16 s, 30 s = 76 s total across 5 capped retries.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5 * 60_000);
		});
		expect(getPreviewToken).toHaveBeenCalledTimes(6);
		expect(result.current.status).toBe("error");
		expect(result.current.errorText).toBe(
			"Too many requests. Please wait a moment and try again.",
		);
	});
});
