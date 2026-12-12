/**
 * Schemas and input types of the Workers for Platforms (W4P) REST calls,
 * and of the GraphQL usage read of the user Workers.
 * `workers-for-platforms.client.ts` and `workers-analytics.client.ts` parse
 * every answer with them. The publish task (WANDIT-178) builds
 * `WorkerDeployInput`. The app-hosting task stores `AppHostingReceipt`.
 */
import { z } from "zod";

import { isoDateSchema } from "../v1/shared/primitives";
import type { AppWorkerLimits } from "./publish";

/** One entry of `errors` in a Cloudflare answer. `code` is a Cloudflare number, for example 10007 for a missing script. */
export const cloudflareApiErrorSchema = z.object({
	code: z.number().int(),
	message: z.string(),
});

/** One parsed Cloudflare error; `WorkersForPlatformsError.errors` holds a list of them. */
export type CloudflareApiError = z.infer<typeof cloudflareApiErrorSchema>;

/**
 * Builds the schema of the Cloudflare v4 envelope around one result schema.
 * A failure answer parses too: `success: false`, the errors, and `result: null`.
 */
export function cloudflareEnvelopeSchema<T extends z.ZodType>(result: T) {
	return z.object({
		success: z.boolean(),
		// The assets-upload-session success answers `"errors": null` (seen 2026-10-07).
		errors: z
			.array(cloudflareApiErrorSchema)
			.nullable()
			.transform((errors) => errors ?? []),
		result: result.nullable(),
	});
}

/** The error list of a non-2xx answer. The client reads nothing else from a failed call. */
export const cloudflareErrorBodySchema = z.object({
	errors: z.array(cloudflareApiErrorSchema),
});

/**
 * One file of the asset manifest. `hash` is 32 hex characters, the length
 * Cloudflare requires; `size` is the file length in bytes.
 */
export const assetManifestEntrySchema = z.object({
	hash: z.string().regex(/^[0-9a-f]{32}$/),
	size: z.number().int().nonnegative(),
});

/** One manifest entry; `assetManifest` in the server builds it from the file bytes. */
export type AssetManifestEntry = z.infer<typeof assetManifestEntrySchema>;

/** Body field `manifest` of the upload session. Key: the URL path of the file, starting with `/`. */
export type AssetManifest = Record<string, AssetManifestEntry>;

/**
 * Result of `POST .../scripts/{script}/assets-upload-session`. The jwt is valid for one hour. Each inner
 * array of `buckets` is one upload request. Empty buckets mean Cloudflare
 * has every file, and the jwt is then the completion token.
 */
export const assetUploadSessionResultSchema = z.object({
	jwt: z.string().min(1),
	buckets: z.array(z.array(z.string())).default([]),
});

/** Parsed upload session; `uploadAssets` takes it as it is. */
export type AssetUploadSession = z.infer<typeof assetUploadSessionResultSchema>;

/** Result of one `POST .../workers/assets/upload`: 202 answers `{}`, the 201 after the last file answers the completion jwt. */
export const assetUploadResultSchema = z.object({
	jwt: z.string().min(1).optional(),
});

/**
 * Result of the script upload `PUT .../scripts/{script}`. `id` is the script name. `etag` is the hash
 * of the script content; the namespace API answers no version id.
 */
export const workerScriptUploadResultSchema = z.object({
	id: z.string(),
	etag: z.string(),
	tags: z.array(z.string()).nullish(),
});

/**
 * One item of `GET .../scripts`. The item is flat: `id` is the script name; Cloudflare answers null for no tags.
 * The item has more keys (`etag`, `limits`, ...); the schema keeps only the keys the client reads.
 */
export const namespaceScriptSchema = z.object({
	id: z.string(),
	created_on: z.string(),
	tags: z.array(z.string()).nullish(),
});

/**
 * One binding in the `metadata` part of the script upload. The fields are
 * the Cloudflare field names, so the client sends the value as it is.
 */
export type WorkerBinding =
	/** An env value the dashboard shows, for example a public URL. */
	| { type: "plain_text"; name: string; text: string }
	/** A write-only env value. The app secrets travel here, never in a file of the build. */
	| { type: "secret_text"; name: string; text: string }
	/** Gives the Worker code a fetcher of its own static assets. */
	| { type: "assets"; name: string };

/** Content types the script upload accepts for a module part (a subset of the documented list). */
export type WorkerModuleContentType =
	| "application/javascript+module"
	| "application/source-map"
	| "application/wasm"
	| "text/plain"
	| "application/octet-stream";

/** One file of the Worker code, sent as one multipart part. */
export type WorkerModule = {
	/** Part name and file name, relative to the build output root, for example `index.js`. */
	path: string;
	/** The file bytes. */
	content: Uint8Array;
	/** Content type of the part. */
	type: WorkerModuleContentType;
};

/**
 * Everything `deployScript` sends besides the scope. The scope carries the
 * script name. The client builds the tags, so no caller can drop the
 * project tag that the orphan sweep reads.
 */
export type WorkerDeployInput = {
	/** Entry module. It must equal the `path` of one entry in `modules`. */
	mainModule: string;
	/** The Worker code from the build output. */
	modules: WorkerModule[];
	/** Env values of the app. The app secrets travel here as `secret_text`. */
	bindings: WorkerBinding[];
	/** Value of the `customer:` tag: the organization id, or the user id of a personal project. */
	workspaceId: string;
	/** Per-request ceilings, sent as `limits: { cpu_ms, subrequests }`. */
	limits: AppWorkerLimits;
	/** Workers runtime date, for example "2025-10-11". */
	compatibilityDate: string;
	/** Workers runtime flags, for example ["nodejs_compat"]. */
	compatibilityFlags: string[];
	/** Completion jwt from the asset upload. */
	assetsJwt: string;
};

/** Start of the tag that ties a user Worker to its project. The orphan sweep reads the id after it. */
export const APP_WORKER_PROJECT_TAG_PREFIX = "project:";

/**
 * Tags of the user Worker of one project. The orphan sweep reads the
 * project tag; a filter on the customer tag finds the Workers of one
 * workspace. Cloudflare allows 8 tags per script.
 */
export function appWorkerTags(
	projectId: string,
	workspaceId: string,
): string[] {
	return [
		`${APP_WORKER_PROJECT_TAG_PREFIX}${projectId}`,
		`customer:${workspaceId}`,
	];
}

/**
 * One row of `workersInvocationsAdaptive`: the usage of one user Worker in
 * the query window. `requests` counts invocations; `cpuTimeUs` is CPU time
 * in microseconds. The schema accepts a fraction; the client rounds each
 * sum up to a whole unit.
 */
export const workerScriptUsageRowSchema = z.object({
	dimensions: z.object({ scriptName: z.string().min(1) }),
	sum: z.object({
		requests: z.number().nonnegative(),
		cpuTimeUs: z.number().nonnegative(),
	}),
});

/**
 * The answer of the Cloudflare GraphQL Analytics API to the usage query of
 * `WorkersAnalyticsClient`. GraphQL answers 200 with `errors` on a failed
 * query, and `data` is then null or absent.
 */
export const workersUsageResponseSchema = z.object({
	data: z
		.object({
			viewer: z.object({
				accounts: z.array(
					z.object({
						workersInvocationsAdaptive: z.array(workerScriptUsageRowSchema),
					}),
				),
			}),
		})
		.nullish(),
	errors: z.array(z.object({ message: z.string() })).nullish(),
});

// A count, a byte size, or an amount: always a whole number, never negative.
const receiptAmountSchema = z.number().int().nonnegative();

/**
 * The raw receipt of one daily `app_hosting` debit. The app-hosting task
 * writes it to `ai_provider_call_evidence.raw_receipt`; the admin parses
 * it to compare the vendor cost with the credits charged.
 */
export const appHostingReceiptSchema = z.object({
	/** The UTC day that the debit bills, `YYYY-MM-DD`. */
	day: isoDateSchema,
	/** The dispatch namespace of the usage, from `CLOUDFLARE_W4P_NAMESPACE`. */
	namespace: z.string(),
	/** The user Worker, `appWorkerName(projectId)`. Also the provider request id of the evidence row. */
	scriptName: z.string(),
	/** True when the app was live that day. Only a live app pays the script, storage, and hostname lines. */
	isLive: z.boolean(),
	/** Worker invocations of the day, from the GraphQL Analytics API. */
	requests: receiptAmountSchema,
	/** Worker CPU time of the day in microseconds, from the GraphQL Analytics API. */
	cpuTimeUs: receiptAmountSchema,
	/** Sum of `app_builds.stored_bytes` of the app, in bytes of R2 storage. */
	storedBuildBytes: receiptAmountSchema,
	/** Count of the Cloudflare custom hostnames attached to the app. */
	customHostnames: receiptAmountSchema,
	/** Cost of the requests, in USD micros (1 USD = 1_000_000). */
	requestsUsdMicros: receiptAmountSchema,
	/** Cost of the CPU time, in USD micros. */
	cpuUsdMicros: receiptAmountSchema,
	/** The daily part of the monthly script fee, in USD micros. */
	scriptUsdMicros: receiptAmountSchema,
	/** The daily R2 cost of the stored builds, in USD micros. */
	storageUsdMicros: receiptAmountSchema,
	/** The daily part of the monthly custom hostname fee, in USD micros. */
	hostnamesUsdMicros: receiptAmountSchema,
	/** Sum of the five cost lines: the vendor cost of the day, in USD micros. */
	costUsdMicros: receiptAmountSchema,
	/** Centi-credits debited (1 credit = 100 cc). At most the day ceiling of the task. */
	credits: receiptAmountSchema,
	/** Centi-credits before the day ceiling. Higher than `credits` only when the ceiling applied. */
	uncappedCredits: receiptAmountSchema,
});

/** One parsed app-hosting receipt; the app-hosting task builds it, the admin reads it. */
export type AppHostingReceipt = z.infer<typeof appHostingReceiptSchema>;
