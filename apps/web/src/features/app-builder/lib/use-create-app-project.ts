/**
 * The prompt → V2 project flow of the dashboard and the landing hero. Creates the app project,
 * refreshes the credits and the trophies, and opens `/app/$projectId`. Same result shape as
 * the V1 `useCreateProjectWithPrompt`, so the dashboard swaps the two.
 * Calls `useCreateAppProject` and the auth, credits, projects, and trophies features.
 * A pool with no Starter pass opens the insufficient credits dialog before any call.
 * Stores the model pick and the thinking pick for the new project, so its
 * composer shows them.
 * Starts the audio of the turn end sound at the create gesture (turn-end-sound.ts).
 * The Vercel production build gets a flow that never creates.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type {
	BuilderThinking,
	BuilderTurnAction,
	BuilderTurnMode,
	ComposerMetadata,
	UploadAttachmentResponse,
} from "@wandit/contracts";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { promptStash } from "@/features/auth";
import { creditsKeys, useOutOfCredits } from "@/features/credits";
import { isInsufficientCreditsApiError } from "@/features/projects";
import { trophiesKeys } from "@/features/trophies";
import { getApiErrorMessage } from "@/lib/api-client";
import type { AppTypeChoice } from "@/lib/app-type-choice";
import { useTranslation } from "@/lib/i18n";
import { useCreateAppProject } from "../api/app-builder.mutations";
import { toCreateAppProjectBody } from "./create-app-project-body";
import { writeBuilderModel, writeBuilderThinking } from "./helpers";
import { unlockTurnEndSound } from "./turn-end-sound";

/** What the dashboard reads: the same four fields as the V1 hook result. */
export type UseCreateAppProjectWithPromptResult = {
	/** Resolves true when the server kept the project, even if navigation failed. `action` is the @-tag of the prompt box. */
	create: (
		prompt: string,
		composer?: ComposerMetadata,
		attachments?: UploadAttachmentResponse[],
		action?: BuilderTurnAction,
	) => Promise<boolean>;
	isCreating: boolean;
	/** True after a 402, or when the pool needs the Starter pass: the dashboard opens the insufficient credits dialog. */
	insufficientOpen: boolean;
	setInsufficientOpen: (open: boolean) => void;
};

/**
 * `appType` is the app type menu pick of the prompt box. `mode` is
 * its Plan chip: the server starts the first turn with it, before the
 * navigation. The server checks the balance, and it answers 503 for
 * `mobile` when it has no mobile template. Both come back as errors here,
 * so the only precheck is the Starter pass state of the cached balance.
 * `model` is the pick of the model menu for the first turn. Undefined sends none, as from the landing hero: the
 * server default runs. `thinking` is the thinking level of the first turn,
 * from sentThinkingOf. Undefined sends none: the first turn runs "balanced".
 */
function useAppProjectCreateFlow(
	appType: AppTypeChoice,
	mode: BuilderTurnMode,
	model?: string,
	thinking?: BuilderThinking,
): UseCreateAppProjectWithPromptResult {
	const { locale } = useTranslation();
	const createAppProject = useCreateAppProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [insufficientOpen, setInsufficientOpen] = useState(false);
	const { starterPassRequired } = useOutOfCredits();

	const create = useCallback(
		async (
			prompt: string,
			composer?: ComposerMetadata,
			attachments?: UploadAttachmentResponse[],
			action?: BuilderTurnAction,
		) => {
			// The server starts the first turn before the builder page opens. So the
			// create click starts the audio of the turn end sound, as Safari needs.
			unlockTurnEndSound();
			// Product rule: a pool with no Starter pass cannot spend. The stash stays for the next try.
			if (starterPassRequired) {
				setInsufficientOpen(true);
				return false;
			}
			// Claim the post-auth stash so a later dashboard visit cannot create
			// a second project from the same landing-page draft.
			promptStash.consume();

			let created: { projectId: string };
			try {
				created = await createAppProject.mutateAsync(
					toCreateAppProjectBody({
						prompt,
						composer,
						attachments,
						locale,
						appType,
						mode,
						model,
						thinking,
						action,
					}),
				);
			} catch (error) {
				// The cached balance is stale when the server answers 402.
				void queryClient.invalidateQueries({ queryKey: creditsKeys.scope() });
				if (isInsufficientCreditsApiError(error)) {
					setInsufficientOpen(true);
					return false;
				}
				toast.error(getApiErrorMessage(error));
				return false;
			}

			// The first turn reserves credits; the balance shown must follow.
			void queryClient.invalidateQueries({ queryKey: creditsKeys.scope() });
			// The action can unlock a trophy. The read stores it, and the toaster shows it.
			void queryClient.invalidateQueries({ queryKey: trophiesKeys.all });
			// The first turn runs on this model, so the project composer opens on it.
			if (model !== undefined) writeBuilderModel(created.projectId, model);
			if (thinking !== undefined)
				writeBuilderThinking(created.projectId, thinking);
			try {
				await navigate({
					to: "/app/$projectId",
					params: { projectId: created.projectId },
				});
			} catch (error) {
				toast.error(getApiErrorMessage(error));
			}
			// The server kept the project, so a second submit must not make a twin.
			return true;
		},
		[
			appType,
			createAppProject,
			locale,
			mode,
			model,
			thinking,
			navigate,
			queryClient,
			starterPassRequired,
		],
	);

	return {
		create,
		isCreating: createAppProject.isPending,
		insufficientOpen,
		setInsufficientOpen,
	};
}

// The flow of a build without V2. Callers never read it, because useV2BuilderEnabled answers false there.
const NO_APP_PROJECT_CREATE: UseCreateAppProjectWithPromptResult = {
	create: () => Promise.resolve(false),
	isCreating: false,
	insufficientOpen: false,
	setInsufficientOpen: () => undefined,
};

/**
 * The V2 create flow. A build without V2 (the Vercel production build) gets
 * a flow that never creates. The bundler then removes the V2 create code and services.
 */
export const useCreateAppProjectWithPrompt: typeof useAppProjectCreateFlow =
	__V2_BUILDER_IN_BUILD__
		? useAppProjectCreateFlow
		: () => NO_APP_PROJECT_CREATE;
