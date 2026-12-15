import { describe, expect, it, vi } from "vitest";

import {
	FeedbackLangfuseClient,
	langfuseTraceIdFromTurnId,
} from "./feedback-langfuse.client";

const FEEDBACK_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("FeedbackLangfuseClient", () => {
	it("skips the HTTP request when Langfuse config is absent", async () => {
		const fetchSpy = vi.fn<typeof globalThis.fetch>();
		const client = new FeedbackLangfuseClient({
			fetchImpl: fetchSpy,
			readConfig: () => null,
			captureError: vi.fn(),
		});

		const recorded = await client.recordUserReport({
			feedbackId: FEEDBACK_ID,
			turnId: TURN_ID,
			message: "The contact form fails to submit.",
			category: "bug",
		});

		expect(recorded).toBe(false);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("posts an idempotent user_report score to the dashless turn trace id", async () => {
		const fetchSpy = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(new Response('{"id":"feedback-1"}', { status: 200 }));
		const client = new FeedbackLangfuseClient({
			fetchImpl: fetchSpy,
			readConfig: () => ({
				baseUrl: "https://langfuse.example.com/",
				publicKey: "pk-lf-test",
				secretKey: "sk-lf-secret",
			}),
			captureError: vi.fn(),
		});

		const recorded = await client.recordUserReport({
			feedbackId: FEEDBACK_ID,
			turnId: TURN_ID,
			message: "The contact form fails to submit.",
			category: "bug",
		});

		expect(recorded).toBe(true);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, init] = fetchSpy.mock.calls[0] ?? [];
		expect(url).toBe("https://langfuse.example.com/api/public/scores");
		expect(init?.method).toBe("POST");
		expect(init?.headers).toEqual({
			authorization: `Basic ${Buffer.from("pk-lf-test:sk-lf-secret", "utf8").toString("base64")}`,
			"content-type": "application/json",
		});
		expect(JSON.parse(String(init?.body))).toEqual({
			id: `feedback-${FEEDBACK_ID}`,
			traceId: langfuseTraceIdFromTurnId(TURN_ID),
			name: "user_report",
			value: 0,
			dataType: "NUMERIC",
			comment: "[bug] The contact form fails to submit.",
		});
	});

	it("reports errors and returns false when Langfuse rejects the score", async () => {
		const captureError = vi.fn();
		const fetchSpy = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(new Response("unauthorized", { status: 401 }));
		const client = new FeedbackLangfuseClient({
			fetchImpl: fetchSpy,
			readConfig: () => ({
				baseUrl: "https://cloud.langfuse.com",
				publicKey: "pk-lf-test",
				secretKey: "sk-lf-secret",
			}),
			captureError,
		});

		const recorded = await client.recordUserReport({
			feedbackId: FEEDBACK_ID,
			turnId: TURN_ID,
			message: "Broken button",
			category: null,
		});

		expect(recorded).toBe(false);
		expect(captureError).toHaveBeenCalledWith(expect.any(Error), {
			feedbackId: FEEDBACK_ID,
			turnId: TURN_ID,
		});
	});
});
