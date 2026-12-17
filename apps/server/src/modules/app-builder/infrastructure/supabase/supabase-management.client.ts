/**
 * Typed client for the Supabase Management and project Storage APIs. The
 * Trigger runtimes build the worker form with `supabaseWorkerClientFromEnv`;
 * the API module and the `builder-turn` task build the interactive form.
 * It calls `fetch`, waits on the rate limiter, and checks `ownsRef` first.
 */
import {
	type SupabaseAdvisorKind,
	type SupabaseAdvisorLint,
	type SupabaseApiKeysResponse,
	type SupabaseAuthConfigResponse,
	type SupabaseBucket,
	type SupabaseDeployedFunction,
	type SupabaseFunction,
	type SupabaseInstanceSize,
	type SupabaseProjectStatus,
	type SupabaseRegion,
	type SupabaseStorageObject,
	supabaseAdvisorsResponseSchema,
	supabaseApiKeysResponseSchema,
	supabaseAuthConfigResponseSchema,
	supabaseBucketsResponseSchema,
	supabaseCreateProjectResponseSchema,
	supabaseDeletedObjectsResponseSchema,
	supabaseDeployFunctionResponseSchema,
	supabaseErrorBodySchema,
	supabaseFunctionsResponseSchema,
	supabaseLogsResponseSchema,
	supabaseOrganizationProjectsResponseSchema,
	supabaseProjectResponseSchema,
	supabaseSignedUrlsResponseSchema,
	supabaseStorageObjectsResponseSchema,
	supabaseStorageUrl,
	supabaseUploadUrlResponseSchema,
} from "@wandit/contracts";
import { getErrorMessage } from "@wandit/observability/error";
import { z } from "zod";

import {
	APP_AUTH_CODE_LENGTH,
	APP_AUTH_CODE_TTL_SEC,
	APP_AUTH_CONFIRMATION_SUBJECT,
	APP_AUTH_EMAILS_PER_HOUR,
	APP_AUTH_NO_LINK_HTML,
	APP_AUTH_NO_LINK_SUBJECT,
	APP_AUTH_PASSWORD_MIN_LENGTH,
	APP_AUTH_SMTP_HOST,
	APP_AUTH_SMTP_PORT,
	APP_AUTH_SMTP_USER,
} from "../../domain/app-auth-email";
import type { SandboxLogger } from "../../domain/ports/sandbox-provider";
import type { V2EnvSource } from "../env/v2-env";
import type { AppBackendsRepository } from "../persistence/app-backends.repository";
import {
	RedisSupabaseRateLimiter,
	type SupabaseRateLimiter,
	supabaseRateLimitKeys,
} from "./supabase-rate-limiter";

/** Includes the `/v1` prefix; every `RequestPlan.path` is relative to it. `deps.baseUrl` replaces it in specs. */
export const SUPABASE_MANAGEMENT_BASE_URL = "https://api.supabase.com/v1";

/**
 * Live Supabase statuses where Postgres is paused, inactive, or scaled to zero.
 * `backend-hosting-meter.ts` checks this before `runQuery` so metering never wakes an idle project.
 */
export const INACTIVE_SUPABASE_PROJECT_STATUSES: ReadonlySet<string> = new Set([
	"INACTIVE",
	"PAUSED",
	"PAUSING",
	"GOING_DOWN",
	"REMOVED",
	"INIT_FAILED",
]);

/**
 * True when a live Supabase project status indicates Postgres is not running
 * (paused, inactive, scaled to zero, going down, or removed).
 */
export function isSupabaseProjectInactive(status: string): boolean {
	return INACTIVE_SUPABASE_PROJECT_STATUSES.has(status);
}

/**
 * Nest token of the interactive client the Cloud routes use. The module
 * factory answers null when `SUPABASE_PLATFORM_TOKEN` is unset.
 */
export const SUPABASE_MANAGEMENT_CLIENT = Symbol.for(
	"app-builder.supabase-management-client",
);

// 120 requests per minute per bucket: the documented limit of the
// per-project and the per-org buckets (research 3.1).
const SUPABASE_REQUESTS_PER_MINUTE = 120;
// The analytics logs endpoint allows 30 per minute per project (WANDIT-187).
const SUPABASE_LOGS_PER_MINUTE = 30;
// At most 5 fetch attempts per call: one try plus four retries.
const MAX_ATTEMPTS = 5;
// One retry only when a user waits on the answer.
const INTERACTIVE_MAX_ATTEMPTS = 2;
// A Cloud tab SQL statement gets 15 s (ESTIMATE); the provisioning
// migration keeps the 30 s round trip.
const QUERY_TIMEOUT_MS = 15_000;
// At most 5 limiter waits per call; a bucket that stays full fails it.
const MAX_RATE_LIMIT_WAITS = 5;
// One rate-limit answer never stalls a call for more than 60 s.
const MAX_WAIT_MS = 60_000;
// A 429 without `X-RateLimit-Reset` waits this fixed delay.
const RATE_LIMIT_FALLBACK_WAIT_MS = 5_000;
// UNVERIFIED whether `X-RateLimit-Reset` holds unix seconds or seconds
// until reset. A value above this bound is read as a unix time.
const UNIX_SECONDS_THRESHOLD = 1_000_000_000;
// One fetch round trip gets 30 s, like the code.storage client.
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * One Management API failure. The message never carries the token, a
 * key, or a password.
 */
export class SupabaseManagementError extends Error {
	constructor(
		message: string,
		/** HTTP status of the failed call, or null on a network failure. */
		readonly status: number | null,
		/** `x-request-id` or `sb-request-id` response header, when present. */
		readonly requestId: string | null,
		/** `message` field of the error body, when present. */
		readonly detail: string | null,
	) {
		super(message);
		this.name = "SupabaseManagementError";
	}
}

/**
 * A call the rate limit stopped in interactive mode: the bucket was full
 * or the upstream answered 429. `CloudService` turns it into 429
 * `RATE_LIMITED` with a `Retry-After` header.
 */
export class SupabaseRateLimitedError extends SupabaseManagementError {
	constructor(
		message: string,
		/** Milliseconds until the bucket or the upstream accepts a call again. */
		readonly retryAfterMs: number,
	) {
		super(message, 429, null, "rate limited");
		this.name = "SupabaseRateLimitedError";
	}
}

/** The scope of a project-level call. */
export type BackendRef = {
	/** `projects.id` of the wandit project the call runs for. */
	projectId: string;
	/** The 20-letter Supabase project ref stored on the `app_backends` row. */
	ref: string;
};

/** The scope of a project Storage API call. */
export type StorageRef = BackendRef & {
	/** Service-role key of the project; sent as the bearer and as `apikey`. Never logged. */
	serviceRoleKey: string;
};

/**
 * The sender of the sign-up code email of one app backend. The four values
 * travel as one object, so a request never holds half of a sender.
 */
export type ConfirmationEmailSender = {
	/** Bare From address, from `APP_AUTH_EMAIL_FROM`, for example `no-reply@auth.wandit.app`. */
	fromAddress: string;
	/** `RESEND_PLATFORM_API_KEY`. Supabase stores it as the SMTP password. Never logged. */
	resendApiKey: string;
	/** From name, already clean: the answer of `appEmailSenderName`. */
	senderName: string;
	/** Email body, a Go template: the answer of `confirmationEmailHtml`. */
	confirmationHtml: string;
};

/** Dependencies of `SupabaseManagementClient`; the worker composes them. */
export type SupabaseManagementClientDeps = {
	/** Bearer token for the Management API. From `SUPABASE_PLATFORM_TOKEN`. */
	token: string;
	/** Organization slug for the create call. From `SUPABASE_PLATFORM_ORG_ID`. */
	organizationSlug: string;
	/** `globalThis.fetch` in production; the spec passes a fake. */
	fetch: typeof globalThis.fetch;
	/** `RedisSupabaseRateLimiter` in production; the spec passes the fake. */
	rateLimiter: SupabaseRateLimiter;
	/**
	 * Answers whether `ref` sits on the `app_backends` row of `projectId`.
	 * Backs the ownership check before each project-level call.
	 */
	ownsRef: (projectId: string, ref: string) => Promise<boolean>;
	/** A `setTimeout` sleep in production; the spec records and resolves. */
	sleep: (ms: number) => Promise<void>;
	/** `Sentry.logger` or the Trigger.dev logger; the spec passes a fake. */
	logger: SandboxLogger;
	/** Base URL override. Default `SUPABASE_MANAGEMENT_BASE_URL`. */
	baseUrl?: string;
	/**
	 * True when a user or an agent waits on the answer (the HTTP routes and
	 * the builder-turn backend tools): no wait on a full bucket, one retry
	 * (none for a SQL write), and a 429 throws `SupabaseRateLimitedError` at
	 * once. The provisioning worker keeps the default false and waits.
	 */
	interactive?: boolean;
};

/** One API call that `request` sends. */
type RequestPlan<T> = {
	/** HTTP method of the call. */
	method: "GET" | "POST" | "PATCH" | "DELETE";
	/** Path under the base URL, for example `/projects/{ref}/api-keys`. Also names the call in errors. */
	path: string;
	/** Absolute URL of a project Storage API call; absent means base URL plus `path`. */
	url?: string;
	/** Bearer of a project Storage API call: the service-role key. Absent means the platform token. */
	bearer?: string;
	/** Rate-limit bucket key from `supabaseRateLimitKeys`. */
	bucket: string;
	/** Bucket ceiling in calls per minute; 120, or 30 for the logs bucket. */
	limitPerMinute: number;
	/**
	 * JSON body: an object, or an array for the bulk secrets call. Absent on
	 * GET. Passed to `JSON.stringify` unread.
	 */
	body?: Record<string, unknown> | Record<string, unknown>[];
	/** Multipart body of the function deploy call; sent instead of `body`. */
	form?: FormData;
	/** Response schema; absent means the response body is not read. */
	schema?: z.ZodType<T>;
	/** Fetch timeout in milliseconds; default `REQUEST_TIMEOUT_MS`. */
	timeoutMs?: number;
	/**
	 * True for a SQL write or a project create: no retry after a timeout or
	 * a 5xx, because the upstream can already hold the commit and a retry
	 * would write twice. A 429 still retries: the upstream ran nothing.
	 */
	singleAttempt?: boolean;
};

/**
 * The small-form Management API client. It is composed by hand in the
 * Trigger worker, like `createDeleteAppProjectRuntime`, and by the
 * `SUPABASE_MANAGEMENT_CLIENT` factory of the API module, so it carries
 * no Nest decorators.
 */
export class SupabaseManagementClient {
	// Security check and cache in one: a verified `projectId:ref` pair
	// skips the second `ownsRef` lookup.
	private readonly verifiedRefs = new Set<string>();

	constructor(private readonly deps: SupabaseManagementClientDeps) {}

	/**
	 * Creates the hidden Supabase project `wandit-<projectId>` on the org
	 * bucket. Answers the new ref and the deprecated `organization_id`. No
	 * retry after a timeout or a 5xx: a lost answer can hide a created
	 * project, and the next run adopts it with `findLiveProjectRef`.
	 */
	async createProject(input: {
		/** `projects.id`; the Supabase project is named `wandit-<projectId>`. */
		projectId: string;
		/** Region from `pickSupabaseRegion` or the env override. */
		region: SupabaseRegion;
		/** Postgres password of the new project, sent as `db_pass`. Never logged. */
		dbPassword: string;
		/**
		 * From `instanceSizeFromEnv`, for example "small". Null sends no
		 * `desired_instance_size`, so Supabase creates a Nano project.
		 */
		instanceSize: SupabaseInstanceSize | null;
	}): Promise<{ ref: string; orgId: string }> {
		const project = await this.request({
			method: "POST",
			path: "/projects",
			bucket: supabaseRateLimitKeys.org(),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			body: {
				name: `wandit-${input.projectId}`,
				organization_slug: this.deps.organizationSlug,
				db_pass: input.dbPassword,
				region: input.region,
				// Supabase bills scale to zero only on a Nano project, and Nano needs no size field.
				...(input.instanceSize === null
					? {}
					: { desired_instance_size: input.instanceSize }),
			},
			schema: supabaseCreateProjectResponseSchema,
			singleAttempt: true,
		});
		return { ref: project.ref, orgId: project.organization_id };
	}

	/**
	 * The ref of a live project named `wandit-<projectId>`, or null. A create
	 * call whose answer was lost leaves such a project on no row; the
	 * provision run adopts it instead of a second paid project. A removed,
	 * going-down, or failed project does not count. The name holds the
	 * project uuid, so it is unique to the wandit project.
	 */
	async findLiveProjectRef(projectId: string): Promise<string | null> {
		const name = `wandit-${projectId}`;
		const answer = await this.request({
			method: "GET",
			path: `/organizations/${encodeURIComponent(this.deps.organizationSlug)}/projects?search=${encodeURIComponent(name)}`,
			bucket: supabaseRateLimitKeys.org(),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseOrganizationProjectsResponseSchema,
		});
		// `search` matches a part of the name, so the name check is exact here.
		const live = answer.projects.find(
			(project) =>
				project.name === name &&
				!["REMOVED", "GOING_DOWN", "INIT_FAILED"].includes(project.status),
		);
		return live?.ref ?? null;
	}

	/** Reads the lifecycle status and the Postgres host of one project. */
	async getProject(
		scope: BackendRef,
	): Promise<{ status: SupabaseProjectStatus; dbHost: string }> {
		await this.requireOwnedRef(scope);
		const project = await this.request({
			method: "GET",
			path: `/projects/${scope.ref}`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseProjectResponseSchema,
		});
		return { status: project.status, dbHost: project.database.host };
	}

	/**
	 * Reads the public anon key with `reveal=true`. Throws when no `anon`
	 * or `publishable` entry carries a key. The key is never logged.
	 */
	async getApiKeys(scope: BackendRef): Promise<{ anonKey: string }> {
		const keys = await this.readApiKeys(scope);
		// Legacy projects name the public key "anon"; newer keys carry the
		// "publishable" type instead.
		const entry =
			keys.find((key) => key.name === "anon") ??
			keys.find((key) => key.type === "publishable");
		const anonKey = entry?.api_key;
		if (anonKey === undefined || anonKey === null) {
			throw new SupabaseManagementError(
				`supabase GET /projects/${scope.ref}/api-keys carries no anon key`,
				200,
				null,
				"no anon key in the api-keys answer",
			);
		}
		return { anonKey };
	}

	/**
	 * Reads the service-role key with `reveal=true`: the legacy
	 * `service_role` entry, else the first `secret` key. Throws when none
	 * carries a key. The key is never logged and never reaches the browser;
	 * callers store it only encrypted in `project_secrets`.
	 */
	async getServiceRoleKey(scope: BackendRef): Promise<string> {
		const keys = await this.readApiKeys(scope);
		const entry =
			keys.find((key) => key.name === "service_role") ??
			keys.find((key) => key.type === "secret");
		const serviceRoleKey = entry?.api_key;
		if (serviceRoleKey === undefined || serviceRoleKey === null) {
			throw new SupabaseManagementError(
				`supabase GET /projects/${scope.ref}/api-keys carries no service-role key`,
				200,
				null,
				"no service-role key in the api-keys answer",
			);
		}
		return serviceRoleKey;
	}

	/** Runs one SQL statement; a 2xx answer is success, the body stays unread. */
	async runSql(scope: BackendRef, sql: string): Promise<void> {
		await this.requireOwnedRef(scope);
		await this.request<void>({
			method: "POST",
			path: `/projects/${scope.ref}/database/query`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			body: { query: sql },
		});
	}

	/**
	 * Runs one statement and parses the answered rows with `rowSchema`.
	 * `readOnly` makes the upstream run it in a read-only transaction; a
	 * write gets one fetch, never a retry. The fetch gets `QUERY_TIMEOUT_MS`;
	 * a longer statement fails the call.
	 * UNVERIFIED: the endpoint is Beta and answers a bare row array.
	 */
	async runQuery<TRow>(
		scope: BackendRef,
		input: {
			sql: string;
			readOnly: boolean;
			/** Shape of one answered row; the call fails on a row that does not fit. */
			rowSchema: z.ZodType<TRow>;
		},
	): Promise<TRow[]> {
		await this.requireOwnedRef(scope);
		return this.request({
			method: "POST",
			path: `/projects/${scope.ref}/database/query`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			body: { query: input.sql, read_only: input.readOnly },
			schema: z.array(input.rowSchema),
			timeoutMs: QUERY_TIMEOUT_MS,
			singleAttempt: !input.readOnly,
		});
	}

	/** Wakes a paused project: `POST /projects/{ref}/restore`. The body stays unread. */
	async restoreProject(scope: BackendRef): Promise<void> {
		await this.requireOwnedRef(scope);
		await this.request<void>({
			method: "POST",
			path: `/projects/${scope.ref}/restore`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
		});
	}

	/**
	 * Pauses an idle project: `POST /v1/projects/{ref}/pause`, no body, a 200
	 * with no schema. Path checked in the Supabase OpenAPI on 2026-09-25.
	 * The pause sweep and the project delete call it.
	 */
	async pauseProject(scope: BackendRef): Promise<void> {
		await this.requireOwnedRef(scope);
		await this.request<void>({
			method: "POST",
			path: `/projects/${scope.ref}/pause`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
		});
	}

	/**
	 * Deletes the project: `DELETE /v1/projects/{ref}`, no body. Path checked
	 * in the Supabase OpenAPI on 2026-09-25; the `{ id, ref, name }` answer
	 * stays unread. The pause sweep calls it after the grace window.
	 */
	async deleteProject(scope: BackendRef): Promise<void> {
		await this.requireOwnedRef(scope);
		try {
			await this.request<void>({
				method: "DELETE",
				path: `/projects/${scope.ref}`,
				bucket: supabaseRateLimitKeys.project(scope.ref),
				limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			});
		} catch (error) {
			// A project that is already gone is the state the caller wants.
			if (error instanceof SupabaseManagementError && error.status === 404) {
				return;
			}
			throw error;
		}
	}

	/** Lists the Storage buckets of the project. */
	async listBuckets(scope: BackendRef): Promise<SupabaseBucket[]> {
		await this.requireOwnedRef(scope);
		return this.request({
			method: "GET",
			path: `/projects/${scope.ref}/storage/buckets`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseBucketsResponseSchema,
		});
	}

	/** Lists the Edge Functions of the project. */
	async listFunctions(scope: BackendRef): Promise<SupabaseFunction[]> {
		await this.requireOwnedRef(scope);
		return this.request({
			method: "GET",
			path: `/projects/${scope.ref}/functions`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseFunctionsResponseSchema,
		});
	}

	/**
	 * Deploys one Edge Function from its source files: a multipart form with
	 * one `file` part per file and a `metadata` JSON field. Supabase creates
	 * the function when the slug is new and adds a version otherwise.
	 */
	async deployFunction(
		scope: BackendRef,
		input: {
			/** Function slug; also the last segment of the function URL. */
			slug: string;
			/** Source files; `path` is relative to the function folder, for example `index.ts`. */
			files: { path: string; content: Uint8Array }[];
			/** The entrypoint, relative like `path`, for example `index.ts`. */
			entrypointPath: string;
		},
	): Promise<SupabaseDeployedFunction> {
		await this.requireOwnedRef(scope);
		const form = new FormData();
		form.append(
			"metadata",
			JSON.stringify({
				entrypoint_path: input.entrypointPath,
				name: input.slug,
			}),
		);
		for (const file of input.files) {
			// The copy gives `Blob` a plain `ArrayBuffer` view, the type it accepts.
			form.append("file", new Blob([new Uint8Array(file.content)]), file.path);
		}
		return this.request({
			method: "POST",
			path: `/projects/${scope.ref}/functions/deploy?slug=${encodeURIComponent(input.slug)}`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			form,
			schema: supabaseDeployFunctionResponseSchema,
		});
	}

	/**
	 * Creates or replaces Edge Function secrets in one call. The answer
	 * stays unread. No value reaches an error text or a log line: a refusal
	 * carries a fixed detail instead of the upstream message.
	 */
	async bulkCreateSecrets(
		scope: BackendRef,
		secrets: { name: string; value: string }[],
	): Promise<void> {
		await this.requireOwnedRef(scope);
		try {
			await this.request<void>({
				method: "POST",
				path: `/projects/${scope.ref}/secrets`,
				bucket: supabaseRateLimitKeys.project(scope.ref),
				limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
				body: secrets,
			});
		} catch (error) {
			if (
				error instanceof SupabaseRateLimitedError ||
				!(error instanceof SupabaseManagementError)
			) {
				throw error;
			}
			// Security check: the upstream message can echo the body, also in an
			// escaped or cut form. So the error travels on with a fixed detail.
			throw new SupabaseManagementError(
				error.message,
				error.status,
				error.requestId,
				error.status === null
					? "Supabase did not answer the secrets call"
					: `Supabase refused the secrets call with HTTP ${error.status}`,
			);
		}
	}

	/** Reads one advisor list: the security or the performance lints. */
	async getAdvisors(
		scope: BackendRef,
		kind: SupabaseAdvisorKind,
	): Promise<SupabaseAdvisorLint[]> {
		await this.requireOwnedRef(scope);
		const answer = await this.request({
			method: "GET",
			path: `/projects/${scope.ref}/advisors/${kind}`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseAdvisorsResponseSchema,
		});
		return answer.lints;
	}

	/**
	 * Runs one logs SQL text on the analytics endpoint inside the ISO
	 * window and parses the rows with `rowSchema`. Own bucket: 30 calls
	 * per minute. An `error` field in a 200 answer fails the call.
	 */
	async queryLogs<TRow>(
		scope: BackendRef,
		input: {
			/** ClickHouse SQL over the `logs` table, filtered on its `source` column. */
			sql: string;
			/** Start of the window, ISO 8601. */
			startIso: string;
			/** End of the window, ISO 8601. */
			endIso: string;
			/** Shape of one answered row; the call fails on a row that does not fit. */
			rowSchema: z.ZodType<TRow>;
		},
	): Promise<TRow[]> {
		await this.requireOwnedRef(scope);
		const params = new URLSearchParams({
			sql: input.sql,
			iso_timestamp_start: input.startIso,
			iso_timestamp_end: input.endIso,
		});
		// The `logs` endpoint takes ClickHouse SQL over one `logs` table.
		const path = `/projects/${scope.ref}/analytics/endpoints/logs`;
		const answer = await this.request({
			method: "GET",
			path: `${path}?${params.toString()}`,
			bucket: supabaseRateLimitKeys.logs(scope.ref),
			limitPerMinute: SUPABASE_LOGS_PER_MINUTE,
			schema: supabaseLogsResponseSchema(input.rowSchema),
		});
		if (answer.error !== undefined && answer.error !== null) {
			throw new SupabaseManagementError(
				`supabase GET ${path} refused the logs query`,
				200,
				null,
				answer.error,
			);
		}
		return answer.result ?? [];
	}

	/**
	 * Lists one page of objects under `prefix`, sorted by name. A folder
	 * comes back with a null `id`.
	 */
	async listObjects(
		scope: StorageRef,
		input: {
			bucket: string;
			/** Folder path without a trailing slash; empty for the bucket root. */
			prefix: string;
			offset: number;
			limit: number;
		},
	): Promise<SupabaseStorageObject[]> {
		return this.storageRequest(scope, {
			method: "POST",
			path: `/object/list/${encodeURIComponent(input.bucket)}`,
			body: {
				prefix: input.prefix,
				limit: input.limit,
				offset: input.offset,
				sortBy: { column: "name", order: "asc" },
			},
			schema: supabaseStorageObjectsResponseSchema,
		});
	}

	/**
	 * Signs download URLs for `paths` in one call. Answers path to absolute
	 * URL; a path Supabase refused (missing object) is absent from the map.
	 */
	async signDownloadUrls(
		scope: StorageRef,
		input: { bucket: string; paths: string[]; expiresInSeconds: number },
	): Promise<Map<string, string>> {
		const entries = await this.storageRequest(scope, {
			method: "POST",
			path: `/object/sign/${encodeURIComponent(input.bucket)}`,
			body: { expiresIn: input.expiresInSeconds, paths: input.paths },
			schema: supabaseSignedUrlsResponseSchema,
		});
		const urls = new Map<string, string>();
		for (const entry of entries) {
			if (entry.path !== null && entry.signedURL !== null) {
				urls.set(
					entry.path,
					`${supabaseStorageUrl(scope.ref)}${entry.signedURL}`,
				);
			}
		}
		return urls;
	}

	/** Signs one upload URL for `path`; Supabase keeps it valid for two hours. */
	async createUploadUrl(
		scope: StorageRef,
		input: { bucket: string; path: string },
	): Promise<string> {
		const answer = await this.storageRequest(scope, {
			method: "POST",
			path: `/object/upload/sign/${encodeURIComponent(input.bucket)}/${encodeObjectPath(input.path)}`,
			schema: supabaseUploadUrlResponseSchema,
		});
		return `${supabaseStorageUrl(scope.ref)}${answer.url}`;
	}

	/** Deletes the listed objects; answers how many Supabase removed. */
	async deleteObjects(
		scope: StorageRef,
		input: { bucket: string; paths: string[] },
	): Promise<number> {
		const removed = await this.storageRequest(scope, {
			method: "DELETE",
			path: `/object/${encodeURIComponent(input.bucket)}`,
			body: { prefixes: input.paths },
			schema: supabaseDeletedObjectsResponseSchema,
		});
		return removed.length;
	}

	// One `reveal=true` read of every key of the project; the callers pick
	// the anon key or the service-role key and drop the rest.
	private async readApiKeys(
		scope: BackendRef,
	): Promise<SupabaseApiKeysResponse> {
		await this.requireOwnedRef(scope);
		return this.request({
			method: "GET",
			path: `/projects/${scope.ref}/api-keys?reveal=true`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseApiKeysResponseSchema,
		});
	}

	// Storage calls share the project bucket and the retry loop of
	// `request`; only the URL and the bearer differ.
	private async storageRequest<T>(
		scope: StorageRef,
		plan: Pick<RequestPlan<T>, "method" | "path" | "body" | "schema">,
	): Promise<T> {
		await this.requireOwnedRef(scope);
		return this.request({
			...plan,
			url: `${supabaseStorageUrl(scope.ref)}${plan.path}`,
			bearer: scope.serviceRoleKey,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
		});
	}

	/**
	 * Sets the email flag, the sign-up mode, and, when given, the auth site URL
	 * and the redirect allow list. With a sender, sign-up sends a code email,
	 * and the recovery, magic link, and email change emails hold no link.
	 * A refusal then carries a fixed detail instead of the upstream message.
	 */
	async updateAuthConfig(
		scope: BackendRef,
		input: {
			/** Public URL the app's sign-in redirects to, the preview host. Absent keeps the Supabase value. */
			siteUrl?: string;
			/** Extra redirect origins; joined into one comma-separated string. Absent keeps the Supabase value. */
			uriAllowList?: string[];
			/** Turns the email provider on. */
			externalEmailEnabled: boolean;
			/**
			 * The sender of the sign-up code email. Null confirms a new email user
			 * at sign-up: `signUp` returns a session at once, and Supabase sends no email.
			 */
			confirmationEmail: ConfirmationEmailSender | null;
		},
	): Promise<void> {
		await this.requireOwnedRef(scope);
		const sender = input.confirmationEmail;
		try {
			await this.request({
				method: "PATCH",
				path: `/projects/${scope.ref}/config/auth`,
				bucket: supabaseRateLimitKeys.project(scope.ref),
				limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
				// `JSON.stringify` drops an undefined field. Supabase then keeps the
				// value of each absent URL field.
				body: {
					site_url: input.siteUrl,
					// The API takes one comma-separated string, not an array.
					uri_allow_list: input.uriAllowList?.join(","),
					external_email_enabled: input.externalEmailEnabled,
					// Security check: lock down auth defaults on every provisioned backend.
					external_anonymous_users_enabled: false,
					mailer_autoconfirm: sender === null,
					mailer_otp_exp: APP_AUTH_CODE_TTL_SEC,
					mailer_secure_email_change_enabled: true,
					password_min_length: APP_AUTH_PASSWORD_MIN_LENGTH,
					refresh_token_rotation_enabled: true,
					security_manual_linking_enabled: false,
					...(sender === null
						? {}
						: {
								smtp_admin_email: sender.fromAddress,
								smtp_host: APP_AUTH_SMTP_HOST,
								smtp_port: APP_AUTH_SMTP_PORT,
								smtp_user: APP_AUTH_SMTP_USER,
								smtp_pass: sender.resendApiKey,
								smtp_sender_name: sender.senderName,
								mailer_subjects_confirmation: APP_AUTH_CONFIRMATION_SUBJECT,
								mailer_templates_confirmation_content: sender.confirmationHtml,
								// Security check: the default body of these three emails
								// holds a link. A caller with only the anon key starts a
								// recovery or a magic link email. One GET of the link
								// confirms the account with no code.
								mailer_subjects_recovery: APP_AUTH_NO_LINK_SUBJECT,
								mailer_templates_recovery_content: APP_AUTH_NO_LINK_HTML,
								mailer_subjects_magic_link: APP_AUTH_NO_LINK_SUBJECT,
								mailer_templates_magic_link_content: APP_AUTH_NO_LINK_HTML,
								mailer_subjects_email_change: APP_AUTH_NO_LINK_SUBJECT,
								mailer_templates_email_change_content: APP_AUTH_NO_LINK_HTML,
								rate_limit_email_sent: APP_AUTH_EMAILS_PER_HOUR,
								mailer_otp_length: APP_AUTH_CODE_LENGTH,
							}),
				},
				schema: supabaseAuthConfigResponseSchema,
			});
		} catch (error) {
			if (
				sender === null ||
				error instanceof SupabaseRateLimitedError ||
				!(error instanceof SupabaseManagementError)
			) {
				throw error;
			}
			// Security check: the body holds the SMTP password, and the upstream
			// message can echo the body. So the error travels on with a fixed detail.
			throw new SupabaseManagementError(
				error.message,
				error.status,
				error.requestId,
				error.status === null
					? "Supabase did not answer the auth config call"
					: `Supabase answered the auth config call with HTTP ${error.status}`,
			);
		}
	}

	/**
	 * Reads the auth site URL, the redirect allow list, the SMTP host, and the
	 * From name. The login URL sync compares them first and sends no PATCH
	 * when nothing changed.
	 */
	async getAuthConfig(scope: BackendRef): Promise<SupabaseAuthConfigResponse> {
		await this.requireOwnedRef(scope);
		return this.request({
			method: "GET",
			path: `/projects/${scope.ref}/config/auth`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			schema: supabaseAuthConfigResponseSchema,
		});
	}

	/**
	 * Replaces only the site URL and the redirect allow list. The email
	 * settings of `updateAuthConfig` stay as provisioning set them. The
	 * answer body stays unread.
	 */
	async updateAuthUrls(
		scope: BackendRef,
		input: {
			/** Origin the app's sign-in redirects to by default, for example `https://www.example.com`. */
			siteUrl: string;
			/** Every allowed redirect URL pattern; joined into one comma-separated string. */
			uriAllowList: string[];
		},
	): Promise<void> {
		await this.requireOwnedRef(scope);
		await this.request<void>({
			method: "PATCH",
			path: `/projects/${scope.ref}/config/auth`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			body: {
				site_url: input.siteUrl,
				// The API takes one comma-separated string, not an array.
				uri_allow_list: input.uriAllowList.join(","),
			},
		});
	}

	/**
	 * Replaces only the From name and the body of the sign-up code email; the
	 * body shows the name. It sends no password and keeps the sign-up mode.
	 * The answer body stays unread.
	 */
	async updateAuthSenderName(
		scope: BackendRef,
		input: Pick<ConfirmationEmailSender, "senderName" | "confirmationHtml">,
	): Promise<void> {
		await this.requireOwnedRef(scope);
		await this.request<void>({
			method: "PATCH",
			path: `/projects/${scope.ref}/config/auth`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			body: {
				smtp_sender_name: input.senderName,
				mailer_templates_confirmation_content: input.confirmationHtml,
			},
		});
	}

	/**
	 * Turns on HaveIBeenPwned leaked-password checks for the project.
	 * Provisioning calls it separately because Supabase gates HIBP to Pro+ plans.
	 */
	async enableLeakedPasswordProtection(scope: BackendRef): Promise<void> {
		await this.requireOwnedRef(scope);
		await this.request<void>({
			method: "PATCH",
			path: `/projects/${scope.ref}/config/auth`,
			bucket: supabaseRateLimitKeys.project(scope.ref),
			limitPerMinute: SUPABASE_REQUESTS_PER_MINUTE,
			body: { password_hibp_enabled: true },
		});
	}

	/** Throws when the ref is not stored on the project's `app_backends` row. */
	private async requireOwnedRef(scope: BackendRef): Promise<void> {
		const pair = `${scope.projectId}:${scope.ref}`;
		if (this.verifiedRefs.has(pair)) {
			return;
		}
		if (!(await this.deps.ownsRef(scope.projectId, scope.ref))) {
			throw new SupabaseManagementError(
				`ref ${scope.ref} does not belong to project ${scope.projectId}`,
				null,
				null,
				"ref does not belong to project",
			);
		}
		this.verifiedRefs.add(pair);
	}

	/**
	 * One API call: wait on the bucket, then at most MAX_ATTEMPTS fetches.
	 * A 429 waits `X-RateLimit-Reset` (5 s when absent); a 5xx or a thrown
	 * fetch backs off 1 s, 2 s, 4 s, 8 s. Another 4xx throws at once. The
	 * interactive form never waits on a bucket and retries once. A
	 * `singleAttempt` plan retries only a 429.
	 */
	private async request<T>(plan: RequestPlan<T>): Promise<T> {
		const interactive = this.deps.interactive === true;
		const maxAttempts = interactive ? INTERACTIVE_MAX_ATTEMPTS : MAX_ATTEMPTS;
		// A single-attempt plan still retries a 429: the upstream ran nothing.
		const retriesAfterCommit = plan.singleAttempt !== true;
		// The limiter answers the wait until the bucket's window ends; at
		// most MAX_RATE_LIMIT_WAITS sleeps, then the call fails.
		let waitsDone = 0;
		while (true) {
			const waitMs = await this.deps.rateLimiter.take(
				plan.bucket,
				plan.limitPerMinute,
			);
			if (waitMs <= 0) {
				break;
			}
			// A user waits on the answer: the route answers 429 with the wait.
			if (interactive) {
				throw new SupabaseRateLimitedError(
					`supabase ${plan.method} ${plan.path} hit the ${plan.bucket} bucket`,
					waitMs,
				);
			}
			if (waitsDone >= MAX_RATE_LIMIT_WAITS) {
				throw new SupabaseManagementError(
					`supabase ${plan.method} ${plan.path} exceeded the rate-limit wait`,
					null,
					null,
					"rate limit wait exceeded",
				);
			}
			await this.deps.sleep(Math.min(waitMs, MAX_WAIT_MS));
			waitsDone += 1;
		}

		const url =
			plan.url ??
			`${this.deps.baseUrl ?? SUPABASE_MANAGEMENT_BASE_URL}${plan.path}`;

		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			try {
				const response = await this.deps.fetch(url, {
					method: plan.method,
					headers: {
						authorization: `Bearer ${plan.bearer ?? this.deps.token}`,
						// The project gateway also wants the key in `apikey`.
						...(plan.bearer === undefined ? {} : { apikey: plan.bearer }),
						// Only a JSON body gets the JSON content type. `fetch` writes
						// the multipart type with its boundary. Storage answers 400 to
						// a JSON content type with no body (the upload-url sign call).
						...(plan.body === undefined
							? {}
							: { "content-type": "application/json" }),
						accept: "application/json",
					},
					body:
						plan.form ??
						(plan.body === undefined ? undefined : JSON.stringify(plan.body)),
					signal: AbortSignal.timeout(plan.timeoutMs ?? REQUEST_TIMEOUT_MS),
				});
				if (response.ok) {
					const schema = plan.schema;
					if (schema === undefined) {
						// SAFETY: a plan without a schema is always called with
						// T = void; the body stays unread.
						return undefined as T;
					}
					return await this.parseBody(response, schema, plan);
				}
				const failure = new SupabaseManagementError(
					`supabase ${plan.method} ${plan.path} answered ${response.status}`,
					response.status,
					requestIdOf(response),
					await readErrorDetail(response),
				);
				// An upstream 429 in interactive mode answers the user at once.
				if (response.status === 429 && interactive) {
					throw new SupabaseRateLimitedError(
						failure.message,
						rateLimitResetMs(response) ?? RATE_LIMIT_FALLBACK_WAIT_MS,
					);
				}
				// A 429 is retryable; a 5xx too, unless the upstream can hold a
				// commit already. Another 4xx is a final answer.
				const retryable =
					response.status === 429 ||
					(response.status >= 500 && retriesAfterCommit);
				if (!retryable || attempt === maxAttempts - 1) {
					throw failure;
				}
				const waitMs =
					response.status === 429
						? (rateLimitResetMs(response) ?? RATE_LIMIT_FALLBACK_WAIT_MS)
						: retryBackoffMs(attempt);
				this.logRetry(response.status, attempt, plan.path);
				await this.deps.sleep(waitMs);
			} catch (error) {
				if (error instanceof SupabaseManagementError) {
					throw error;
				}
				// A thrown fetch (network failure or timeout) retries like a 5xx.
				const failure = new SupabaseManagementError(
					`supabase ${plan.method} ${plan.path} failed: ${getErrorMessage(error)}`,
					null,
					null,
					null,
				);
				if (!retriesAfterCommit || attempt === maxAttempts - 1) {
					throw failure;
				}
				this.logRetry(null, attempt, plan.path);
				await this.deps.sleep(retryBackoffMs(attempt));
			}
		}

		// TypeScript needs an exit here; each branch throws on the last attempt.
		throw new SupabaseManagementError(
			`supabase ${plan.method} ${plan.path} exhausted ${maxAttempts} attempts`,
			null,
			null,
			null,
		);
	}

	private async parseBody<T>(
		response: Response,
		schema: z.ZodType<T>,
		plan: { method: string; path: string },
	): Promise<T> {
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			// A non-JSON body fails the schema below.
			body = null;
		}
		const parsed = schema.safeParse(body);
		if (!parsed.success) {
			throw new SupabaseManagementError(
				`supabase ${plan.method} ${plan.path} returned an unexpected body`,
				response.status,
				requestIdOf(response),
				"unexpected response body",
			);
		}
		return parsed.data;
	}

	private logRetry(status: number | null, attempt: number, path: string): void {
		this.deps.logger.warn("supabase.management.retry", {
			status: String(status),
			attempt: String(attempt + 1),
			path,
		});
	}
}

/**
 * The status of a stored ref; a 404 answers `REMOVED`, because the project
 * is gone either way (`deleteProject` reads a 404 the same way). The
 * provision runtime and the pause sweep read a ref that can be dead. Any
 * other failure throws.
 */
export async function projectStatusOrRemoved(
	client: Pick<SupabaseManagementClient, "getProject">,
	scope: BackendRef,
): Promise<SupabaseProjectStatus> {
	try {
		return (await client.getProject(scope)).status;
	} catch (error) {
		if (error instanceof SupabaseManagementError && error.status === 404) {
			return "REMOVED";
		}
		throw error;
	}
}

/**
 * The worker form of the client for a Trigger runtime, or `client: null`
 * without `SUPABASE_PLATFORM_TOKEN` or `SUPABASE_PLATFORM_ORG_ID`. The
 * caller runs `close` in its `finally`: it quits the limiter's Redis client.
 */
export function supabaseWorkerClientFromEnv(
	source: V2EnvSource,
	/** Reads the `app_backends` row; the ownership check compares its ref. */
	backends: Pick<AppBackendsRepository, "findByProjectId">,
	logger: SandboxLogger,
): { client: SupabaseManagementClient | null; close: () => Promise<void> } {
	const token = source.SUPABASE_PLATFORM_TOKEN;
	const organizationSlug = source.SUPABASE_PLATFORM_ORG_ID;
	if (token === undefined || organizationSlug === undefined) {
		return { client: null, close: async () => undefined };
	}
	const rateLimiter = new RedisSupabaseRateLimiter();
	return {
		client: new SupabaseManagementClient({
			fetch: globalThis.fetch,
			logger,
			organizationSlug,
			// Security check: a project call may only touch the ref stored on
			// the project's own row.
			ownsRef: async (projectId, ref) =>
				(await backends.findByProjectId(projectId))?.ref === ref,
			rateLimiter,
			sleep: (ms) =>
				new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
			token,
		}),
		close: () => rateLimiter.onModuleDestroy(),
	};
}

// Each path segment is encoded on its own so the `/` separators survive.
function encodeObjectPath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

// The error body is `{ "message": "..." }` on the documented 4xx paths.
// A non-JSON or differently shaped body answers null.
async function readErrorDetail(response: Response): Promise<string | null> {
	try {
		const parsed = supabaseErrorBodySchema.safeParse(await response.json());
		return parsed.success ? (parsed.data.message ?? null) : null;
	} catch {
		return null;
	}
}

function requestIdOf(response: Response): string | null {
	return (
		response.headers.get("x-request-id") ??
		response.headers.get("sb-request-id")
	);
}

// The wait on a 429 in milliseconds. Null when the header is absent or not
// a number; the caller then uses the fixed fallback delay. UNVERIFIED
// whether the value is a unix time or a delay in seconds: above 1e9 it is
// a unix time, below it is a delay. The wait is capped at 60 s either way.
function rateLimitResetMs(response: Response): number | null {
	const raw = Number.parseInt(
		response.headers.get("x-ratelimit-reset") ?? "",
		10,
	);
	if (Number.isNaN(raw) || raw < 0) {
		return null;
	}
	const delaySeconds =
		raw > UNIX_SECONDS_THRESHOLD ? raw - Math.floor(Date.now() / 1_000) : raw;
	return Math.min(Math.max(delaySeconds, 0) * 1_000, MAX_WAIT_MS);
}

// The backoff on a 5xx or a thrown fetch: 1 s, 2 s, 4 s, 8 s.
function retryBackoffMs(attempt: number): number {
	return 1_000 * 2 ** attempt;
}
