import { describe, expect, it } from "vitest";

import { langfuseTraceIdFromTurnId, langfuseTraceUrl } from "./external-links";

const TURN_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("langfuseTraceUrl", () => {
	it("builds an https trace link with a dashless turn id", () => {
		expect(
			langfuseTraceUrl(TURN_ID, "https://cloud.langfuse.com/project/proj-1/"),
		).toBe(
			`https://cloud.langfuse.com/project/proj-1/traces/${langfuseTraceIdFromTurnId(TURN_ID)}`,
		);
	});

	it.each([
		["http://cloud.langfuse.com/project/proj-1"],
		["javascript:alert(1)"],
		["not a url"],
		[""],
	])("rejects unsafe or invalid project URL %s", (projectUrl) => {
		expect(langfuseTraceUrl(TURN_ID, projectUrl)).toBeNull();
	});

	it("returns null when turnId is null", () => {
		expect(
			langfuseTraceUrl(null, "https://cloud.langfuse.com/project/proj-1"),
		).toBeNull();
	});
});
