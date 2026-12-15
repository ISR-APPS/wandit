const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
	MAX_SAVE_FILE_BYTES,
	parseFileSaveInput,
	sanitizeFileName,
	saveFile,
} = require("../src/files.js");

const VALID_SAMPLES = {
	csv: Buffer.from("id,total\n1,2500\n", "utf8"),
	json: Buffer.from('{"ok":true}', "utf8"),
	txt: Buffer.from("Bonjour café\n", "utf8"),
	pdf: Buffer.from("%PDF-1.4\n%%EOF\n", "ascii"),
	xlsx: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
	png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
	jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
	jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
	webp: Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1"),
};

test("file_save accepts every allowed type with valid content", () => {
	for (const [extension, bytes] of Object.entries(VALID_SAMPLES)) {
		const parsed = parseFileSaveInput({
			suggestedName: `report.${extension}`,
			extension,
			dataBase64: bytes.toString("base64"),
		});
		assert.equal(parsed.extension, extension);
		assert.equal(parsed.fileName, `report.${extension}`);
		assert.deepEqual(parsed.bytes, bytes);
	}
});

test("file_save refuses dangerous and unknown extensions", () => {
	const refused = [
		"exe",
		"msi",
		"bat",
		"cmd",
		"ps1",
		"sh",
		"command",
		"dmg",
		"app",
		"js",
		"html",
		"svg",
		"xlsm",
		"zip",
		"",
		"../csv",
	];
	for (const extension of refused) {
		assert.throws(
			() =>
				parseFileSaveInput({
					suggestedName: "payload",
					extension,
					dataBase64: Buffer.from("hello").toString("base64"),
				}),
			{ code: "unsupported_type" },
			extension,
		);
	}
});

test("file_save checks magic bytes for binary types and UTF-8 for text types", () => {
	for (const extension of ["pdf", "xlsx", "png", "jpg", "jpeg", "webp"]) {
		assert.throws(
			() =>
				parseFileSaveInput({
					suggestedName: "fake",
					extension,
					dataBase64: Buffer.from("not-the-right-header").toString("base64"),
				}),
			{ code: "invalid_input" },
			extension,
		);
	}
	// Invalid UTF-8 bytes in a CSV export must be refused.
	assert.throws(
		() =>
			parseFileSaveInput({
				suggestedName: "bad",
				extension: "csv",
				dataBase64: Buffer.from([0xff, 0xfe, 0x80]).toString("base64"),
			}),
		{ code: "invalid_input" },
	);
	// NUL byte in a text export must be refused.
	assert.throws(
		() =>
			parseFileSaveInput({
				suggestedName: "nul",
				extension: "txt",
				dataBase64: Buffer.from("abc\0def").toString("base64"),
			}),
		{ code: "invalid_input" },
	);
	// Malformed base64 must be refused.
	assert.throws(
		() =>
			parseFileSaveInput({
				suggestedName: "bad64",
				extension: "txt",
				dataBase64: "not*valid!base64",
			}),
		{ code: "invalid_input" },
	);
});

test("file_save refuses payloads above the 25 MiB limit", () => {
	const tooBig = "A".repeat(Math.ceil((MAX_SAVE_FILE_BYTES + 3) / 3) * 4);
	assert.throws(
		() =>
			parseFileSaveInput({
				suggestedName: "huge",
				extension: "txt",
				dataBase64: tooBig,
			}),
		{ code: "too_large" },
	);
});

test("file_save sanitizes suggested names against traversal and Windows device names", () => {
	assert.equal(
		sanitizeFileName("../../Windows/evil.exe", "csv"),
		"Windows-evil.exe.csv",
	);
	assert.equal(sanitizeFileName("CON", "csv"), "export.csv");
	assert.equal(sanitizeFileName("nul.txt", "txt"), "export.txt");
	assert.equal(sanitizeFileName("COM1", "pdf"), "export.pdf");
	assert.equal(sanitizeFileName("...", "json"), "export.json");
	assert.equal(sanitizeFileName("Ventes 2026.CSV", "csv"), "Ventes 2026.csv");
	const longStem = sanitizeFileName("a".repeat(200), "txt");
	assert.equal(longStem.length, 84);
	assert.ok(longStem.endsWith(".txt"));
});

test("saveFile writes bytes only after dialog confirmation and returns only the base name", async () => {
	const written = [];
	const canceled = await saveFile(
		{
			suggestedName: "ventes",
			extension: "csv",
			dataBase64: VALID_SAMPLES.csv.toString("base64"),
		},
		{
			showSaveDialog: async () => ({ canceled: true }),
			writeFile: async (filePath, bytes) => {
				written.push({ filePath, bytes });
			},
		},
	);
	assert.deepEqual(canceled, { saved: false, fileName: null });
	assert.equal(written.length, 0);

	const saved = await saveFile(
		{
			suggestedName: "ventes",
			extension: "csv",
			dataBase64: VALID_SAMPLES.csv.toString("base64"),
		},
		{
			showSaveDialog: async (options) => {
				assert.equal(options.defaultPath, "ventes.csv");
				assert.deepEqual(options.filters, [
					{ name: "CSV", extensions: ["csv"] },
				]);
				return { canceled: false, filePath: "/Users/alice/Desktop/ventes.csv" };
			},
			writeFile: async (filePath, bytes) => {
				written.push({ filePath, bytes });
			},
		},
	);
	// Must never leak `/Users/alice/Desktop` back to the page.
	assert.deepEqual(saved, { saved: true, fileName: "ventes.csv" });
	assert.equal(written.length, 1);
	assert.equal(written[0].filePath, "/Users/alice/Desktop/ventes.csv");
	assert.deepEqual(written[0].bytes, VALID_SAMPLES.csv);

	await assert.rejects(
		() =>
			saveFile(
				{
					suggestedName: "ventes",
					extension: "csv",
					dataBase64: VALID_SAMPLES.csv.toString("base64"),
				},
				{
					showSaveDialog: async () => ({
						canceled: false,
						filePath: "/readonly/ventes.csv",
					}),
					writeFile: async () => {
						throw new Error("EACCES");
					},
				},
			),
		{ code: "save_failed" },
	);
});
