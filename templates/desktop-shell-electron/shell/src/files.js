/**
 * Checks and writes one exported file through a native OS Save dialog
 * (docs/v2/desktop-apps.md, section 13). commands.js calls `saveFile` for the
 * `wandit:file-save` command. It never lets the page pick a filesystem path,
 * enforces a strict file-type allow list, checks magic bytes, and returns only the
 * saved base name.
 */

const path = require("node:path");

/** Largest file that `file_save` writes, in decoded bytes (25 MiB). */
const MAX_SAVE_FILE_BYTES = 25 * 1024 * 1024;
/** Base64 length ceiling before decode, so a huge string stops before allocation. */
const MAX_BASE64_CHARS = Math.ceil(MAX_SAVE_FILE_BYTES / 3) * 4;
/** Longest sanitized stem, in Unicode code points, so Windows path limits stay safe. */
const MAX_FILE_STEM_CHARS = 80;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const WINDOWS_RESERVED_STEM = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// Path separators and Windows-forbidden filename characters.
const UNSAFE_NAME_CHARS = /[/\\:*?"<>|]+/g;

// Replaces ASCII control bytes (0x00-0x1F and 0x7F) with "-" so the regex stays free of control chars.
function replaceControlChars(text) {
	let output = "";
	for (const char of text) {
		const code = char.charCodeAt(0);
		output += code < 0x20 || code === 0x7f ? "-" : char;
	}
	return output;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function hasPrefix(bytes, prefix) {
	if (bytes.length < prefix.length) {
		return false;
	}
	for (let index = 0; index < prefix.length; index += 1) {
		if (bytes[index] !== prefix[index]) {
			return false;
		}
	}
	return true;
}

/**
 * Extensions that `file_save` allows. Never add an executable, script, archive, or HTML type:
 * the page is untrusted code, and a saved file stays on the user's machine.
 */
const ALLOWED_FILE_TYPES = new Map([
	["csv", { filterName: "CSV", kind: "text" }],
	["json", { filterName: "JSON", kind: "text" }],
	["txt", { filterName: "Text", kind: "text" }],
	[
		"pdf",
		{
			filterName: "PDF",
			kind: "binary",
			matchesMagic: (bytes) => hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]),
		},
	],
	[
		"xlsx",
		{
			filterName: "Excel workbook",
			kind: "binary",
			matchesMagic: (bytes) => hasPrefix(bytes, [0x50, 0x4b, 0x03, 0x04]),
		},
	],
	[
		"png",
		{
			filterName: "PNG image",
			kind: "binary",
			matchesMagic: (bytes) =>
				hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		},
	],
	[
		"jpg",
		{
			filterName: "JPEG image",
			kind: "binary",
			matchesMagic: (bytes) => hasPrefix(bytes, [0xff, 0xd8, 0xff]),
		},
	],
	[
		"jpeg",
		{
			filterName: "JPEG image",
			kind: "binary",
			matchesMagic: (bytes) => hasPrefix(bytes, [0xff, 0xd8, 0xff]),
		},
	],
	[
		"webp",
		{
			filterName: "WebP image",
			kind: "binary",
			matchesMagic: (bytes) =>
				bytes.length >= 12 &&
				hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) &&
				bytes[8] === 0x57 &&
				bytes[9] === 0x45 &&
				bytes[10] === 0x42 &&
				bytes[11] === 0x50,
		},
	],
]);

/** A rejected or failed `file_save` call. `src/lib/db.ts` reads `code` and `message`. */
class FileSaveError extends Error {
	/**
	 * @param {"invalid_input" | "unsupported_type" | "too_large" | "save_failed"} code
	 * @param {string} message Plain reason for logs and error states.
	 */
	constructor(code, message) {
		super(message);
		this.name = "FileSaveError";
		this.code = code;
	}
}

/**
 * Turns any caught error into a FileSaveError so the IPC handler always answers one shape.
 * @param {unknown} error
 * @returns {FileSaveError}
 */
function toFileSaveError(error) {
	if (error instanceof FileSaveError) {
		return error;
	}
	const message = error instanceof Error ? error.message : String(error);
	return new FileSaveError("save_failed", message);
}

/**
 * Decodes strict standard base64 into a Buffer, refusing oversized or malformed text.
 * @param {string} text Raw base64 text from the page.
 * @returns {Buffer}
 */
function decodeBase64Strict(text) {
	// Strip ASCII whitespace before checking length and alphabet.
	const compact = text.replace(/[\r\n\t ]+/g, "");
	if (compact.length > MAX_BASE64_CHARS) {
		throw new FileSaveError(
			"too_large",
			`The file is larger than ${MAX_SAVE_FILE_BYTES} bytes.`,
		);
	}
	if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
		throw new FileSaveError(
			"invalid_input",
			"The file data is not valid base64.",
		);
	}
	const bytes = Buffer.from(compact, "base64");
	if (bytes.length > MAX_SAVE_FILE_BYTES) {
		throw new FileSaveError(
			"too_large",
			`The file is larger than ${MAX_SAVE_FILE_BYTES} bytes.`,
		);
	}
	return bytes;
}

/**
 * Builds a safe default file name for the Save dialog. Always ends with `.${extension}`.
 * @param {string} suggestedName Untrusted name hint from the page.
 * @param {string} extension Validated lowercase extension from ALLOWED_FILE_TYPES.
 * @returns {string}
 */
function sanitizeFileName(suggestedName, extension) {
	let stem = replaceControlChars(suggestedName)
		.replace(UNSAFE_NAME_CHARS, "-")
		.trim();
	const suffix = `.${extension}`;
	if (stem.toLowerCase().endsWith(suffix)) {
		stem = stem.slice(0, -suffix.length);
	}
	stem = stem
		.replace(/\s+/g, " ")
		.replace(/-{2,}/g, "-")
		.replace(/^[.\s-]+|[.\s-]+$/g, "");
	stem = Array.from(stem)
		.slice(0, MAX_FILE_STEM_CHARS)
		.join("")
		.replace(/[.\s-]+$/g, "");
	// Windows rejects device names (CON, NUL, COM1...) as file stems even with an extension.
	if (stem.length === 0 || WINDOWS_RESERVED_STEM.test(stem)) {
		stem = "export";
	}
	return `${stem}${suffix}`;
}

/**
 * Validates the raw IPC payload of `wandit:file-save` before opening any OS dialog.
 * @param {unknown} input Raw object from the page.
 * @returns {{ fileName: string, filterName: string, extension: string, bytes: Buffer }}
 */
function parseFileSaveInput(input) {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw new FileSaveError(
			"invalid_input",
			"The call needs an object with suggestedName, extension, and dataBase64.",
		);
	}
	const { suggestedName, extension, dataBase64 } = input;
	if (
		typeof suggestedName !== "string" ||
		typeof extension !== "string" ||
		typeof dataBase64 !== "string"
	) {
		throw new FileSaveError(
			"invalid_input",
			"`suggestedName`, `extension`, and `dataBase64` must be strings.",
		);
	}
	const normalizedExtension = extension.trim().toLowerCase().replace(/^\./, "");
	const rule = ALLOWED_FILE_TYPES.get(normalizedExtension);
	if (!rule) {
		throw new FileSaveError(
			"unsupported_type",
			`Saving .${normalizedExtension || "(empty)"} files is not allowed.`,
		);
	}
	const bytes = decodeBase64Strict(dataBase64);
	if (rule.kind === "text") {
		if (bytes.includes(0)) {
			throw new FileSaveError(
				"invalid_input",
				"A text export cannot contain NUL bytes.",
			);
		}
		try {
			utf8Decoder.decode(bytes);
		} catch {
			throw new FileSaveError(
				"invalid_input",
				"A text export must be valid UTF-8.",
			);
		}
	} else if (!rule.matchesMagic(bytes)) {
		throw new FileSaveError(
			"invalid_input",
			`The file bytes do not match a valid .${normalizedExtension} file.`,
		);
	}
	return {
		fileName: sanitizeFileName(suggestedName, normalizedExtension),
		filterName: rule.filterName,
		extension: normalizedExtension,
		bytes,
	};
}

/**
 * Validates the file, opens the native Save dialog, and writes the bytes to the chosen path.
 * Never returns the directory path to the page: only `{ saved, fileName }`.
 * @param {unknown} input Raw payload from `wandit:file-save`.
 * @param {object} deps Injected dialog and file writer so unit tests run without Electron.
 * @param {(options: { title: string, defaultPath: string, filters: { name: string, extensions: string[] }[] }) => Promise<{ canceled: boolean, filePath?: string }>} deps.showSaveDialog
 * @param {(filePath: string, bytes: Buffer) => Promise<void>} deps.writeFile
 * @returns {Promise<{ saved: boolean, fileName: string | null }>}
 */
async function saveFile(input, { showSaveDialog, writeFile }) {
	const parsed = parseFileSaveInput(input);
	const choice = await showSaveDialog({
		title: "Save file",
		defaultPath: parsed.fileName,
		filters: [{ name: parsed.filterName, extensions: [parsed.extension] }],
	});
	if (choice.canceled || !choice.filePath) {
		return { saved: false, fileName: null };
	}
	try {
		await writeFile(choice.filePath, parsed.bytes);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new FileSaveError(
			"save_failed",
			`The file could not be saved: ${message}`,
		);
	}
	// Security: return only the base name so the page never learns OS paths or usernames.
	return { saved: true, fileName: path.basename(choice.filePath) };
}

module.exports = {
	FileSaveError,
	MAX_SAVE_FILE_BYTES,
	parseFileSaveInput,
	sanitizeFileName,
	saveFile,
	toFileSaveError,
};
