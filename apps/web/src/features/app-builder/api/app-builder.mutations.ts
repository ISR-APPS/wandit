/**
 * Mutations of the app builder. Most call a service and write the result
 * into the query cache, so the panel that reads the query updates at once.
 * Called by the dashboard create flow, the builder page, the Settings panel,
 * the versions popover, the Expo Go popover, and the asleep note of the preview.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
	CreateAppProjectRequest,
	ProjectChatListResponse,
	UpdateProjectCostCapsRequest,
} from "@wandit/contracts";
import { toast } from "sonner";

import { projectKeys } from "@/features/projects";
import { getApiErrorMessage, isApiClientError } from "@/lib/api-client";
import { appAiKeys } from "./app-ai.queries";
import { appBuilderKeys } from "./app-builder.queries";
import {
	createAppProject,
	createProjectChat,
	getPhonePreviewLink,
	restoreVersion,
	updateCostCaps,
	wakeSandbox,
} from "./app-builder.services";
import { githubKeys } from "./github.queries";

/**
 * Creates a V2 app project from the dashboard prompt. The V1 project grid
 * lists V2 projects too, so its list query refreshes and the new card shows.
 */
export function useCreateAppProject() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: CreateAppProjectRequest) => createAppProject(body),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: projectKeys.lists() });
		},
	});
}

/**
 * Creates an empty conversation in a project, or answers the empty one that
 * exists. Puts it into the conversation list at once, so the page can open
 * it, then loads the list again. A refusal shows the API message as a toast.
 */
export function useCreateProjectChat(projectId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => createProjectChat(projectId),
		onSuccess: ({ chat }) => {
			queryClient.setQueryData<ProjectChatListResponse>(
				appBuilderKeys.chats(projectId),
				(list) =>
					// The API can answer a conversation that the list already holds.
					list === undefined || list.chats.some((row) => row.id === chat.id)
						? list
						: { chats: [chat, ...list.chats] },
			);
			void queryClient.invalidateQueries({
				queryKey: appBuilderKeys.chats(projectId),
			});
		},
		onError: (error) => {
			toast.error(getApiErrorMessage(error));
		},
	});
}

/**
 * Mints a phone link for Expo Go. No cache write: each popover open mints a
 * new link, and the popover reads the answer from the mutation.
 */
export function useMintPhonePreviewLink(projectId: string) {
	return useMutation({
		mutationFn: (expoUsername: string) =>
			getPhonePreviewLink(projectId, expoUsername),
	});
}

/**
 * Wakes the sleeping sandbox from the asleep note of the preview. No cache
 * write and no toast: the preview token poll sees the running sandbox, and
 * the note shows the error under its button.
 */
export function useWakeSandbox(projectId: string) {
	return useMutation({
		mutationFn: () => wakeSandbox(projectId),
	});
}

/**
 * Saves the three spending limits of a project. Writes the stored caps into the
 * cost-caps query; a refusal shows the API message as a toast.
 * It refreshes the AI status, which shows the app AI budget.
 */
export function useUpdateCostCaps(projectId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationKey: [...appBuilderKeys.costCaps(projectId), "update"],
		mutationFn: (body: UpdateProjectCostCapsRequest) =>
			updateCostCaps(projectId, body),
		onSuccess: (caps) => {
			queryClient.setQueryData(appBuilderKeys.costCaps(projectId), caps);
			// The AI panel shows the app AI budget from its own status query.
			void queryClient.invalidateQueries({
				queryKey: appAiKeys.status(projectId),
			});
		},
		onError: (error) => {
			toast.error(getApiErrorMessage(error));
		},
	});
}

/** Inputs of `useRestoreVersion` beyond the project id. `deps` is the spec seam; production omits `restoreVersion`. */
export type RestoreVersionDeps = {
	/** The restore POST. The spec injects a fake through it. */
	restoreVersion?: typeof restoreVersion;
	/** Runs after a restore succeeds, also when the popover already closed. The page reloads the preview with it. */
	onRestored?: () => void;
};

/**
 * Restores one version as a new copy-forward commit. `expectedHeadSha` is
 * the head the user saw; the API compares and swaps on it. Success
 * refreshes the versions list, the project row, the Code view, the theme,
 * and the GitHub status.
 */
export function useRestoreVersion(
	projectId: string,
	deps: RestoreVersionDeps = {},
) {
	const queryClient = useQueryClient();
	const doRestore = deps.restoreVersion ?? restoreVersion;
	return useMutation({
		mutationKey: [...appBuilderKeys.versions(projectId), "restore"],
		mutationFn: ({
			sha,
			expectedHeadSha,
		}: {
			sha: string;
			expectedHeadSha: string;
		}) => doRestore(projectId, sha, { expectedHeadSha }),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: appBuilderKeys.versions(projectId),
			});
			void queryClient.invalidateQueries({
				queryKey: appBuilderKeys.project(projectId),
			});
			// A restore rewrites the worktree, so the Code view tree, the
			// open file, and the theme of the Thème sheet refetch too.
			void queryClient.invalidateQueries({
				queryKey: appBuilderKeys.code(projectId),
			});
			void queryClient.invalidateQueries({
				queryKey: appBuilderKeys.theme(projectId),
			});
			// The restore moves the head. The GitHub Update sends the head of the status, so it refetches.
			void queryClient.invalidateQueries({
				queryKey: githubKeys.status(projectId),
			});
			deps.onRestored?.();
		},
		onError: (error) => {
			if (isApiClientError(error) && error.code === "VERSION_CONFLICT") {
				// The head moved, so the list the user saw is stale.
				void queryClient.invalidateQueries({
					queryKey: appBuilderKeys.versions(projectId),
				});
			}
			toast.error(getApiErrorMessage(error));
		},
	});
}
