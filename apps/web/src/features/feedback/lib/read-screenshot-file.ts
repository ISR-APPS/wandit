/**
 * Reads user-supplied screenshot files and formats AI reply timestamps for reports.
 * `ReplyReportDialog` calls `readScreenshotFile` on drop, paste, or file pick.
 * Uses FileReader and an offscreen canvas to keep data URLs inside the server cap.
 */
import type { FeedbackScreenshot } from "./capture-screenshot";

// Keep raw uploads bounded before reading them into browser memory.
export const MAX_SCREENSHOT_FILE_BYTES = 10 * 1024 * 1024;

// Same cap as capture-screenshot.ts: leaves room inside the 4 MiB route body limit.
const MAX_DATA_URL_LENGTH = 2_500_000;

// Cap resized screenshots at Full HD width/height so Retina captures stay crisp yet small.
const MAX_CANVAS_EDGE_PX = 1_920;

const ACCEPTED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** True when a dropped, pasted, or picked file passes MIME and size checks. */
export function isValidScreenshotFile(file: File): boolean {
	return (
		ACCEPTED_MIME_TYPES.has(file.type) &&
		file.size > 0 &&
		file.size <= MAX_SCREENSHOT_FILE_BYTES
	);
}

/**
 * Converts a user-supplied PNG, JPEG, or WebP file into a contract-safe data URL.
 * Returns null when the file is invalid, fails to decode, or exceeds the size cap.
 */
export async function readScreenshotFile(
	file: File,
): Promise<FeedbackScreenshot | null> {
	if (!isValidScreenshotFile(file)) {
		return null;
	}

	const rawDataUrl = await readAsDataUrl(file);
	if (rawDataUrl === null) {
		return null;
	}

	const image = await loadImage(rawDataUrl);
	if (image === null || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
		return null;
	}

	// Keep lossless PNG or original JPEG directly when it already fits the API cap.
	if (
		(file.type === "image/png" || file.type === "image/jpeg") &&
		rawDataUrl.length <= MAX_DATA_URL_LENGTH
	) {
		return {
			dataUrl: rawDataUrl,
			width: image.naturalWidth,
			height: image.naturalHeight,
		};
	}

	// Convert WebP or oversized PNG/JPEG through canvas into a bounded JPEG.
	return compressImageToJpeg(image);
}

function readAsDataUrl(file: File): Promise<string | null> {
	return new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () => {
			resolve(typeof reader.result === "string" ? reader.result : null);
		};
		reader.onerror = () => resolve(null);
		reader.readAsDataURL(file);
	});
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
	return new Promise((resolve) => {
		const image = new Image();
		image.onload = () => resolve(image);
		image.onerror = () => resolve(null);
		image.src = src;
	});
}

function compressImageToJpeg(
	image: HTMLImageElement,
): FeedbackScreenshot | null {
	const longestEdge = Math.max(image.naturalWidth, image.naturalHeight);
	const scale =
		longestEdge > MAX_CANVAS_EDGE_PX ? MAX_CANVAS_EDGE_PX / longestEdge : 1;
	const width = Math.max(1, Math.round(image.naturalWidth * scale));
	const height = Math.max(1, Math.round(image.naturalHeight * scale));

	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d");
	if (!context) {
		return null;
	}

	context.drawImage(image, 0, 0, width, height);

	for (const quality of [0.82, 0.62, 0.45]) {
		const dataUrl = canvas.toDataURL("image/jpeg", quality);
		if (dataUrl.length <= MAX_DATA_URL_LENGTH) {
			return { dataUrl, width, height };
		}
	}

	return null;
}

/**
 * Formats an AI reply ISO timestamp for the report banner: "Today 2:15 PM",
 * "Yesterday 11:58 AM", or a short localized date and time. Returns null on invalid input.
 */
export function formatReplyTimestamp(
	iso: string | undefined,
	locale: string,
	labels: {
		/** Formats a time string for a reply sent today, for example `Today 2:15 PM`. */
		todayAt: (time: string) => string;
		/** Formats a time string for a reply sent yesterday, for example `Yesterday 11:58 AM`. */
		yesterdayAt: (time: string) => string;
	},
	now: Date = new Date(),
): string | null {
	if (!iso) {
		return null;
	}
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) {
		return null;
	}

	const time = new Intl.DateTimeFormat(locale, {
		hour: "numeric",
		minute: "2-digit",
	}).format(date);

	if (isSameCalendarDay(date, now)) {
		return labels.todayAt(time);
	}

	const yesterday = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate() - 1,
	);
	if (isSameCalendarDay(date, yesterday)) {
		return labels.yesterdayAt(time);
	}

	return new Intl.DateTimeFormat(locale, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	}).format(date);
}

function isSameCalendarDay(left: Date, right: Date): boolean {
	return (
		left.getFullYear() === right.getFullYear() &&
		left.getMonth() === right.getMonth() &&
		left.getDate() === right.getDate()
	);
}
