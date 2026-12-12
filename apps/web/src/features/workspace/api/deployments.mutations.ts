// TanStack Query mutations for publishing. Every lifecycle action refreshes
// the deployment snapshot, the publish history, the version list (isLive
// flags) and the projects caches (dashboard badge derives from deployments).
// A publish and a rollback also refresh the trophies. An unpublish does not.

import {
	type QueryClient,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";

import { projectKeys } from "@/features/projects";
import { trophiesKeys } from "@/features/trophies";
import type { DeploymentCurrent } from "./deployments.dto";
import { deploymentKeys } from "./deployments.queries";
import {
	publishDeployment,
	rollbackDeployment,
	unpublishDeployment,
} from "./deployments.services";
import { pageKeys } from "./pages.queries";

/** Publishes a V1 page. The server adds one deployment row, and the trophy facts count it. */
export function usePublishDeployment(projectId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: { slug?: string; versionId?: string }) =>
			publishDeployment(projectId, body),
		onSuccess: ({ current }) => {
			applyDeploymentCurrent(queryClient, projectId, current);
			// The action can unlock a trophy. The read stores it, and the toaster shows it.
			void queryClient.invalidateQueries({ queryKey: trophiesKeys.all });
		},
	});
}

export function useUnpublishDeployment(projectId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => unpublishDeployment(projectId),
		onSuccess: (current) => {
			applyDeploymentCurrent(queryClient, projectId, current);
		},
	});
}

/** Publishes an older deployment again. The server runs the publish pipeline, so it adds one deployment row too. */
export function useRollbackDeployment(projectId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: { deploymentId: string }) =>
			rollbackDeployment(projectId, body),
		onSuccess: ({ current }) => {
			applyDeploymentCurrent(queryClient, projectId, current);
			// The action can unlock a trophy. The read stores it, and the toaster shows it.
			void queryClient.invalidateQueries({ queryKey: trophiesKeys.all });
		},
	});
}

export function applyDeploymentCurrent(
	queryClient: QueryClient,
	projectId: string,
	current: DeploymentCurrent,
) {
	queryClient.setQueryData(deploymentKeys.current(projectId), current);
	void queryClient.invalidateQueries({
		queryKey: deploymentKeys.current(projectId),
	});
	void queryClient.invalidateQueries({
		queryKey: deploymentKeys.slugs(projectId),
	});
	void queryClient.invalidateQueries({
		queryKey: deploymentKeys.list(projectId),
	});
	void queryClient.invalidateQueries({
		queryKey: pageKeys.versions(projectId),
	});
	// Dashboard status/publishedSlug are derived server-side from deployments.
	void queryClient.invalidateQueries({ queryKey: projectKeys.lists() });
	void queryClient.invalidateQueries({
		queryKey: projectKeys.detail(projectId),
	});
}
