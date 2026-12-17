/**
 * TanStack Query keys and options of the web app publish status and subdomain
 * availability check (WANDIT-178). Each queryFn delegates to publish.services.ts.
 * Read by publish-popover.tsx and by the builder page, and written by
 * publish.mutations.ts. The status query polls while a publish runs and
 * refreshes the project and trophies when one ends.
 */

import { queryOptions } from "@tanstack/react-query";
import {
	type AppBuildStatus,
	type AppPublishStatus,
	liveAppBuildStatuses,
} from "@wandit/contracts";

import { trophiesKeys } from "@/features/trophies";
import type { apiClient } from "@/lib/api-client";
import { appBuilderKeys } from "./app-builder.queries";
import {
	getAppPublishStatus,
	getAppSlugAvailability,
} from "./publish.services";

/** Keys of the publish status and slug availability checks, under `appBuilderKeys.all`. */
export const appPublishKeys = {
	status: (projectId: string) =>
		[...appBuilderKeys.all, "publish", projectId] as const,
	slug: (projectId: string, slug: string) =>
		[...appBuilderKeys.all, "publish", projectId, "slug", slug] as const,
};

/** 5 s between two reads while a publish runs. A build takes about one minute. */
const PUBLISH_POLL_MS = 5_000;

/** 2 s cache window avoids duplicate checks while the user edits a subdomain. */
const SLUG_AVAILABILITY_STALE_MS = 2_000;

/** The statuses of a publish that has not ended, from the contract. The popover reads it too. */
export const LIVE_PUBLISH_STATUSES: ReadonlySet<AppBuildStatus> = new Set(
	liveAppBuildStatuses,
);

/** True while the newest attempt of `status` has not ended. */
export function isPublishRunning(
	status: AppPublishStatus | undefined,
): boolean {
	const latest = status?.latestBuild;
	return latest ? LIVE_PUBLISH_STATUSES.has(latest.status) : false;
}

/**
 * The publish status of one project. The builder page reads it for a web
 * project, and the publish popover body and the Domains panel read it too.
 * So the poll runs until the publish ends, also with both closed. `get` is
 * the test seam.
 */
export const appPublishQuery = (
	projectId: string,
	get?: typeof apiClient.get,
) =>
	queryOptions({
		queryKey: appPublishKeys.status(projectId),
		queryFn: async ({ client, queryKey }) => {
			const cached = client.getQueryData<AppPublishStatus>(queryKey);
			const status = await getAppPublishStatus(projectId, get);
			// A publish that ends changes the live commit, so the "changes"
			// count of the project answer is stale. No other surface refreshes it.
			if (isPublishRunning(cached) && !isPublishRunning(status)) {
				void client.invalidateQueries({
					queryKey: appBuilderKeys.project(projectId),
				});
				// The action can unlock a trophy. The read stores it, and the toaster shows it.
				void client.invalidateQueries({ queryKey: trophiesKeys.all });
			}
			return status;
		},
		// The server pushes no event when a publish ends, so the status polls until it does.
		refetchInterval: (query) =>
			isPublishRunning(query.state.data) ? PUBLISH_POLL_MS : false,
	});

/**
 * Checks whether this project can use `slug` as its subdomain prefix.
 * The popover enables it only for a valid, changed, debounced slug. `get` is the test seam.
 */
export const appSlugAvailabilityQuery = (
	projectId: string,
	slug: string,
	get?: typeof apiClient.get,
) =>
	queryOptions({
		queryKey: appPublishKeys.slug(projectId, slug),
		queryFn: () => getAppSlugAvailability(projectId, slug, get),
		staleTime: SLUG_AVAILABILITY_STALE_MS,
	});
