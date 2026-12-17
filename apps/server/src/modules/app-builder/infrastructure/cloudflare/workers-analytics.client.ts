/**
 * Typed client for the Cloudflare GraphQL Analytics API. It reads the
 * requests and the CPU time of each user Worker in the dispatch namespace.
 * The app-hosting task composes it with `workersAnalyticsClientFromEnv` and
 * reads one UTC day per call. It calls the API over `fetch` and never retries.
 */
/*
 * Cloudflare facts, from https://developers.cloudflare.com/analytics/graphql-api/:
 * - POST https://api.cloudflare.com/client/v4/graphql with a bearer token
 *   that has the scope "Account Analytics: Read".
 * - A failed query answers 200 with `errors`; `data` is then null or partial.
 * UNVERIFIED: the dataset `workersInvocationsAdaptive` accepts the filter
 * `dispatchNamespaceName` and answers `sum.cpuTimeUs`. A curl of USAGE_QUERY
 * on staging confirms the two before go-live.
 */
import { workersUsageResponseSchema } from "@wandit/contracts";
import { getErrorMessage } from "@wandit/observability/error";

import type { V2EnvSource } from "../env/v2-env";

const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
// One query gets 30 s, like a JSON call of the W4P client.
const REQUEST_TIMEOUT_MS = 30_000;
// The row limit of one GraphQL page. A full page can hide more scripts.
const MAX_ROWS = 10_000;

// The sums per user Worker of one namespace in one window. `datetime_lt`
// keeps the end out, so two adjacent days never count one invocation twice.
const USAGE_QUERY = `query AppHostingUsage($accountTag: string!, $namespace: string!, $start: Time!, $end: Time!) {
	viewer {
		accounts(filter: { accountTag: $accountTag }) {
			workersInvocationsAdaptive(limit: ${MAX_ROWS}, filter: { dispatchNamespaceName: $namespace, datetime_geq: $start, datetime_lt: $end }) {
				dimensions { scriptName }
				sum { requests cpuTimeUs }
			}
		}
	}
}`;

/**
 * One failed usage read. The message never carries the token. The task
 * bills nothing for that day and reads it again in the next hourly run.
 */
export class WorkersAnalyticsError extends Error {
	constructor(
		message: string,
		/** HTTP status, or null for a network failure or a timeout. */
		readonly status: number | null,
		/** The `cf-ray` response header, when present. */
		readonly requestId: string | null,
	) {
		super(message);
		this.name = "WorkersAnalyticsError";
	}
}

/** The usage of one user Worker in one window, in whole units rounded up from the GraphQL sums. */
export type WorkerScriptUsage = {
	/** Script name in the namespace, for example `app-<projectId>`. The task maps it to a project. */
	scriptName: string;
	/** Worker invocations in the window. */
	requests: number;
	/** Worker CPU time in the window, in microseconds. */
	cpuTimeUs: number;
};

/** Dependencies of `WorkersAnalyticsClient`; `workersAnalyticsClientFromEnv` composes them. */
export type WorkersAnalyticsClientDeps = {
	/** Cloudflare account id, sent as `accountTag`. From `CLOUDFLARE_ACCOUNT_ID`. */
	accountId: string;
	/** Dispatch namespace of the user Workers. From `CLOUDFLARE_W4P_NAMESPACE`. */
	namespace: string;
	/** Bearer token with "Account Analytics: Read". From `CLOUDFLARE_ANALYTICS_TOKEN`. Never logged. */
	token: string;
	/** `globalThis.fetch` in production; the spec passes a scripted fake. */
	fetch: typeof globalThis.fetch;
};

/**
 * The analytics client. It carries no Nest decorators: the Trigger worker
 * composes it by hand. It has no retry: the hourly task run is the retry.
 */
export class WorkersAnalyticsClient {
	constructor(private readonly deps: WorkersAnalyticsClientDeps) {}

	/**
	 * Reads the usage of every user Worker with traffic in the window
	 * (`start` included, `end` excluded). Throws WorkersAnalyticsError on an
	 * answer it cannot trust, so a bad answer never reads as zero usage.
	 */
	async listScriptUsage(window: {
		start: Date;
		end: Date;
	}): Promise<WorkerScriptUsage[]> {
		let response: Response;
		try {
			response = await this.deps.fetch(GRAPHQL_URL, {
				method: "POST",
				headers: {
					authorization: `Bearer ${this.deps.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					query: USAGE_QUERY,
					variables: {
						accountTag: this.deps.accountId,
						namespace: this.deps.namespace,
						start: window.start.toISOString(),
						end: window.end.toISOString(),
					},
				}),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			throw new WorkersAnalyticsError(
				`cloudflare graphql failed: ${getErrorMessage(error)}`,
				null,
				null,
			);
		}
		const requestId = response.headers.get("cf-ray");
		if (!response.ok) {
			// An unread body holds the socket until garbage collection.
			await response.body?.cancel();
			throw new WorkersAnalyticsError(
				`cloudflare graphql answered ${response.status}`,
				response.status,
				requestId,
			);
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			throw new WorkersAnalyticsError(
				`cloudflare graphql returned a body that is not JSON: ${getErrorMessage(error)}`,
				response.status,
				requestId,
			);
		}
		const parsed = workersUsageResponseSchema.safeParse(body);
		if (!parsed.success) {
			throw new WorkersAnalyticsError(
				"cloudflare graphql returned an unexpected body",
				response.status,
				requestId,
			);
		}
		// Any GraphQL error fails the read, also when partial data came with it.
		const errorMessages = (parsed.data.errors ?? []).map(
			(entry) => entry.message,
		);
		if (errorMessages.length > 0) {
			// The first 3 messages name the cause and keep the Sentry line short.
			throw new WorkersAnalyticsError(
				`cloudflare graphql answered errors: ${errorMessages.slice(0, 3).join("; ")}`,
				response.status,
				requestId,
			);
		}
		if (!parsed.data.data) {
			throw new WorkersAnalyticsError(
				"cloudflare graphql answered no data",
				response.status,
				requestId,
			);
		}
		// The filter names one account. Another count means that the token
		// does not see this account, and zero rows would read as zero usage.
		const [account, ...otherAccounts] = parsed.data.data.viewer.accounts;
		if (account === undefined || otherAccounts.length > 0) {
			throw new WorkersAnalyticsError(
				`cloudflare graphql answered ${parsed.data.data.viewer.accounts.length} accounts, expected 1`,
				response.status,
				requestId,
			);
		}
		const rows = account.workersInvocationsAdaptive;
		// LIMIT: 10,000 scripts with traffic per day, one GraphQL page. Upgrade: page with a scriptName cursor.
		if (rows.length >= MAX_ROWS) {
			throw new WorkersAnalyticsError(
				`cloudflare graphql answered a full page of ${rows.length} rows; more scripts can exist`,
				response.status,
				requestId,
			);
		}
		// Whole units keep the BigInt cost math of the task exact. Rounding up
		// never bills less than the usage that Cloudflare counted.
		return rows.map((row) => ({
			cpuTimeUs: Math.ceil(row.sum.cpuTimeUs),
			requests: Math.ceil(row.sum.requests),
			scriptName: row.dimensions.scriptName,
		}));
	}
}

/**
 * Composes the client from the env values, or answers null when
 * `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_W4P_NAMESPACE`, or
 * `CLOUDFLARE_ANALYTICS_TOKEN` is unset. A caller treats null as a meter that bills nothing.
 */
export function workersAnalyticsClientFromEnv(
	source: V2EnvSource,
): WorkersAnalyticsClient | null {
	const accountId = source.CLOUDFLARE_ACCOUNT_ID;
	const namespace = source.CLOUDFLARE_W4P_NAMESPACE;
	const token = source.CLOUDFLARE_ANALYTICS_TOKEN;
	if (
		accountId === undefined ||
		namespace === undefined ||
		token === undefined
	) {
		return null;
	}
	return new WorkersAnalyticsClient({
		accountId,
		fetch: globalThis.fetch,
		namespace,
		token,
	});
}
