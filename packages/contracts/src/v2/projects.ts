/**
 * Shared contract for V2 app projects.
 *
 * A V2 project is an app built inside a sandbox by the HarnessAgent.
 * V1 page projects keep the V1 contracts; this file only adds the fields
 * the app engine needs.
 */
import { z } from "zod";
import { composerMetadataSchema } from "../v1/chats";
import { projectSchema } from "../v1/projects";
import { starterTemplateIdSchema, uuidSchema } from "../v1/shared/primitives";
import { projectEngineSchema } from "../v1/shared/project-engine";
import {
	desktopEngineSchema,
	targetPlatformSchema,
} from "../v1/shared/target-platform";
import {
	builderAttachmentSchema,
	builderMessageMaxLength,
	builderThinkingSchema,
	builderTurnActionSchema,
	builderTurnModeSchema,
	isActionAllowedInMode,
} from "./turns";

// The engine enum moved to the V1 shared folder (WANDIT-175): the V1
// `projectSchema` carries it now. This line keeps earlier V2 imports working.
export {
	type ProjectEngine,
	projectEngineSchema,
	projectEngines,
} from "../v1/shared/project-engine";

// The target platform enum moved to the V1 shared folder (WANDIT-192): the
// V1 `projectSchema` carries it now. This line keeps V2 imports working.
export {
	type DesktopEngine,
	desktopEngineSchema,
	desktopEngines,
	type TargetPlatform,
	targetPlatformSchema,
	targetPlatforms,
} from "../v1/shared/target-platform";

/** Language codes a project stores (D7). The agent reads them as a hint for the app language. */
export const appLanguages = ["ar", "fr", "en"] as const;

/** Runtime validator for an app language. */
export const appLanguageSchema = z.enum(appLanguages);

/** TypeScript app language type. */
export type AppLanguage = z.infer<typeof appLanguageSchema>;

/**
 * Body of `POST /api/v2/projects`. It needs a non-empty prompt, at least one
 * attachment, or a clone_site tag. A clone_site tag needs a build turn of a web project.
 * `desktopEngine` is valid only with the target platform "desktop".
 */
export const createAppProjectRequestSchema = z
	.object({
		prompt: z.string().max(builderMessageMaxLength),
		composer: composerMetadataSchema.optional(),
		attachments: z.array(builderAttachmentSchema).max(6).optional(),
		targetPlatform: targetPlatformSchema.default("web"),
		// Native shell of a desktop app. Absent on a desktop create: the server
		// stores "tauri". The engine never changes after the create.
		desktopEngine: desktopEngineSchema.optional(),
		// 1 to 3 UI locales (D7). The agent reads them as a hint for the app language only.
		languages: z.array(appLanguageSchema).min(1).max(3),
		// The mode of the first turn: the Plan toggle of the prompt box. Absent: `build`.
		mode: builderTurnModeSchema.optional(),
		// The model of the first turn, same rule as `model` of the create-turn
		// body. The session row stores it. Absent: V2_DEFAULT_MODEL for a paid
		// owner, else STANDARD_MODEL_IDS[0].
		model: z.string().min(1).optional(),
		// The thinking level of the first turn, same rule as `thinking` of the
		// create-turn body. Absent: "balanced".
		thinking: builderThinkingSchema.optional(),
		// The @-tag of the sources menu for the first turn. Absent: no forced action.
		action: builderTurnActionSchema.optional(),
	})
	.refine(
		(body) =>
			body.prompt.trim().length > 0 ||
			(body.attachments?.length ?? 0) > 0 ||
			// A clone tag carries its own request: the URL.
			body.action?.kind === "clone_site",
		{
			message: "prompt, an attachment, or a clone tag is required",
			path: ["prompt"],
		},
	)
	// `capture_site` exists only in a build turn of a web project.
	.refine(
		(body) =>
			isActionAllowedInMode(body.action, body.mode) &&
			(body.action?.kind !== "clone_site" || body.targetPlatform === "web"),
		{
			message: "clone_site needs a build turn of a web project",
			path: ["action"],
		},
	)
	// Only a desktop project has a native shell, so only it can select an engine.
	.refine(
		(body) =>
			body.desktopEngine === undefined || body.targetPlatform === "desktop",
		{
			message: "desktopEngine is only valid for a desktop project",
			path: ["desktopEngine"],
		},
	);

/** TypeScript create-app-project body. */
export type CreateAppProjectRequest = z.infer<
	typeof createAppProjectRequestSchema
>;

/**
 * Answer of `POST /api/v2/projects`: the ids the web app needs to open the
 * workspace and follow the first turn.
 */
export const createAppProjectResponseSchema = z.object({
	projectId: uuidSchema,
	chatId: uuidSchema,
	// Id of the first builder turn. Null when the turn could not start; the
	// web app sends the first message again through POST .../turns.
	turnId: uuidSchema.nullable(),
});

/** TypeScript create-app-project response. */
export type CreateAppProjectResponse = z.infer<
	typeof createAppProjectResponseSchema
>;

/**
 * Body of `POST /api/v2/projects/from-starter-template`. The schema checks
 * only the format of the id. The API answers 404 STARTER_TEMPLATE_NOT_FOUND
 * for an id that the catalog does not hold. The answer is
 * `createAppProjectResponseSchema` with `turnId: null`: no turn runs.
 */
export const createAppProjectFromStarterTemplateRequestSchema = z.object({
	starterTemplateId: starterTemplateIdSchema,
	// UI language of the user. It selects the tagline in the first chat message.
	locale: appLanguageSchema,
	// Name the user typed in the "Use this template" dialog. Absent: the API uses the name of the starter template.
	// The limits are the ones of the project rename (updateProjectBodySchema).
	name: z.string().trim().min(1).max(120).optional(),
});

/** TypeScript create-from-starter-template body. */
export type CreateAppProjectFromStarterTemplateRequest = z.infer<
	typeof createAppProjectFromStarterTemplateRequestSchema
>;

/**
 * A V2 project row over the API: the V1 project fields plus the app-engine
 * fields. `framework`/`templateVersion` name the template the sandbox
 * boots from; null until the create flow assigns them.
 */
export const appProjectSchema = projectSchema.extend({
	engine: projectEngineSchema,
	targetPlatform: targetPlatformSchema.nullable(),
	// Native shell of a desktop app. Null on a non-desktop project. Null on an
	// old desktop project means "tauri". The default keeps an older API answer valid.
	desktopEngine: desktopEngineSchema.nullable().default(null),
	// Template archive prefix: "web-app" or "mobile-app". The sandbox boots
	// from `templates/<framework>-<semver>.tar.gz`.
	framework: z.string().nullable(),
	// Version of the template the project was created from.
	templateVersion: z.string().nullable(),
	languages: z.array(appLanguageSchema),
	// Id of the starter template the project started from. Null for a project
	// from a prompt, and after the host could not apply the starter template.
	starterTemplateId: z.string().nullable(),
	// True when one version changed a file other than src/styles/theme.json.
	// False while the project holds only the template, so the web preview
	// shows no app yet. A theme alone does not make the template an app.
	hasCodeChanges: z.boolean(),
	// Count of saved versions: the `app_commits` rows of the project.
	versionNumber: z.int().nonnegative(),
	// Versions saved after the commit of the live app. Every version when
	// nothing is live. The publish popover shows it.
	unpublishedChanges: z.int().nonnegative(),
});

/** TypeScript V2 app project type. */
export type AppProject = z.infer<typeof appProjectSchema>;
