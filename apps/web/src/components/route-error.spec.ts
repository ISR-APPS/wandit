// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";

import { isChunkLoadError, reloadOnceForChunkError } from "./route-error";

describe("isChunkLoadError", () => {
	it.each<{ name: string; error: Error | string; expected: boolean }>([
		{
			name: "Vite/Chrome dynamic import error",
			error: new TypeError(
				"Failed to fetch dynamically imported module: https://app.wandit.dev/assets/index-abc.js",
			),
			expected: true,
		},
		{
			name: "Safari module script error",
			error: new TypeError("Importing a module script failed."),
			expected: true,
		},
		{
			name: "Firefox dynamic import error",
			error: new Error("error loading dynamically imported module"),
			expected: true,
		},
		{
			name: "bundler chunk load error",
			error: new Error("Loading chunk 42 failed."),
			expected: true,
		},
		{
			name: "ChunkLoadError by name",
			error: Object.assign(new Error("network"), { name: "ChunkLoadError" }),
			expected: true,
		},
		{
			name: "string chunk rejection",
			error: "Failed to fetch dynamically imported module",
			expected: true,
		},
		{
			name: "ordinary runtime error",
			error: new Error("Cannot read properties of undefined"),
			expected: false,
		},
	])("classifies $name as $expected", ({ error, expected }) => {
		expect(isChunkLoadError(error)).toBe(expected);
	});
});

describe("reloadOnceForChunkError", () => {
	function memoryStorage() {
		const values = new Map<string, string>();
		return {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => {
				values.set(key, value);
			},
		};
	}

	it("reloads once per pathname inside the TTL and prevents infinite reload loops", () => {
		const storage = memoryStorage();
		const reload = vi.fn();

		expect(
			reloadOnceForChunkError({
				pathname: "/projects/p1",
				storage,
				reload,
				now: 10_000,
			}),
		).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);

		// A repeat error 5 s later on the same pathname must not reload again.
		expect(
			reloadOnceForChunkError({
				pathname: "/projects/p1",
				storage,
				reload,
				now: 15_000,
			}),
		).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);

		// A different pathname gets its own one-shot reload.
		expect(
			reloadOnceForChunkError({
				pathname: "/settings",
				storage,
				reload,
				now: 15_000,
			}),
		).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);

		// After the 60 s TTL expires, a later deploy on the same pathname can reload once more.
		expect(
			reloadOnceForChunkError({
				pathname: "/projects/p1",
				storage,
				reload,
				now: 70_000,
			}),
		).toBe(true);
		expect(reload).toHaveBeenCalledTimes(3);
	});

	it("does not reload when sessionStorage throws", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const reload = vi.fn();
		try {
			const brokenStorage = {
				getItem: () => {
					throw new Error("blocked");
				},
				setItem: () => {
					throw new Error("blocked");
				},
			};
			expect(
				reloadOnceForChunkError({
					pathname: "/projects/p1",
					storage: brokenStorage,
					reload,
					now: 10_000,
				}),
			).toBe(false);
			expect(reload).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledOnce();
		} finally {
			warn.mockRestore();
		}
	});
});
