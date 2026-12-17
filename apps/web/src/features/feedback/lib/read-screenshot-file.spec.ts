// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import {
	formatReplyTimestamp,
	isValidScreenshotFile,
	MAX_SCREENSHOT_FILE_BYTES,
} from "./read-screenshot-file";

function makeFile(name: string, type: string, size: number): File {
	const file = new File(["x"], name, { type });
	Object.defineProperty(file, "size", { value: size });
	return file;
}

describe("isValidScreenshotFile", () => {
	it.each([
		["shot.png", "image/png", 1024, true],
		["shot.jpg", "image/jpeg", 2048, true],
		["shot.webp", "image/webp", 4096, true],
		["vector.svg", "image/svg+xml", 512, false],
		["notes.txt", "text/plain", 512, false],
		["empty.png", "image/png", 0, false],
		["huge.png", "image/png", MAX_SCREENSHOT_FILE_BYTES + 1, false],
	])("validates %s (%s, %d bytes) as %s", (name, type, size, expected) => {
		expect(isValidScreenshotFile(makeFile(name, type, size))).toBe(expected);
	});
});

describe("formatReplyTimestamp", () => {
	const labels = {
		todayAt: (time: string) => `Today ${time}`,
		yesterdayAt: (time: string) => `Yesterday ${time}`,
	};

	it("labels replies from today, yesterday across month boundaries, and older dates", () => {
		const now = new Date(2026, 2, 1, 14, 30, 0);
		const sameDay = new Date(2026, 2, 1, 9, 5, 0).toISOString();
		const previousMonthDay = new Date(2026, 1, 28, 11, 58, 0).toISOString();
		const older = new Date(2026, 1, 20, 8, 15, 0).toISOString();

		expect(formatReplyTimestamp(sameDay, "en", labels, now)).toMatch(/^Today /);
		expect(formatReplyTimestamp(previousMonthDay, "en", labels, now)).toMatch(
			/^Yesterday /,
		);
		expect(formatReplyTimestamp(older, "en", labels, now)).toMatch(/Feb 20/);
	});

	it("returns null when the timestamp is missing or invalid", () => {
		expect(formatReplyTimestamp(undefined, "en", labels)).toBeNull();
		expect(formatReplyTimestamp("not-a-date", "en", labels)).toBeNull();
	});
});
