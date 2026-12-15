/**
 * Builds the body of `POST /api/v2/projects` from the dashboard prompt box.
 * `useCreateAppProjectWithPrompt` calls it. No React and no network here.
 */

import type {
	AppLanguage,
	BuilderThinking,
	BuilderTurnAction,
	BuilderTurnMode,
	ComposerMetadata,
	CreateAppProjectRequest,
	UploadAttachmentResponse,
} from "@wandit/contracts";
import { type AppTypeChoice, toAppTypeTarget } from "@/lib/app-type-choice";

/** Inputs of one create: the prompt box output, the UI locale, and the dashboard picks. */
export type CreateAppProjectInput = {
	prompt: string;
	/** Mode, output, and options the prompt box reports with the prompt. */
	composer: ComposerMetadata | undefined;
	/** Files the prompt box uploaded to R2 before the submit. */
	attachments: UploadAttachmentResponse[] | undefined;
	/** UI locale of the user. The agent gets it as a hint for the app language only. */
	locale: AppLanguage;
	/** The app type menu pick. It sets the target platform and, for "desktop", the Electron desktop engine. */
	appType: AppTypeChoice;
	/** The Plan chip: `plan` makes the first turn interview the user and plan; `build` builds at once. */
	mode: BuilderTurnMode;
	/** Model id of the first turn, from the model menu. Absent: the server picks V2_DEFAULT_MODEL for a paid owner, else STANDARD_MODEL_IDS[0]. */
	model?: string;
	/** Thinking level of the first turn, from sentThinkingOf. Absent runs "balanced". */
	thinking?: BuilderThinking;
	/** The @-tag of the sources menu for the first turn. Absent: no forced action. */
	action?: BuilderTurnAction;
};

/**
 * Maps the uploaded assets to `FileRef`s and sends the UI locale as the app
 * language hint. An empty attachment list is left out, like the V1 create.
 * `desktopEngine` is set to "electron" for the app type "desktop".
 */
export function toCreateAppProjectBody(
	input: CreateAppProjectInput,
): CreateAppProjectRequest {
	return {
		prompt: input.prompt,
		composer: input.composer,
		attachments: input.attachments?.length
			? input.attachments.map((attachment) => ({
					url: attachment.url,
					mediaType: attachment.mediaType,
					filename: attachment.filename,
				}))
			: undefined,
		...toAppTypeTarget(input.appType),
		languages: [input.locale],
		mode: input.mode,
		model: input.model,
		thinking: input.thinking,
		action: input.action,
	};
}
