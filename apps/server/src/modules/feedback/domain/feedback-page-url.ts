/**
 * Parses the project id from a feedback submission URL.
 * `FeedbackService.create` calls this to link reports from V1 and V2 workspaces.
 * Uses `@wandit/contracts` UUID validation with no I/O.
 */
import { uuidSchema } from "@wandit/contracts";

// Match both V1 workspace (`/p/<id>`) and V2 app-builder (`/app/<id>`) routes.
const WORKSPACE_PROJECT_PATH = /^\/(?:p|app)\/([0-9a-f-]{36})(?:\/|$)/;

/** Extracts the optional project id from a V1 workspace or V2 app-builder URL. */
export function projectIdFromPageUrl(pageUrl: string): string | null {
	let parsed: URL;

	try {
		parsed = new URL(pageUrl);
	} catch {
		return null;
	}

	const projectId = WORKSPACE_PROJECT_PATH.exec(parsed.pathname)?.[1];

	return projectId && uuidSchema.safeParse(projectId).success
		? projectId
		: null;
}
