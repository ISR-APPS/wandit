/**
 * TanStack Query options and keys of the app builder. queryFn delegates to
 * app-builder.services.ts, or to theme.services.ts for the theme. The route
 * loader calls `ensureQueryData` with the same options, so components read
 * with `useSuspenseQuery` and never see a loading state for the project.
 */

import {
	infiniteQueryOptions,
	queryOptions,
	skipToken,
} from "@tanstack/react-query";

import type { apiClient } from "@/lib/api-client";

import {
	type getActiveTurnState,
	getAppProject,
	getBuilderModels,
	getChatCost,
	getCodeFile,
	getCodeSnapshot,
	getCostCaps,
	getTurnEstimate,
	getVersionDiff,
	listChatHistory,
	listProjectChats,
	listVersions,
} from "./app-builder.services";
import type { AppProject, CodeSnapshot } from "./dto";

/** Query keys of the app builder. Every key starts with `app-builder`, so one prefix matches them all. */
export const appBuilderKeys = {
	all: ["app-builder"] as const,
	project: (projectId: string) =>
		[...appBuilderKeys.all, "project", projectId] as const,
	turnEstimate: (projectId: string) =>
		[...appBuilderKeys.all, "turn-estimate", projectId] as const,
	chats: (projectId: string) =>
		[...appBuilderKeys.all, "chats", projectId] as const,
	chatHistory: (projectId: string, chatId: string | undefined) =>
		[...appBuilderKeys.all, "chat-history", projectId, chatId] as const,
	code: (projectId: string) =>
		[...appBuilderKeys.all, "code", projectId] as const,
	codeFile: (projectId: string, path: string) =>
		[...appBuilderKeys.all, "code", projectId, path] as const,
	costCaps: (projectId: string) =>
		[...appBuilderKeys.all, "cost-caps", projectId] as const,
	versions: (projectId: string) =>
		[...appBuilderKeys.all, "versions", projectId] as const,
	// A sibling of `versions`, not a child: a list refresh must not refetch the immutable diffs.
	versionDiff: (projectId: string, sha: string) =>
		[...appBuilderKeys.all, "version-diff", projectId, sha] as const,
	models: () => [...appBuilderKeys.all, "models"] as const,
	chatCost: (projectId: string, chatId: string | undefined) =>
		[...appBuilderKeys.all, "chat-cost", projectId, chatId] as const,
	theme: (projectId: string) =>
		[...appBuilderKeys.all, "theme", projectId] as const,
	activeTurnState: (projectId: string) =>
		[...appBuilderKeys.all, "active-turn-state", projectId] as const,
};

/** 5 s. A turn or a commit of another client shows within one poll. */
const ACTIVE_TURN_POLL_MS = 5_000;

/**
 * The running turn, the busy conversation, and the `main` head of a project.
 * use-builder-chat.ts polls it while its chat streams nothing, and follows
 * what another client starts. `getState` is the test seam of BuilderChatDeps.
 */
export const activeTurnStateQuery = (
	projectId: string,
	getState: typeof getActiveTurnState,
) =>
	queryOptions({
		queryKey: appBuilderKeys.activeTurnState(projectId),
		queryFn: () => getState(projectId),
		// The poll stops while the chat streams and while a conversation loads.
		// Its last answer is old when it starts again, so it asks at once.
		staleTime: 0,
		// The server pushes no project event, so the page asks. A hidden tab
		// does not ask: `refetchIntervalInBackground` stays false.
		// LIMIT: one poll per open builder tab every 5 s. Upgrade: a project event stream over Redis pub/sub and SSE.
		refetchInterval: ACTIVE_TURN_POLL_MS,
	});

/**
 * The saved theme.json of a web project, for the Thème button and sheet. A turn end and a restore
 * mark it stale, because both can change the file. The queryFn imports the services on demand:
 * they pull the 177 KB look catalog, which must stay out of the builder chunk.
 */
export const appThemeQuery = (projectId: string) =>
	queryOptions({
		queryKey: appBuilderKeys.theme(projectId),
		queryFn: async () => {
			const { getAppTheme } = await import("./theme.services");
			return getAppTheme(projectId);
		},
	});

/** The models of the model menu, with their prices, and the deploy default. */
export const builderModelsQuery = () =>
	queryOptions({
		queryKey: appBuilderKeys.models(),
		queryFn: getBuilderModels,
		// Ops can turn a model off in the admin app (v2DisabledModels). The server caches it 30 s, so 60 s is enough.
		staleTime: 60_000,
	});

/**
 * The full cost of one chat, to compare models. It waits while `chatId` is
 * undefined, as during the chat id lookup. A turn end marks it stale in
 * use-builder-chat.ts, so the line shows the new total.
 */
export const chatCostQuery = (projectId: string, chatId: string | undefined) =>
	queryOptions({
		queryKey: appBuilderKeys.chatCost(projectId, chatId),
		queryFn:
			chatId === undefined ? skipToken : () => getChatCost(projectId, chatId),
	});

/** 3 s. The host applies a starter template in up to about 60 s, so the builder sees the end soon after it. */
const STARTER_TEMPLATE_POLL_MS = 3_000;

/**
 * True while the host applies the starter template of a project. The
 * project then has a starter template id and no version yet. The apply step
 * ends with the first version, or the API clears the id after a failure.
 * The page shows the "Setting up your template" screen and locks the composer.
 */
export function isStarterTemplateApplying(
	project: Pick<AppProject, "starterTemplateId" | "hasCodeChanges">,
): boolean {
	return project.starterTemplateId !== null && !project.hasCodeChanges;
}

/**
 * null data means the project does not exist. The query polls while the host
 * applies a starter template: no turn runs then, so no turn end refetches it.
 */
export const appProjectQuery = (projectId: string) =>
	queryOptions({
		queryKey: appBuilderKeys.project(projectId),
		queryFn: () => getAppProject(projectId),
		// The server pushes no event when the apply step ends, so the page asks.
		// The API clears the id after the last failed attempt. For a lost run, the
		// project read of this poll clears it 35 minutes after the create. So the poll always ends.
		refetchInterval: ({ state }) =>
			state.data && isStarterTemplateApplying(state.data)
				? STARTER_TEMPLATE_POLL_MS
				: false,
	});

/**
 * The cost of the next turn and the payer state, before send. A turn end and a
 * 402 change it, so use-builder-chat.ts marks it stale.
 */
export const turnEstimateQuery = (projectId: string) =>
	queryOptions({
		queryKey: appBuilderKeys.turnEstimate(projectId),
		queryFn: () => getTurnEstimate(projectId),
		// The payer state locks the composer. Another person can add credits to
		// the paying pool, so a focus refetch lifts the lock (the app default is false).
		refetchOnWindowFocus: true,
	});

/**
 * The conversations of a project, the most recent activity first. The page
 * picks the open conversation from it, and the chat header lists it. A turn
 * start and a turn end mark it stale in use-builder-chat.ts.
 */
export const projectChatsQuery = (projectId: string) =>
	queryOptions({
		queryKey: appBuilderKeys.chats(projectId),
		queryFn: () => listProjectChats(projectId),
	});

/**
 * The stored chat of one conversation, page by page. The first page holds
 * the newest messages; `fetchNextPage` adds the next older page. It waits
 * while `chatId` is undefined, as during the load of the conversation list.
 */
export const chatHistoryQuery = (
	projectId: string,
	chatId: string | undefined,
) =>
	infiniteQueryOptions({
		queryKey: appBuilderKeys.chatHistory(projectId, chatId),
		queryFn:
			chatId === undefined
				? skipToken
				: ({ pageParam }) => listChatHistory(projectId, chatId, pageParam),
		// The live chat holds turns that a cached page lacks. With no cache
		// time, a conversation that opens again loads its stored chat again.
		// LIMIT: each switch loads the history again, and the thread is empty during the load. Upgrade: show the cached page, then reseed the chat from the fresh page.
		gcTime: 0,
		// SAFETY: a widening only. TanStack reads the cursor type from this
		// value, and the later cursors are the strings of `nextCursor`.
		initialPageParam: null as string | null,
		// null means the oldest page, and TanStack then stops.
		getNextPageParam: (lastPage) => lastPage.nextCursor,
	});

/**
 * 30 min, a long session. The snapshot and the prefetched files stay in the
 * cache that long. Then a later open of the code screen shows no skeleton.
 */
const CODE_GC_TIME_MS = 30 * 60 * 1000;

/**
 * The tree of the last saved (committed) version. Only a project with no
 * saved version reads the running sandbox. null data means that project
 * has no running sandbox either; the Code view waits for a turn.
 * The answer also puts each prefetched file into its `codeFile` entry, so
 * a click on that file shows it with no request. `get` is the test seam.
 */
export const codeSnapshotQuery = (
	projectId: string,
	get?: typeof apiClient.get,
) =>
	queryOptions({
		queryKey: appBuilderKeys.code(projectId),
		// No staleTime here, so the 30 s default of lib/query-client.ts applies.
		// The server sends an ETag, so a refetch is a cheap 304.
		// more-view.tsx refetches at each open of the code screen. Then the tree
		// and the prefetched files of a head that another client moved show.
		// LIMIT: a cached file that the snapshot does not prefetch stays old after another client moves the head. Upgrade: invalidate the code(projectId) prefix at each open.
		gcTime: CODE_GC_TIME_MS,
		// The signal matters: a turn end cancels a running fetch, and an old
		// answer that still arrived would write old text over new text.
		queryFn: async ({ client, signal }) => {
			const answer = await getCodeSnapshot(projectId, signal, get);
			if (answer === null) return null;
			for (const file of answer.files) {
				const queryKey = appBuilderKeys.codeFile(projectId, file.path);
				// setQueryData alone builds the entry with the default 5 min
				// gcTime; an unopened prefetched file must stay for 30 min.
				client
					.getQueryCache()
					.build(client, { queryKey, gcTime: CODE_GC_TIME_MS });
				client.setQueryData(queryKey, file);
			}
			return answer.snapshot;
		},
	});

/** 3 s. A new sandbox boots from the template snapshot in about 4 s. */
const CODE_SETUP_POLL_MS = 3_000;

/**
 * The poll delay of the code snapshot. It polls only while a turn runs and
 * no sandbox answered yet, so the files show before the turn ends. A hidden
 * code screen does not poll; the refetch at the turn end still runs.
 */
export function codeSnapshotPollMs(
	snapshot: CodeSnapshot | null | undefined,
	isTurnRunning: boolean,
	/** True while the code screen is on screen, from CodeView. */
	isActive: boolean,
): number | false {
	// The server pushes no event when the sandbox starts, so the view asks.
	return isActive && isTurnRunning && snapshot === null
		? CODE_SETUP_POLL_MS
		: false;
}

/**
 * One file of the project. Its key is a child of `code(projectId)`, so one
 * invalidation of that key refetches the tree and the open file.
 */
export const codeFileQuery = (projectId: string, path: string) =>
	queryOptions({
		queryKey: appBuilderKeys.codeFile(projectId, path),
		queryFn: ({ signal }) => getCodeFile(projectId, path, signal),
		// Only a turn end or a restore changes a file, and both invalidate
		// the `code(projectId)` prefix. Until then the cached text is right,
		// except for the LIMIT of codeSnapshotQuery.
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: CODE_GC_TIME_MS,
	});

/**
 * The spending limits of a project, in centi-credits. Settings reads it only
 * for a workspace owner or admin: the API refuses a member with 403.
 */
export const projectCostCapsQuery = (projectId: string) =>
	queryOptions({
		queryKey: appBuilderKeys.costCaps(projectId),
		queryFn: () => getCostCaps(projectId),
	});

/**
 * The version list of a project, one page of 50 per fetch, newest first.
 * The popover asks for the next page with "Load more"; null ends the list.
 */
export const appVersionsQuery = (projectId: string) =>
	infiniteQueryOptions({
		queryKey: appBuilderKeys.versions(projectId),
		queryFn: ({ pageParam }) => listVersions(projectId, pageParam),
		// SAFETY: widens the literal null to the cursor type; the first page has no cursor.
		initialPageParam: null as string | null,
		getNextPageParam: (lastPage) => lastPage.nextCursor,
	});

/** The stored `git show` patch of one commit. */
export const versionDiffQuery = (projectId: string, sha: string) =>
	queryOptions({
		queryKey: appBuilderKeys.versionDiff(projectId, sha),
		queryFn: () => getVersionDiff(projectId, sha),
		// A commit's patch never changes, so the answer stays fresh forever.
		staleTime: Number.POSITIVE_INFINITY,
	});
