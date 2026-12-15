/**
 * Sends a Langfuse user-report score when a user reports a V2 AI reply.
 * `FeedbackService.create` calls `recordUserReport` after storing the row.
 * Posts JSON to `<LANGFUSE_BASE_URL>/api/public/scores`; no keys means a no-op.
 */
import { Injectable, Logger, Optional } from "@nestjs/common";
import type { FeedbackCategory } from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { Sentry } from "@wandit/observability/nestjs";

// The EU region of Langfuse Cloud, matching LangfuseExporter.
const LANGFUSE_EU_BASE_URL = "https://cloud.langfuse.com";

// Bound the wait so a slow Langfuse endpoint never stalls a feedback submit.
const SCORE_TIMEOUT_MS = 5_000;

// Langfuse score comments keep triage context without shipping huge blobs.
const MAX_COMMENT_CHARS = 2_000;

// Truncate error answers before logging so unexpected HTML pages stay short.
const MAX_ERROR_ANSWER_CHARS = 300;

/** Input for recording a user bug report as a negative Langfuse score. */
export type RecordUserReportInput = {
	/** Stored `feedback.id` UUID. Forms the idempotent Langfuse score id. */
	feedbackId: string;
	/** Verified `builder_turns.id` UUID. Its dashless form is the Langfuse trace id. */
	turnId: string;
	/** Report text the user typed in the feedback dialog. */
	message: string;
	/** Optional feedback category chosen by the user, or null when unset. */
	category: FeedbackCategory | null;
};

/** Runtime credentials for the Langfuse Scores API. Null disables score export. */
export type LangfuseScoreConfig = {
	/** Base host without trailing slash, for example `https://cloud.langfuse.com`. */
	baseUrl: string;
	/** Public project key (`pk-lf-...`). */
	publicKey: string;
	/** Secret project key (`sk-lf-...`). Never log this value. */
	secretKey: string;
};

/** Test seam dependencies for `FeedbackLangfuseClient`. Production uses the defaults. */
export type FeedbackLangfuseClientDeps = {
	/** HTTP client used for the score POST. Defaults to `globalThis.fetch`. */
	fetchImpl?: typeof globalThis.fetch;
	/** Reads Langfuse credentials. Defaults to `@wandit/env/server`. */
	readConfig?: () => LangfuseScoreConfig | null;
	/** Reports score export failures to error monitoring. Defaults to Sentry. */
	captureError?: (
		error: unknown,
		context: { feedbackId: string; turnId: string },
	) => void;
};

/** Converts a `builder_turns.id` UUID into the 32-char Langfuse OTLP trace id. */
export function langfuseTraceIdFromTurnId(turnId: string): string {
	return turnId.replaceAll("-", "");
}

function readLangfuseConfigFromEnv(): LangfuseScoreConfig | null {
	const publicKey = env.LANGFUSE_PUBLIC_KEY;
	const secretKey = env.LANGFUSE_SECRET_KEY;
	if (!publicKey || !secretKey) {
		return null;
	}
	return {
		baseUrl: (env.LANGFUSE_BASE_URL ?? LANGFUSE_EU_BASE_URL).replace(
			/\/+$/,
			"",
		),
		publicKey,
		secretKey,
	};
}

function captureLangfuseError(
	error: unknown,
	context: { feedbackId: string; turnId: string },
): void {
	Sentry.captureException(error, {
		tags: { feature: "feedback", integration: "langfuse" },
		extra: context,
	});
}

/**
 * Best-effort Langfuse Scores API client for per-reply feedback reports.
 * Returns false and logs one warning on failure; never throws to callers.
 */
@Injectable()
export class FeedbackLangfuseClient {
	private readonly logger = new Logger(FeedbackLangfuseClient.name);
	private readonly fetchImpl: typeof globalThis.fetch;
	private readonly readConfig: () => LangfuseScoreConfig | null;
	private readonly captureError: (
		error: unknown,
		context: { feedbackId: string; turnId: string },
	) => void;

	constructor(@Optional() deps?: FeedbackLangfuseClientDeps) {
		this.fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
		this.readConfig = deps?.readConfig ?? readLangfuseConfigFromEnv;
		this.captureError = deps?.captureError ?? captureLangfuseError;
	}

	/**
	 * Posts a numeric `user_report = 0` score linked to the turn's Langfuse trace.
	 * Returns true when accepted, false when Langfuse is unconfigured or fails.
	 */
	async recordUserReport(input: RecordUserReportInput): Promise<boolean> {
		const config = this.readConfig();
		if (config === null) {
			return false;
		}

		const baseUrl = config.baseUrl.replace(/\/+$/, "");
		const traceId = langfuseTraceIdFromTurnId(input.turnId);
		const authorization = `Basic ${Buffer.from(`${config.publicKey}:${config.secretKey}`, "utf8").toString("base64")}`;
		const comment = formatScoreComment(input);

		try {
			const response = await this.fetchImpl(`${baseUrl}/api/public/scores`, {
				method: "POST",
				headers: {
					authorization,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					// Deterministic id makes retries idempotent in Langfuse.
					id: `feedback-${input.feedbackId}`,
					traceId,
					name: "user_report",
					value: 0,
					dataType: "NUMERIC",
					comment,
				}),
				signal: AbortSignal.timeout(SCORE_TIMEOUT_MS),
			});

			const answer = await response.text();
			if (!response.ok) {
				throw new Error(
					`Langfuse scores API answered ${response.status}: ${answer.slice(0, MAX_ERROR_ANSWER_CHARS)}`,
				);
			}
			return true;
		} catch (error) {
			this.logger.warn(
				`Langfuse score failed for feedback ${input.feedbackId}, turn ${input.turnId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			this.captureError(error, {
				feedbackId: input.feedbackId,
				turnId: input.turnId,
			});
			return false;
		}
	}
}

function formatScoreComment(input: RecordUserReportInput): string {
	const prefix = input.category ? `[${input.category}] ` : "";
	return `${prefix}${input.message.trim()}`.slice(0, MAX_COMMENT_CHARS);
}
