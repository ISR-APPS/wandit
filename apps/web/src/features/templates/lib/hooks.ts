/**
 * State of the "Use this template" dialog of the detail page. The user names
 * the project, the hook creates it from the starter template, follows the
 * copy of the files, and then opens the builder at `/app/$projectId`.
 * Called by pages/template-detail-page.tsx; components/use-template-dialog.tsx
 * reads the result. Calls the create mutation and the project read of the
 * app-builder feature. Also calls the stage rule of lib/helpers.ts, the router,
 * and the 402 check of the projects feature.
 */

import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { appProjectQuery } from "@/features/app-builder";
import { isInsufficientCreditsApiError } from "@/features/projects";
import { getApiErrorMessage } from "@/lib/api-client";
import { useTranslation } from "@/lib/i18n";
import type { CreateAppProjectResponse } from "../api/dto";
import { useCreateProjectFromStarterTemplate } from "../api/starter-templates.mutations";
import {
	type StarterTemplateStartStage,
	starterTemplateStartStageOf,
} from "./helpers";

/** What the detail page and the dialog read from `useStarterTemplateStart`. */
export type StarterTemplateStart = {
	/** Where the flow is. `starterTemplateStartStageOf` in lib/helpers.ts gives it. The dialog shows the form or the steps from it. */
	stage: StarterTemplateStartStage;
	/** True while the "Use this template" dialog shows. The button of the detail page opens it. */
	isDialogOpen: boolean;
	/** Opens or closes the dialog. A close after the submit does nothing: the project is on its way. */
	setDialogOpen: (open: boolean) => void;
	/** Creates the project with this name. The dialog trims it first. A call outside the `form` stage does nothing. */
	submit: (name: string) => void;
	/** Message of the last failed create, except a 402. The form shows it. Null before a failure. */
	createError: string | null;
	/** Opens the builder of the new project at once. Does nothing before the create answers. */
	openProject: () => void;
	/** True after a 402: the page opens the insufficient credits dialog. */
	insufficientOpen: boolean;
	setInsufficientOpen: (open: boolean) => void;
};

/**
 * The create sends the UI language, so the first chat message shows the
 * tagline in that language. The API checks the balance: a 402 closes this
 * dialog and opens the credits dialog. Every other create error goes back to
 * the form. A navigation error shows as a toast; the dialog keeps its open buttons.
 */
export function useStarterTemplateStart(
	/** Catalog id of the starter template of the page. */
	starterTemplateId: string,
): StarterTemplateStart {
	const { locale } = useTranslation();
	const createProject = useCreateProjectFromStarterTemplate();
	const navigate = useNavigate();
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [insufficientOpen, setInsufficientOpen] = useState(false);
	// True from the submit until the create fails. A second submit in this time would make a second project.
	const [isCreating, setIsCreating] = useState(false);
	const [createError, setCreateError] = useState<string | null>(null);
	// Id of the new project. Once set, the flow never goes back to the form.
	const [projectId, setProjectId] = useState<string | null>(null);
	// The query polls every 3 s while the copy runs. The builder reads the same cache entry after the navigation.
	const projectQuery = useQuery({
		...appProjectQuery(projectId ?? ""),
		// No project exists before the create answers.
		enabled: projectId !== null,
	});
	const stage = starterTemplateStartStageOf({
		projectId,
		isCreating,
		project: projectQuery.data,
	});

	const openProject = useCallback(() => {
		if (projectId === null) return;
		void navigate({ to: "/app/$projectId", params: { projectId } }).catch(
			(error: unknown) => {
				// The server kept the project. The dialog stays locked, so a second submit cannot make a twin.
				toast.error(getApiErrorMessage(error));
			},
		);
	}, [navigate, projectId]);

	// The copy is done, so the builder opens on the finished template with no wait screen.
	useEffect(() => {
		if (stage === "copied") openProject();
	}, [stage, openProject]);

	const setDialogOpen = (open: boolean) => {
		// The dialog locks from the submit on: Escape and a click outside do nothing then.
		if (!open && stage !== "form") return;
		if (open) setCreateError(null);
		setIsDialogOpen(open);
	};

	const submit = async (name: string) => {
		if (stage !== "form") return;
		setIsCreating(true);
		setCreateError(null);
		let created: CreateAppProjectResponse;
		try {
			created = await createProject.mutateAsync({
				starterTemplateId,
				locale,
				name,
			});
		} catch (error) {
			setIsCreating(false);
			if (isInsufficientCreditsApiError(error)) {
				setIsDialogOpen(false);
				setInsufficientOpen(true);
				return;
			}
			setCreateError(getApiErrorMessage(error));
			return;
		}
		setProjectId(created.projectId);
	};

	return {
		stage,
		isDialogOpen,
		setDialogOpen,
		submit: (name) => void submit(name),
		createError,
		openProject,
		insufficientOpen,
		setInsufficientOpen,
	};
}
