/**
 * Settings panel of the More view: the project name and its read-only facts
 * (URL, type, app languages, template version), a link to the Secrets panel,
 * the spending limits, Transfer and Move (ownership-section.tsx), and the
 * delete zone. Rendered by components/more/more-view.tsx inside PanelShell,
 * which draws the title. Renames and deletes through the projects feature
 * (V1 PATCH and DELETE), and reads and saves the caps through
 * projectCostCapsQuery and useUpdateCostCaps. Each action follows
 * `project.access.role`; an older API without access keeps the workspace role rule.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ProjectCostCaps } from "@wandit/contracts";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@wandit/ui/components/alert-dialog";
import { Button } from "@wandit/ui/components/button";
import {
	Field,
	FieldDescription,
	FieldLabel,
} from "@wandit/ui/components/field";
import { Input } from "@wandit/ui/components/input";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupInput,
	InputGroupText,
} from "@wandit/ui/components/input-group";
import { Skeleton } from "@wandit/ui/components/skeleton";
import { cn } from "@wandit/ui/lib/utils";
import { useId, useState } from "react";
import { toast } from "sonner";

import { hasProjectRole } from "@/features/project-sharing";
import {
	PROJECT_NAME_MAX_LENGTH,
	useDeleteProject,
	useRenameProject,
} from "@/features/projects";
import { useWorkspace } from "@/features/workspaces";
import { getApiErrorMessage } from "@/lib/api-client";
import { formatNumber, useTranslation } from "@/lib/i18n";
import { useUpdateCostCaps } from "../../api/app-builder.mutations";
import {
	appBuilderKeys,
	projectCostCapsQuery,
} from "../../api/app-builder.queries";
import type { AppProject } from "../../api/dto";
import { CLOUD_EMPTY_CELL } from "../../lib/constants";
import { costCapToDraft, toCostCapsBody } from "../../lib/helpers";
import { OwnershipSection } from "./ownership-section";
import {
	PANEL_CARD_CLASS,
	PANEL_CARD_ROW_CLASS,
	PANEL_CARD_TITLE_CLASS,
	PANEL_FIELD_LABEL_CLASS,
	PANEL_HINT_CLASS,
	PANEL_INPUT_CLASS,
	PANEL_PRIMARY_BUTTON_CLASS,
	PANEL_SECONDARY_BUTTON_CLASS,
	PanelChip,
} from "./panel-shell";

export type SettingsPanelProps = {
	/** The project the page reads from appProjectQuery. Its fields fill the form. */
	project: AppProject;
	/** Opens the Secrets panel of the Backend group. undefined while the Backend group is hidden, so the link does not show. */
	onOpenSecrets: (() => void) | undefined;
};

/**
 * Pill frame of a field with an addon: a cap field, and the read-only project URL with a tint.
 * The focus ring and the red invalid border are those of the kit group.
 */
const INPUT_GROUP_CLASS =
	"h-9 rounded-full border-night/[0.12] bg-white shadow-none dark:border-white/[0.12] dark:bg-white/[0.04]";

/** A team admin can manage the shared pool. Only its owner can set limits for a personal project. */
export function canManageCaps(
	access: AppProject["access"],
	actorCanManageWorkspace: boolean,
) {
	// Older servers omit project access. Only those responses use the workspace role.
	if (access === undefined) return actorCanManageWorkspace;
	return hasProjectRole(
		access,
		access.workspace.kind === "team" ? "admin" : "owner",
	);
}

/** Project settings share the AI spending fields with the More view. */
export function SettingsPanel({ project, onOpenSecrets }: SettingsPanelProps) {
	const { t } = useTranslation();
	const { actorCanManageWorkspace } = useWorkspace();
	const { access } = project;
	const canEditLimits = canManageCaps(access, actorCanManageWorkspace);
	const canDelete =
		access === undefined
			? actorCanManageWorkspace
			: hasProjectRole(access, "owner");

	return (
		<>
			<ProjectSection
				project={project}
				canRename={hasProjectRole(access, "editor")}
			/>
			{onOpenSecrets ? (
				<section
					className={cn(
						PANEL_CARD_CLASS,
						"flex flex-wrap items-center justify-between gap-4 p-5",
					)}
				>
					<div className="min-w-0">
						<h2 className={PANEL_CARD_TITLE_CLASS}>
							{t("appBuilder.settings.secretsTitle")}
						</h2>
						<p className={PANEL_HINT_CLASS}>
							{t("appBuilder.settings.secretsHelp")}
						</p>
					</div>
					<Button
						variant="outline"
						size="sm"
						className={PANEL_SECONDARY_BUTTON_CLASS}
						onClick={onOpenSecrets}
					>
						{t("appBuilder.settings.openSecrets")}
					</Button>
				</section>
			) : null}
			<section className={cn(PANEL_CARD_CLASS, "p-5")}>
				<h2 className={PANEL_CARD_TITLE_CLASS}>
					{t("appBuilder.settings.limitsTitle")}
				</h2>
				{canEditLimits ? (
					<SpendingLimits projectId={project.id} />
				) : (
					<p className={cn(PANEL_HINT_CLASS, "mt-0.5")}>
						{access === undefined
							? t("appBuilder.settings.limitsManagersOnly")
							: access.workspace.kind === "team"
								? t("sharing.settings.capsAdminsOnly")
								: t("sharing.settings.capsOwnerOnly")}
					</p>
				)}
			</section>
			{access === undefined ? null : (
				<OwnershipSection project={project} access={access} />
			)}
			<DeleteZone
				project={project}
				canDelete={canDelete}
				deniedText={
					access === undefined
						? t("appBuilder.settings.deleteManagersOnly")
						: t("sharing.settings.deleteOwnerOnly")
				}
			/>
		</>
	);
}

/** The name field, saved on blur, and the facts that never change after creation. */
function ProjectSection({
	project,
	canRename,
}: {
	project: AppProject;
	/** False for a project viewer: the name field is read-only. */
	canRename: boolean;
}) {
	const { t, locale } = useTranslation();
	const queryClient = useQueryClient();
	const rename = useRenameProject();
	const nameId = useId();
	const projectUrlId = useId();
	const languageNames = new Intl.DisplayNames([locale], { type: "language" });

	return (
		<section className={cn(PANEL_CARD_CLASS, "p-5")}>
			<h2 className={cn(PANEL_CARD_TITLE_CLASS, "mb-4")}>
				{t("appBuilder.settings.project")}
			</h2>
			<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
				<Field className="gap-2">
					<FieldLabel htmlFor={nameId} className={PANEL_FIELD_LABEL_CLASS}>
						{t("appBuilder.settings.name")}
					</FieldLabel>
					{/* The key resets the draft when another project loads or a save changes the name. */}
					<Input
						key={project.name}
						id={nameId}
						defaultValue={project.name}
						readOnly={!canRename}
						maxLength={PROJECT_NAME_MAX_LENGTH}
						dir="auto"
						className={PANEL_INPUT_CLASS}
						onBlur={(event) => {
							const input = event.currentTarget;
							const name = input.value.trim();
							// An empty name would leave the project without a title, so the field takes the saved name back.
							if (name === "") {
								input.value = project.name;
								return;
							}
							if (name === project.name) return;
							// mutateAsync, not mutate callbacks: a blur from a nav click unmounts this panel, and the cache write must still run.
							void rename.mutateAsync({ id: project.id, name }).then(
								(renamed) => {
									// The projects feature updates its own caches. The builder reads the project from its own query.
									queryClient.setQueryData<AppProject | null>(
										appBuilderKeys.project(project.id),
										(current) =>
											current ? { ...current, name: renamed.name } : current,
									);
									toast.success(t("appBuilder.settings.nameSaved"));
								},
								(error: unknown) => toast.error(getApiErrorMessage(error)),
							);
						}}
					/>
				</Field>
				<Field className="gap-2">
					<FieldLabel
						htmlFor={projectUrlId}
						className={PANEL_FIELD_LABEL_CLASS}
					>
						{t("appBuilder.settings.projectUrl")}
					</FieldLabel>
					{/* The project URL is the builder link, not the published domain. A URL reads left to right in every locale. */}
					<InputGroup
						dir="ltr"
						className={cn(
							INPUT_GROUP_CLASS,
							"bg-night/[0.025] dark:bg-white/[0.03]",
						)}
					>
						<InputGroupAddon className="ps-4">
							<InputGroupText className="font-mono text-[12.5px] text-night/45 dark:text-foreground/45">
								{t("appBuilder.settings.projectUrlPrefix")}
							</InputGroupText>
						</InputGroupAddon>
						<InputGroupInput
							id={projectUrlId}
							readOnly
							value={project.id}
							className="pe-4 font-medium font-mono text-[12.5px] text-night dark:text-foreground"
						/>
					</InputGroup>
				</Field>
			</div>
			<dl className={cn(PANEL_CARD_ROW_CLASS, "mt-5 flex flex-col gap-4 pt-4")}>
				<div className="flex flex-wrap items-center justify-between gap-4">
					<dt>
						<p className="font-grotesk font-medium text-[14px] text-night dark:text-foreground">
							{t("appBuilder.settings.projectType")}
						</p>
						<p className={PANEL_HINT_CLASS}>
							{t("appBuilder.settings.projectTypeHelp")}
						</p>
					</dt>
					<dd>
						<PanelChip>{t(`appBuilder.kind.${project.kind}`)}</PanelChip>
					</dd>
				</div>
				<div className="flex flex-wrap items-center justify-between gap-4">
					<dt className="font-grotesk font-medium text-[14px] text-night dark:text-foreground">
						{t("appBuilder.settings.languages")}
					</dt>
					<dd className="flex flex-wrap justify-end gap-1.5">
						{project.languages.length === 0
							? CLOUD_EMPTY_CELL
							: project.languages.map((language) => (
									<PanelChip key={language}>
										{capitalize(languageNames.of(language) ?? language, locale)}
									</PanelChip>
								))}
					</dd>
				</div>
				<div className="flex flex-wrap items-center justify-between gap-4">
					<dt className="font-grotesk font-medium text-[14px] text-night dark:text-foreground">
						{t("appBuilder.settings.templateVersion")}
					</dt>
					{/* A version number reads left to right in every locale. */}
					<dd
						dir="ltr"
						className="font-mono text-[12.5px] text-night/70 dark:text-foreground/70"
					>
						{project.templateVersion ?? CLOUD_EMPTY_CELL}
					</dd>
				</div>
			</dl>
		</section>
	);
}

type SpendingLimitsProps = {
	projectId: string;
	/** The AI panel edits only its two limits and closes the editor after a save. */
	onAiSaved?: () => void;
};

/** Only owners and team admins can read these caps. Both panels use the same query and mutation. */
export function SpendingLimits({ projectId, onAiSaved }: SpendingLimitsProps) {
	const caps = useQuery(projectCostCapsQuery(projectId));
	if (caps.data === undefined) {
		return caps.isError ? (
			<p role="alert" className="mt-1 font-sans text-[13px] text-destructive">
				{getApiErrorMessage(caps.error)}
			</p>
		) : (
			<Skeleton className="mt-4 h-24 rounded-[16px]" />
		);
	}
	// A save replaces all four values. Reset the drafts when the stored caps change.
	return (
		<SpendingLimitsForm
			key={JSON.stringify(caps.data)}
			projectId={projectId}
			caps={caps.data}
			onAiSaved={onAiSaved}
		/>
	);
}

// The AI panel offers common daily budgets in whole credits.
const DAILY_PRESETS = [10, 25, 50, 100] as const;

function SpendingLimitsForm({
	projectId,
	caps,
	onAiSaved,
}: SpendingLimitsProps & {
	/** The stored limits in centi-credits. */
	caps: ProjectCostCaps;
}) {
	const { t, locale } = useTranslation();
	const update = useUpdateCostCaps(projectId);
	const formId = useId();
	const errorId = useId();
	// The API replaces every limit. Keep the builder values even when the AI panel hides their fields.
	const [draft, setDraft] = useState(() => ({
		perTurnCredits: costCapToDraft(caps.perTurnCapCredits),
		monthlyCredits: costCapToDraft(caps.monthlyCapCredits),
		appAiDailyCredits: costCapToDraft(caps.appAiDailyCapCredits),
		appAiMonthlyCredits: costCapToDraft(caps.appAiMonthlyCapCredits),
	}));
	const body = toCostCapsBody(draft);
	const isChanged =
		body !== null &&
		(body.perTurnCapCredits !== caps.perTurnCapCredits ||
			body.monthlyCapCredits !== caps.monthlyCapCredits ||
			body.appAiDailyCapCredits !== caps.appAiDailyCapCredits ||
			body.appAiMonthlyCapCredits !== caps.appAiMonthlyCapCredits);
	const fields = [
		{
			key: "perTurnCredits",
			label: "perTurnLimit",
			placeholder: "perTurnDefault",
			help: "perTurnHelp",
		},
		{
			key: "monthlyCredits",
			label: "monthlyLimit",
			placeholder: "monthlyNone",
			help: "monthlyHelp",
		},
		{
			key: "appAiDailyCredits",
			label: "appAiDailyLimit",
			placeholder: "monthlyNone",
			help: "appAiDailyHelp",
		},
		{
			key: "appAiMonthlyCredits",
			label: "appAiMonthlyLimit",
			placeholder: "appAiMonthlyDefault",
			help: "appAiMonthlyHelp",
		},
	] as const;

	return (
		<form
			className="mt-4 flex flex-col gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (!body || !isChanged || update.isPending) return;
				update.mutate(body, {
					onSuccess: () => {
						toast.success(t("appBuilder.settings.limitsSaved"));
						onAiSaved?.();
					},
				});
			}}
		>
			<div className="grid @min-[580px]/more:grid-cols-2 grid-cols-1 gap-4">
				{fields.map(({ key, label, placeholder, help }) => {
					// The AI panel cannot edit builder limits.
					if (
						onAiSaved &&
						(key === "perTurnCredits" || key === "monthlyCredits")
					)
						return null;
					const id = `${formId}-${key}`;
					// Check each field alone so a mistake marks only that field.
					const invalid =
						body === null &&
						toCostCapsBody({
							perTurnCredits: "",
							monthlyCredits: "",
							appAiMonthlyCredits: "",
							[key]: draft[key],
						}) === null;
					return (
						<Field key={key} className="gap-2">
							<FieldLabel htmlFor={id} className={PANEL_FIELD_LABEL_CLASS}>
								{t(`appBuilder.settings.${label}`)}
							</FieldLabel>
							<InputGroup className={INPUT_GROUP_CLASS}>
								<InputGroupInput
									id={id}
									type="number"
									inputMode="decimal"
									// The contract accepts amounts starting at one centi-credit.
									min={0.01}
									step={0.01}
									value={draft[key]}
									placeholder={t(`appBuilder.settings.${placeholder}`)}
									aria-invalid={invalid}
									aria-describedby={invalid ? errorId : undefined}
									className="ps-4 tabular-nums placeholder:text-night/40 dark:placeholder:text-foreground/40"
									onChange={(event) =>
										setDraft({ ...draft, [key]: event.target.value })
									}
								/>
								<InputGroupAddon align="inline-end" className="pe-4">
									<InputGroupText className="font-grotesk text-[12.5px] text-night/45 dark:text-foreground/45">
										{t("appBuilder.settings.creditsUnit")}
									</InputGroupText>
								</InputGroupAddon>
							</InputGroup>
							{onAiSaved && key === "appAiDailyCredits" ? (
								<div className="flex flex-wrap gap-1.5">
									{DAILY_PRESETS.map((credits) => (
										<button
											type="button"
											key={credits}
											aria-pressed={Number(draft.appAiDailyCredits) === credits}
											onClick={() =>
												setDraft({
													...draft,
													appAiDailyCredits: String(credits),
												})
											}
											className="rounded-full border px-3 py-1 font-grotesk text-xs tabular-nums hover:bg-muted aria-pressed:border-primary/30 aria-pressed:bg-primary/10 aria-pressed:text-ember-text"
										>
											{formatNumber(credits, locale)}
										</button>
									))}
								</div>
							) : null}
							<FieldDescription className={PANEL_HINT_CLASS}>
								{t(`appBuilder.settings.${help}`)}
							</FieldDescription>
						</Field>
					);
				})}
			</div>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<p
					id={errorId}
					role="alert"
					className="font-sans text-[13px] text-destructive"
				>
					{body === null ? t("appBuilder.settings.limitsInvalid") : null}
				</p>
				<Button
					type="submit"
					className={PANEL_PRIMARY_BUTTON_CLASS}
					disabled={!isChanged || update.isPending}
				>
					{t("appBuilder.settings.limitsSave")}
				</Button>
			</div>
		</form>
	);
}

/** Delete with a confirm dialog, then the dashboard. Without the right role the button is off, with the reason. */
function DeleteZone({
	project,
	canDelete,
	deniedText,
}: {
	project: AppProject;
	/** True for the project owner, or for a workspace owner or admin with an older API. */
	canDelete: boolean;
	/** The reason shown while `canDelete` is false. */
	deniedText: string;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const deleteProject = useDeleteProject();

	return (
		// The card face of the other sections. The red hairline marks the danger.
		<section
			className={cn(
				PANEL_CARD_CLASS,
				"flex flex-wrap items-center justify-between gap-4 border-destructive/25 p-5 dark:border-destructive/30",
			)}
		>
			<div className="min-w-0 max-w-md">
				<h2 className="font-grotesk font-semibold text-[15px] text-destructive">
					{t("appBuilder.settings.deleteTitle")}
				</h2>
				<p className="mt-0.5 font-sans text-[13px] text-night/60 dark:text-foreground/60">
					{canDelete ? t("appBuilder.settings.deleteHelp") : deniedText}
				</p>
			</div>
			<AlertDialog>
				<AlertDialogTrigger asChild>
					<Button
						variant="destructive"
						className="font-grotesk text-[13px]"
						disabled={!canDelete || deleteProject.isPending}
					>
						{t("appBuilder.settings.delete")}
					</Button>
				</AlertDialogTrigger>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{t("appBuilder.settings.deleteConfirmTitle", {
								name: project.name,
							})}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{t("appBuilder.settings.deleteConfirmBody")}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>
							{t("appBuilder.settings.cancel")}
						</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								// mutateAsync, not mutate callbacks: the cache write must run also when this panel unmounts first.
								void deleteProject.mutateAsync(project.id).then(
									() => {
										toast.success(t("appBuilder.settings.deleted"));
										// null means "no such project" to appProjectQuery, so Back opens the not-found screen.
										// It runs also when Back cancels a slow navigation.
										void navigate({ to: "/dashboard" }).finally(() =>
											queryClient.setQueryData<AppProject | null>(
												appBuilderKeys.project(project.id),
												null,
											),
										);
									},
									(error: unknown) => toast.error(getApiErrorMessage(error)),
								);
							}}
						>
							{t("appBuilder.settings.delete")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</section>
	);
}

/** Intl gives French language names in lower case ("arabe"). A chip label starts with a capital, like the other labels. */
function capitalize(text: string, locale: string): string {
	return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}
