/**
 * The data and file-export API of the app (docs/v2/desktop-apps.md, sections 4 and 13).
 * The api/ files of the features call select, execute, and batch for SQLite, and saveFile
 * to export CSV, JSON, TXT, PDF, XLSX, or images through the native OS Save dialog.
 * In the installed app it calls the shell bridge (Electron `window.wanditDesktop` or Tauri `invoke`).
 * In the browser preview (`vite dev`) it loads preview-db.ts and triggers a browser download.
 */
import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";

/** File extensions that saveFile allows. Matches ALLOWED_FILE_TYPES in the Electron shell. */
export const SAVE_FILE_EXTENSIONS = [
	"csv",
	"json",
	"txt",
	"pdf",
	"xlsx",
	"png",
	"jpg",
	"jpeg",
	"webp",
] as const;

/** One allowed extension for saveFile. */
export type SaveFileExtension = (typeof SAVE_FILE_EXTENSIONS)[number];

/** Input of saveFile. Pass UTF-8 text (default), raw bytes, or base64 / a data URL with encoding "base64". */
export type SaveFileInput = {
	/** Default name shown in the Save dialog, with or without the extension. */
	suggestedName: string;
	/** File type from SAVE_FILE_EXTENSIONS. */
	extension: SaveFileExtension;
	/** File bytes or text content. */
	content: string | Uint8Array;
	/** How to decode string content: "utf8" (default) or "base64" (also accepts a data URL). */
	encoding?: "utf8" | "base64";
};

/** Answer of saveFile. `saved` is false when the user cancels the Save dialog. */
export type SaveFileResult = { saved: boolean; fileName: string | null };

const FILE_SAVE_ERROR_CODES = [
	"invalid_input",
	"unsupported_type",
	"too_large",
	"save_failed",
	"unsupported_shell",
] as const;

/** Why a saveFile call failed. */
export type FileSaveErrorCode = (typeof FILE_SAVE_ERROR_CODES)[number];

/** A failed file export. Read `code` to pick the user message; `message` is for logs. */
export class FileSaveError extends Error {
	readonly code: FileSaveErrorCode;

	constructor(code: FileSaveErrorCode, message: string) {
		super(message);
		this.name = "FileSaveError";
		this.code = code;
	}
}

/** Maximum exported file size (25 MiB). Matches MAX_SAVE_FILE_BYTES in the Electron shell. */
const MAX_SAVE_FILE_BYTES = 25 * 1024 * 1024;
/** Base64 length cap before decode so an oversized string fails before allocating bytes. */
const MAX_SAVE_BASE64_CHARS = Math.ceil(MAX_SAVE_FILE_BYTES / 3) * 4;
/** Chunk size for String.fromCharCode so large Uint8Arrays never overflow the call stack. */
const BASE64_CHUNK_BYTES = 8_192;
const DATA_URL_BASE64_PREFIX = /^data:[^;]+;base64,/i;

const SAVE_FILE_MIME: Record<SaveFileExtension, string> = {
	csv: "text/csv;charset=utf-8",
	json: "application/json;charset=utf-8",
	txt: "text/plain;charset=utf-8",
	pdf: "application/pdf",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
};

const saveFileResultSchema = z.object({
	saved: z.boolean(),
	fileName: z.string().nullable(),
}) satisfies z.ZodType<SaveFileResult>;

const fileSaveFailureSchema = z.object({
	code: z.enum(FILE_SAVE_ERROR_CODES),
	message: z.string(),
});

/** One column value. Store small files as base64 text; the database has no BLOB support. */
export type SqlValue = string | number | null;

/** One `?` parameter. The database stores true as 1 and false as 0. */
export type SqlParam = SqlValue | boolean;

/** One statement of a batch. `params` fill the `?` marks in order. */
export type DbStatement = { sql: string; params?: SqlParam[] };

/** The answer of db_select: the column names, then one value array per row, in the column order. */
export type SelectAnswer = { columns: string[]; rows: SqlValue[][] };

/** The answer of one write. `lastInsertRowId` is the rowid of the last INSERT on the connection. */
export type WriteResult = { changes: number; lastInsertRowId: number };

const DB_ERROR_CODES = [
	// The database did not open or migrate at start. The app shows its error screen.
	"migration_failed",
	// The statement kind is not allowed for this call, for example CREATE or PRAGMA.
	"statement_refused",
	// SQLite refused the statement. The message is the SQLite text.
	"sql_error",
	// A select answered more than 10,000 rows.
	"too_many_rows",
	// A BLOB column, or a number that is not finite.
	"unsupported_value",
	// A limit is broken: the SQL size, the parameter count, one statement per call, or the batch size.
	"invalid_input",
] as const;

/** Why a database call failed. The desktop shell and the preview answer the same codes. */
export type DbErrorCode = (typeof DB_ERROR_CODES)[number];

/** A failed database call. Read `code` to choose the error state; `message` is for logs. */
export class DbError extends Error {
	readonly code: DbErrorCode;

	constructor(code: DbErrorCode, message: string) {
		super(message);
		this.name = "DbError";
		this.code = code;
	}
}

const sqlValueSchema = z.union([z.string(), z.number(), z.null()]);

const selectAnswerSchema = z.object({
	columns: z.array(z.string()),
	rows: z.array(z.array(sqlValueSchema)),
}) satisfies z.ZodType<SelectAnswer>;

const writeResultSchema = z.object({
	changes: z.number(),
	lastInsertRowId: z.number(),
}) satisfies z.ZodType<WriteResult>;

const batchAnswerSchema = z.object({ results: z.array(writeResultSchema) });

/** The rejection of a shell command. */
const dbFailureSchema = z.object({
	code: z.enum(DB_ERROR_CODES),
	message: z.string(),
});

/** The arguments of db_select and db_execute. `params` fill the `?` marks in order. */
type StatementArgs = { sql: string; params: SqlParam[] };

/** One call of a data command of the shell. The shell grants these three and app_info, nothing else. */
type DbRequest =
	| { command: "db_select" | "db_execute"; args: StatementArgs }
	| { command: "db_batch"; args: { statements: StatementArgs[] } };

/**
 * The bridge of the Electron shell. Its preload script sets it with contextBridge.
 * Each answer is the raw value before the zod parse, with the shape of the same Tauri command.
 * A failed call rejects with an Error. Its message is the JSON text of { code, message }.
 * The bridge also has appInfo. This file does not call it.
 */
type FileSaveArgs = {
	suggestedName: string;
	extension: SaveFileExtension;
	dataBase64: string;
};

type WanditDesktopBridge = {
	dbSelect(args: StatementArgs): Promise<unknown>;
	dbExecute(args: StatementArgs): Promise<unknown>;
	dbBatch(args: { statements: StatementArgs[] }): Promise<unknown>;
	fileSave?(args: FileSaveArgs): Promise<unknown>;
};

declare global {
	interface Window {
		/** Present only in the Electron shell. */
		wanditDesktop?: WanditDesktopBridge;
	}
}

// Each shell injects its own global into the page. The browser preview has none.
const isTauriShell = "__TAURI_INTERNALS__" in window;
const isElectronShell = "wanditDesktop" in window;

/**
 * True in the installed app, in the Tauri shell or the Electron shell. False in the browser preview.
 * root-layout.tsx reads it to load the local font stylesheet of the installer.
 */
export const isDesktopShell = isTauriShell || isElectronShell;

let previewDb: Promise<typeof import("./preview-db")> | undefined;

/** The preview driver, loaded on the first call. A failed load is not kept, so the next call tries again. */
function loadPreviewDb(): Promise<typeof import("./preview-db")> {
	// `vite build` sets DEV to false and drops this import, so sql.js and its wasm file
	// never enter the desktop installer.
	previewDb ??= import.meta.env.DEV
		? import("./preview-db").catch((error: unknown) => {
				previewDb = undefined;
				throw new DbError(
					"migration_failed",
					`The preview database did not load: ${String(error)}`,
				);
			})
		: Promise.reject(
				new DbError(
					"migration_failed",
					"This build has a database only inside the desktop app.",
				),
			);
	return previewDb;
}

/**
 * Runs one SELECT and answers one object per row, keyed by column name.
 * Give each column its own name with AS: two columns with one name keep the last value.
 */
export async function select<Row extends Record<string, SqlValue>>(
	sql: string,
	params: SqlParam[] = [],
): Promise<Row[]> {
	checkParams(params, "The statement");
	const { columns, rows } = isDesktopShell
		? await invokeCommand(
				{ command: "db_select", args: { sql, params } },
				selectAnswerSchema,
			)
		: await (await loadPreviewDb()).dbSelect({ sql, params });
	return rows.map((values) => {
		// fromEntries defines own keys, so a column named __proto__ cannot change the prototype.
		const row = Object.fromEntries(
			columns.map((column, index) => [column, values[index] ?? null]),
		);
		// SAFETY: the caller names the columns of its own SQL in Row. No runtime check can see that type.
		return row as Row;
	});
}

/** Runs one INSERT, UPDATE, or DELETE (a SELECT also runs). Answers the changed row count. */
export async function execute(
	sql: string,
	params: SqlParam[] = [],
): Promise<WriteResult> {
	checkParams(params, "The statement");
	if (isDesktopShell) {
		return invokeCommand(
			{ command: "db_execute", args: { sql, params } },
			writeResultSchema,
		);
	}
	return (await loadPreviewDb()).dbExecute({ sql, params });
}

/**
 * Runs up to 500 write statements in one transaction: all of them, or none.
 * Answers one result per statement, in order.
 */
export async function batch(statements: DbStatement[]): Promise<WriteResult[]> {
	const filled = statements.map(({ sql, params = [] }, index) => {
		checkParams(params, `Statement ${index + 1}`);
		return { sql, params };
	});
	if (isDesktopShell) {
		const answer = await invokeCommand(
			{ command: "db_batch", args: { statements: filled } },
			batchAnswerSchema,
		);
		return answer.results;
	}
	return (await loadPreviewDb()).dbBatch(filled);
}

// The Tauri invoke sends JSON, and JSON writes NaN and Infinity as null. So the check runs here, before the call.
function checkParams(params: SqlParam[], owner: string) {
	params.forEach((param, index) => {
		if (typeof param === "number" && !Number.isFinite(param)) {
			throw new DbError(
				"unsupported_value",
				`${owner}: parameter ${index + 1} is ${param}. A number must be finite.`,
			);
		}
	});
}

/** Calls one shell command and checks the shape of its answer. */
async function invokeCommand<Schema extends z.ZodType>(
	request: DbRequest,
	answerSchema: Schema,
): Promise<z.output<Schema>> {
	const { command } = request;
	let answer: unknown;
	try {
		answer = await sendToShell(request);
	} catch (error: unknown) {
		throw toCommandError(command, error);
	}
	const parsed = answerSchema.safeParse(answer);
	if (!parsed.success) {
		throw new Error(
			`The desktop shell answered ${command} with a wrong shape: ${z.prettifyError(parsed.error)}`,
		);
	}
	return parsed.data;
}

/** Sends one command to the shell of this app: the Electron bridge when it is present, else the Tauri invoke. */
function sendToShell(request: DbRequest): Promise<unknown> {
	const bridge = window.wanditDesktop;
	if (!bridge) {
		return invoke(request.command, request.args);
	}
	switch (request.command) {
		case "db_select":
			return bridge.dbSelect(request.args);
		case "db_execute":
			return bridge.dbExecute(request.args);
		case "db_batch":
			return bridge.dbBatch(request.args);
	}
}

/**
 * The Rust commands reject with { code, message }, which becomes a DbError.
 * Tauri itself rejects with a text, for example when a capability refuses the command.
 * The Electron bridge rejects with an Error (toElectronError).
 * Every other rejection is a failure of the shell bridge, not of SQLite. It becomes a plain Error.
 */
function toCommandError(command: DbRequest["command"], error: unknown): Error {
	if (isElectronShell) {
		const electronFailure = toElectronError(error);
		if (electronFailure) {
			return electronFailure;
		}
	} else {
		const failure = dbFailureSchema.safeParse(error);
		if (failure.success) {
			return new DbError(failure.data.code, failure.data.message);
		}
	}
	return new Error(`The desktop command ${command} failed: ${String(error)}`, {
		cause: error,
	});
}

/**
 * Exports one file (CSV, JSON, TXT, PDF, XLSX, or an image) through the native OS Save dialog
 * in the Electron desktop app, or through a browser download in the preview.
 * Answers `{ saved: false, fileName: null }` when the user cancels the Save dialog.
 */
export async function saveFile(input: SaveFileInput): Promise<SaveFileResult> {
	if (!SAVE_FILE_EXTENSIONS.includes(input.extension)) {
		throw new FileSaveError(
			"unsupported_type",
			`Saving .${String(input.extension)} files is not allowed.`,
		);
	}
	const { bytes, dataBase64 } = encodeSaveContent(
		input.content,
		input.encoding,
	);
	if (isDesktopShell) {
		const fileSaveBridge = window.wanditDesktop?.fileSave;
		if (!fileSaveBridge) {
			throw new FileSaveError(
				"unsupported_shell",
				"File export needs an updated Electron desktop build.",
			);
		}
		let rawAnswer: unknown;
		try {
			rawAnswer = await fileSaveBridge({
				suggestedName: input.suggestedName,
				extension: input.extension,
				dataBase64,
			});
		} catch (error: unknown) {
			throw toFileSaveCommandError(error);
		}
		const parsed = saveFileResultSchema.safeParse(rawAnswer);
		if (!parsed.success) {
			throw new FileSaveError(
				"save_failed",
				`The desktop shell answered file_save with a wrong shape: ${z.prettifyError(parsed.error)}`,
			);
		}
		return parsed.data;
	}
	return downloadInPreview(input.suggestedName, input.extension, bytes);
}

/** Converts UTF-8 text, raw bytes, or base64 / data URL content into bytes and base64 within the 25 MiB cap. */
function encodeSaveContent(
	content: string | Uint8Array,
	encoding: "utf8" | "base64" = "utf8",
): { bytes: Uint8Array<ArrayBuffer>; dataBase64: string } {
	if (content instanceof Uint8Array) {
		assertByteSize(content.byteLength);
		const copy = new Uint8Array(content);
		return { bytes: copy, dataBase64: bytesToBase64(copy) };
	}
	if (encoding === "base64") {
		const cleaned = content
			.trim()
			.replace(DATA_URL_BASE64_PREFIX, "")
			.replace(/[\r\n\t ]+/g, "");
		if (cleaned.length > MAX_SAVE_BASE64_CHARS) {
			throw new FileSaveError(
				"too_large",
				`The file is larger than ${MAX_SAVE_FILE_BYTES} bytes.`,
			);
		}
		const bytes = base64ToBytes(cleaned);
		assertByteSize(bytes.byteLength);
		return { bytes, dataBase64: cleaned };
	}
	const bytes = new Uint8Array(new TextEncoder().encode(content));
	assertByteSize(bytes.byteLength);
	return { bytes, dataBase64: bytesToBase64(bytes) };
}

function assertByteSize(byteLength: number) {
	if (byteLength > MAX_SAVE_FILE_BYTES) {
		throw new FileSaveError(
			"too_large",
			`The file is larger than ${MAX_SAVE_FILE_BYTES} bytes.`,
		);
	}
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES),
		);
	}
	return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	let binary: string;
	try {
		binary = atob(base64);
	} catch {
		throw new FileSaveError(
			"invalid_input",
			"The file data is not valid base64.",
		);
	}
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

/** Browser preview fallback: triggers a download link with the sanitized file name. */
function downloadInPreview(
	suggestedName: string,
	extension: SaveFileExtension,
	bytes: Uint8Array<ArrayBuffer>,
): SaveFileResult {
	const cleanStem = suggestedName
		.replace(/[/\\:*?"<>|]+/g, "-")
		.replace(new RegExp(`\\.${extension}$`, "i"), "")
		.trim();
	const fileName = `${cleanStem || "export"}.${extension}`;
	const blob = new Blob([bytes], { type: SAVE_FILE_MIME[extension] });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	link.rel = "noopener";
	document.body.appendChild(link);
	link.click();
	link.remove();
	// 1 s delay keeps the blob alive until the browser finishes starting the download.
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	return { saved: true, fileName };
}

/** Parses the JSON error payload that Electron IPC puts inside Error.message against `schema`. */
function parseElectronErrorPayload<Schema extends z.ZodType>(
	error: unknown,
	schema: Schema,
): z.output<Schema> | undefined {
	const text = error instanceof Error ? error.message : String(error);
	// Electron can put "Error invoking remote method ..." before the message. The JSON starts at the first "{".
	const jsonStart = text.indexOf("{");
	let raw: unknown;
	try {
		raw = JSON.parse(jsonStart < 0 ? text : text.slice(jsonStart));
	} catch {
		// The text is not JSON, so it is not a structured shell failure.
		return undefined;
	}
	const parsed = schema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

/** Maps an Electron file_save rejection into a FileSaveError. */
function toFileSaveCommandError(error: unknown): FileSaveError {
	if (error instanceof FileSaveError) {
		return error;
	}
	const failure = parseElectronErrorPayload(error, fileSaveFailureSchema);
	if (failure) {
		return new FileSaveError(failure.code, failure.message);
	}
	return new FileSaveError(
		"save_failed",
		`The desktop command file_save failed: ${String(error)}`,
	);
}

/**
 * Electron IPC keeps only the message of a thrown error. So the shell writes { code, message } as JSON
 * into the message. The answer is undefined when the message holds no such JSON.
 */
function toElectronError(error: unknown): DbError | undefined {
	const failure = parseElectronErrorPayload(error, dbFailureSchema);
	return failure ? new DbError(failure.code, failure.message) : undefined;
}
