/**
 * Top bar Publish button and its popover for web, mobile, and desktop apps.
 * Rendered by top-bar.tsx.
 * Reads publish status, domains, and build queries, and runs publish mutations.
 * Mounts ExternalDomainConnectDialog as a sibling so popover close keeps it open.
 */

import type { Icon } from "@phosphor-icons/react";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/ArrowCounterClockwise";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/ArrowSquareOut";
import { CaretDownIcon } from "@phosphor-icons/react/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/CaretRight";
import { CheckIcon } from "@phosphor-icons/react/Check";
import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { CloudCheckIcon } from "@phosphor-icons/react/CloudCheck";
import { CopyIcon } from "@phosphor-icons/react/Copy";
import { GlobeIcon } from "@phosphor-icons/react/Globe";
import { LinkSimpleIcon } from "@phosphor-icons/react/LinkSimple";
import { PencilSimpleIcon } from "@phosphor-icons/react/PencilSimple";
import { PlusIcon } from "@phosphor-icons/react/Plus";
import { QrCodeIcon } from "@phosphor-icons/react/QrCode";
import { RocketLaunchIcon } from "@phosphor-icons/react/RocketLaunch";
import { ShieldCheckIcon } from "@phosphor-icons/react/ShieldCheck";
import { ShieldWarningIcon } from "@phosphor-icons/react/ShieldWarning";
import { XIcon } from "@phosphor-icons/react/X";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type {
	AppPublishStatus,
	AppSlugAvailabilityResponse,
} from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@wandit/ui/components/popover";
import { Skeleton } from "@wandit/ui/components/skeleton";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { Spark } from "@/components/logo";
import {
	domainLiveUrl,
	ExternalDomainConnectDialog,
	useDebouncedValue,
	useDomainsQuery,
} from "@/features/domains";
import { KeycapButton } from "@/features/landing";
import { useWorkspace } from "@/features/workspaces";
import { getApiErrorMessage } from "@/lib/api-client";
import { formatNumber, formatRelativeTime, useTranslation } from "@/lib/i18n";
import {
	useCancelDesktopBuild,
	useCreateDesktopBuild,
	useReleaseDesktopBuild,
} from "../../api/desktop.mutations";
import { desktopOverviewQuery } from "../../api/desktop.queries";
import type { AppProject } from "../../api/dto";
import {
	useCancelMobileBuild,
	useCreateMobileBuild,
} from "../../api/mobile-builds.mutations";
import { mobileBuildsQuery } from "../../api/mobile-builds.queries";
import {
	useOverridePublishGate,
	usePublishApp,
	useRollbackApp,
	useUnpublishApp,
	useUpdateAppPublishSlug,
} from "../../api/publish.mutations";
import {
	appPublishQuery,
	appSlugAvailabilityQuery,
	isPublishRunning,
	LIVE_PUBLISH_STATUSES,
} from "../../api/publish.queries";
import { SHORT_SHA_LENGTH } from "../../lib/constants";
import {
	copyToClipboard,
	isValidPublishSlug,
	type PublishCustomDomain,
	type PublishSlugVerdict,
	publishSlugVerdict,
	selectPrimaryCustomDomain,
} from "../../lib/helpers";
import {
	AndroidBuildCard,
	type AndroidBuildCardProps,
	DESTINATION_ACTION_CLASS,
	DestinationError,
	HISTORY_ACTION_CLASS,
	HISTORY_ROW_CLASS,
	HistoryList,
} from "./android-build-card";
import { DesktopBuildCard } from "./desktop-build-card";
import { ExpoGoPanel } from "./expo-go-popover";
import {
	GATE_ACTION_CLASS,
	PublishGateFindings,
} from "./publish-gate-findings";

// The popover shows the five newest earlier versions; older ones stay in the API answer.
const HISTORY_ROWS = 5;

// Wait 350 ms after the last keystroke before checking subdomain availability.
const SLUG_CHECK_DEBOUNCE_MS = 350;

// Shared 28 px icon button style for subdomain and custom domain row actions.
const SUBDOMAIN_ICON_BUTTON_CLASS =
	"inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-popover-foreground/60 transition-colors hover:bg-popover-foreground/[0.07] hover:text-popover-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40";

/** Props of the top bar Publish button. WorkBar in top-bar.tsx passes them from the page. */
export type PublishPopoverProps = {
	/** The open project, from appProjectQuery in the page. Sets the kind, the name, and the version line. */
	project: AppProject;
	/** True when the chat can take a message: its history loaded and no turn sends. From useBuilderThread in the page. */
	canAskFix: boolean;
	/** Sends one chat message through `thread.send` of the page. "Ask the AI to fix" lists the gate findings in it. */
	onAskFix: (text: string) => void;
};

/** Each body loads its data when the popover opens and shows a skeleton until then, so the top bar never waits. */
export function PublishPopover({
	project,
	canAskFix,
	onAskFix,
}: PublishPopoverProps) {
	const { t, locale } = useTranslation();
	const { actorCanManageWorkspace, activeWorkspace } = useWorkspace();
	// Controlled, so a link to another view or the domain dialog can close the popover cleanly.
	const [open, setOpen] = useState(false);
	// Scope dialog state to project.id so switching projects never opens another project's modal.
	const [connectOpenProjectId, setConnectOpenProjectId] = useState<
		string | null
	>(null);
	const connectOpen = connectOpenProjectId === project.id;
	const setConnectOpen = (next: boolean) =>
		setConnectOpenProjectId(next ? project.id : null);
	// Scoped to project.id so a pre-publish subdomain survives reopening, but resets on project switch.
	const [draftSlugState, setDraftSlugState] = useState<{
		projectId: string;
		slug: string;
	} | null>(null);
	const draftSlug =
		draftSlugState?.projectId === project.id ? draftSlugState.slug : null;
	const setDraftSlug = useCallback(
		(slug: string | null) =>
			setDraftSlugState(slug === null ? null : { projectId: project.id, slug }),
		[project.id],
	);
	// Domain routes scope by workspace header, so only active workspace managers can connect domains.
	const isProjectWorkspaceActive =
		project.access === undefined ||
		activeWorkspace?.id === project.access.workspace.id;
	const canManageDomains = isProjectWorkspaceActive && actorCanManageWorkspace;

	return (
		<>
			<Popover open={open} onOpenChange={setOpen}>
				<Tooltip>
					<TooltipTrigger asChild>
						<PopoverTrigger asChild>
							{/* The narrow bar keeps the icon and its accessible label. */}
							<KeycapButton
								type="button"
								size="sm"
								aria-label={t("appBuilder.publish.cta")}
								className="group/publish h-8 @min-[620px]/work:px-3 px-2 text-[13px] aria-expanded:translate-y-(--keycap-depth) aria-expanded:shadow-none"
							>
								<RocketLaunchIcon
									aria-hidden
									weight="duotone"
									className="size-4"
								/>
								<span className="@min-[620px]/work:inline hidden max-md:inline">
									{t("appBuilder.publish.cta")}
								</span>
								<CaretDownIcon
									aria-hidden
									weight="bold"
									className="@min-[620px]/work:block hidden size-3.5 opacity-75 transition-transform duration-200 group-aria-expanded/publish:rotate-180 motion-reduce:transition-none max-md:@min-[360px]/work:block"
								/>
							</KeycapButton>
						</PopoverTrigger>
					</TooltipTrigger>
					<TooltipContent side="bottom">
						{t("appBuilder.publish.cta")}
					</TooltipContent>
				</Tooltip>
				{/* 380 px like the design. On a phone it keeps 12 px from each edge. The open QR panel can pass the screen height, so the content scrolls. */}
				<PopoverContent
					align="end"
					className="scroll-warm max-h-(--radix-popover-content-available-height) w-[380px] max-w-[calc(100vw-24px)] overflow-y-auto p-0"
				>
					<header className="flex items-start justify-between gap-3 px-4 pt-4 pb-3">
						<div className="min-w-0">
							<h2 className="font-grotesk font-semibold text-base leading-tight">
								{t("appBuilder.publish.cta")}
							</h2>
							<p
								className="mt-0.5 w-fit max-w-full truncate text-[13px] text-popover-foreground/55"
								dir="auto"
							>
								{project.name}
							</p>
						</div>
						<span className="inline-flex h-6 shrink-0 items-center rounded-full bg-popover-foreground/[0.05] px-2.5 font-grotesk font-medium text-popover-foreground/65 text-xs tabular-nums">
							{t("appBuilder.publish.version", {
								version: formatNumber(project.versionNumber, locale),
							})}
							{" · "}
							{t("appBuilder.publish.changes", {
								count: project.unpublishedChanges,
								countDisplay: formatNumber(project.unpublishedChanges, locale),
							})}
						</span>
					</header>
					{project.kind === "web" ? (
						<PublishWebBody
							key={project.id}
							projectId={project.id}
							canAskFix={canAskFix}
							isProjectWorkspaceActive={isProjectWorkspaceActive}
							canManageDomains={canManageDomains}
							draftSlug={draftSlug}
							onDraftSlugChange={setDraftSlug}
							onOpenConnectDialog={() => {
								setOpen(false);
								setConnectOpen(true);
							}}
							onAskFix={(text) => {
								onAskFix(text);
								// The reply shows in the chat, so the popover gets out of the way.
								setOpen(false);
							}}
							onNavigate={() => setOpen(false)}
						/>
					) : null}
					{project.kind === "mobile" ? (
						<PublishMobileBody projectId={project.id} />
					) : null}
					{project.kind === "desktop" ? (
						<PublishDesktopBody project={project} />
					) : null}
				</PopoverContent>
			</Popover>
			{project.kind === "web" && canManageDomains ? (
				<WebConnectDomainDialog
					key={project.id}
					open={connectOpen}
					onOpenChange={(next) => {
						setConnectOpen(next);
						// Reopen the popover after closing the dialog so the user returns to publish context.
						if (!next) queueMicrotask(() => setOpen(true));
					}}
					projectId={project.id}
					draftSlug={draftSlug}
					onClearDraftSlug={() => setDraftSlug(null)}
				/>
			) : null}
		</>
	);
}

/**
 * Sibling dialog for connecting an external domain from the web publish popover.
 * Mounted outside PopoverContent so closing the popover does not unmount it.
 */
function WebConnectDomainDialog({
	open,
	onOpenChange,
	projectId,
	draftSlug,
	onClearDraftSlug,
}: {
	/** Whether the external domain wizard dialog is open. */
	open: boolean;
	/** Called when the dialog opens or closes. */
	onOpenChange: (open: boolean) => void;
	/** Route param of the open web project. */
	projectId: string;
	/** Confirmed pre-publish subdomain, or null when using the default slug. */
	draftSlug: string | null;
	/** Clears the pre-publish subdomain once a publish succeeds. */
	onClearDraftSlug: () => void;
}) {
	const publishStatus = useQuery({
		...appPublishQuery(projectId),
		// Read only while the dialog is open; the builder page and popover already populate this cache.
		enabled: open,
	});
	const publish = usePublishApp(projectId);
	const status = publishStatus.data;
	const isPublished = status?.live !== null && status?.live !== undefined;
	const canPublish =
		status !== undefined &&
		status.suspension === null &&
		!publish.isPending &&
		!isPublishRunning(status);

	return (
		<ExternalDomainConnectDialog
			open={open}
			onOpenChange={onOpenChange}
			projectId={projectId}
			isPublished={isPublished}
			canPublish={canPublish}
			onPublish={() => {
				publish.mutate(
					{
						requestKey: crypto.randomUUID(),
						...(draftSlug && !isPublished ? { slug: draftSlug } : {}),
					},
					{ onSuccess: onClearDraftSlug },
				);
				onOpenChange(false);
			}}
		/>
	);
}

/** Reads the publish status, domains, and slug availability and wires the web actions. */
function PublishWebBody({
	projectId,
	canAskFix,
	isProjectWorkspaceActive,
	canManageDomains,
	draftSlug,
	onDraftSlugChange,
	onOpenConnectDialog,
	onAskFix,
	onNavigate,
}: Pick<PublishWebTargetsProps, "canAskFix" | "onAskFix"> & {
	/** Route param of the open project. */
	projectId: string;
	/** True when the active workspace owns this project, so domain queries match the header scope. */
	isProjectWorkspaceActive: boolean;
	/** True when the actor can connect custom domains directly from the popover. */
	canManageDomains: boolean;
	/** Confirmed pre-publish subdomain from PublishPopover state, or null for the suggested default. */
	draftSlug: string | null;
	/** Stores or clears the confirmed pre-publish subdomain in PublishPopover state. */
	onDraftSlugChange: (slug: string | null) => void;
	/** Closes the popover and opens ExternalDomainConnectDialog. */
	onOpenConnectDialog: () => void;
	/** Closes the popover before the view changes under it. */
	onNavigate: () => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate({ from: "/app/$projectId" });
	const publishStatus = useQuery(appPublishQuery(projectId));
	const domainsQuery = useDomainsQuery(projectId, {
		enabled: isProjectWorkspaceActive,
	});
	const publish = usePublishApp(projectId);
	const updateSlug = useUpdateAppPublishSlug(projectId);
	const rollback = useRollbackApp(projectId);
	const unpublish = useUnpublishApp(projectId);
	const override = useOverridePublishGate(projectId);
	const [typedSlug, setTypedSlug] = useState<string | null>(null);
	const debouncedSlug = useDebouncedValue(typedSlug, SLUG_CHECK_DEBOUNCE_MS);

	const hasLive =
		publishStatus.data?.live !== null && publishStatus.data?.live !== undefined;
	useEffect(() => {
		// Drop any pre-publish draft once a live deployment exists so a later unpublish starts clean.
		if (hasLive && draftSlug !== null) {
			onDraftSlugChange(null);
		}
	}, [draftSlug, hasLive, onDraftSlugChange]);

	const baselineSlug =
		publishStatus.data?.live?.slug ??
		draftSlug ??
		publishStatus.data?.suggestedSlug ??
		"";
	const settledSlug = debouncedSlug ?? "";
	const shouldCheckSlug =
		debouncedSlug !== null &&
		debouncedSlug !== baselineSlug &&
		isValidPublishSlug(debouncedSlug);
	const slugAvailabilityQuery = useQuery({
		...appSlugAvailabilityQuery(projectId, settledSlug),
		enabled: shouldCheckSlug,
	});
	const isSlugSettled = typedSlug !== null && typedSlug === debouncedSlug;
	const slugCheckError =
		isSlugSettled && slugAvailabilityQuery.isError
			? getApiErrorMessage(slugAvailabilityQuery.error)
			: null;
	const isCheckingSlug =
		typedSlug !== null &&
		typedSlug !== baselineSlug &&
		isValidPublishSlug(typedSlug) &&
		(!isSlugSettled || slugAvailabilityQuery.isFetching);

	// A failed poll keeps the last status on screen. Only a first load without a status shows the error.
	if (publishStatus.data === undefined) {
		return (
			<BodyPlaceholder
				errorText={
					publishStatus.isError ? getApiErrorMessage(publishStatus.error) : null
				}
			/>
		);
	}

	const openDomainsPanel = () => {
		onNavigate();
		void navigate({
			search: (prev) => ({ ...prev, view: "more", panel: "domains" }),
		});
	};

	return (
		<PublishWebTargets
			status={publishStatus.data}
			customDomains={isProjectWorkspaceActive ? (domainsQuery.data ?? []) : []}
			draftSlug={publishStatus.data.live ? null : draftSlug}
			slugAvailability={slugAvailabilityQuery.data}
			slugCheckError={slugCheckError}
			isCheckingSlug={isCheckingSlug}
			isSlugSaving={updateSlug.isPending}
			// "Publish anyway" queues a new build too, so the Publish button spins for it.
			isPublishPending={
				publish.isPending || rollback.isPending || override.isPending
			}
			isUnpublishPending={unpublish.isPending}
			canAskFix={canAskFix}
			onAskFix={onAskFix}
			onSlugInputChange={setTypedSlug}
			onConfirmDraftSlug={onDraftSlugChange}
			onSaveSlug={(slug, onSaved) =>
				updateSlug.mutate(
					{ slug },
					{
						onSuccess: () => {
							onSaved();
							toast.success(t("appBuilder.publish.slugSaved"));
						},
					},
				)
			}
			// A new key per click. A second click while a publish runs gets 409 PUBLISH_ACTIVE.
			onPublish={(slug) =>
				publish.mutate(
					{
						requestKey: crypto.randomUUID(),
						...(slug ? { slug } : {}),
					},
					{ onSuccess: () => onDraftSlugChange(null) },
				)
			}
			onRollback={(deploymentId) => rollback.mutate(deploymentId)}
			onOverride={(buildId) => override.mutate(buildId)}
			onUnpublish={() =>
				unpublish.mutate(undefined, {
					onSuccess: () => onDraftSlugChange(null),
				})
			}
			onAddDomain={() => {
				if (canManageDomains) {
					onOpenConnectDialog();
				} else {
					openDomainsPanel();
				}
			}}
			onConnectDomain={openDomainsPanel}
		/>
	);
}

/** The skeleton of a destination card while the first read runs, or the API error when it failed. */
function BodyPlaceholder({ errorText }: { errorText: string | null }) {
	return (
		<div className="px-3 pb-3">
			{errorText === null ? (
				<Skeleton className="h-[132px] rounded-[20px]" />
			) : (
				<DestinationError text={errorText} />
			)}
		</div>
	);
}

/** What the web targets show and do. PublishWebBody fills it; the spec passes plain values. */
export type PublishWebTargetsProps = {
	/** The publish status of the project, from appPublishQuery. */
	status: AppPublishStatus;
	/** Custom domains attached to the project, from useDomainsQuery. */
	customDomains: readonly PublishCustomDomain[];
	/** Confirmed pre-publish subdomain, or null when using `status.suggestedSlug`. */
	draftSlug: string | null;
	/** Latest availability result for the edited subdomain, from appSlugAvailabilityQuery. */
	slugAvailability: AppSlugAvailabilityResponse | undefined;
	/** Error message when the slug availability lookup failed, or null otherwise. */
	slugCheckError: string | null;
	/** True while debounce or the slug availability query is running. */
	isCheckingSlug: boolean;
	/** True while the live subdomain rename PATCH request is running. */
	isSlugSaving: boolean;
	/** True while a publish, a rollback, or a "Publish anyway" request runs. The actions are disabled and the Publish button spins. */
	isPublishPending: boolean;
	/** True while an unpublish request runs. The actions are disabled, with no spinner. */
	isUnpublishPending: boolean;
	/** True when the chat can take a message. "Ask the AI to fix" is disabled otherwise. */
	canAskFix: boolean;
	/** Sends the "Ask the AI to fix" chat message and closes the popover. */
	onAskFix: (text: string) => void;
	/** Reports the live edited subdomain text so the parent can debounce and check availability. */
	onSlugInputChange: (slug: string | null) => void;
	/** Persists or clears the confirmed pre-publish subdomain in the parent popover. */
	onConfirmDraftSlug: (slug: string | null) => void;
	/** Renames the live deployment subdomain and invokes `onSaved` once the server accepts it. */
	onSaveSlug: (slug: string, onSaved: () => void) => void;
	/** Publishes the saved head of the app, or updates the live app. Receives the custom slug when set. */
	onPublish: (slug?: string) => void;
	/** Puts the earlier deployment with this id live again. */
	onRollback: (deploymentId: string) => void;
	/** "Publish anyway": builds the blocked attempt with this id again past its overridable findings. */
	onOverride: (buildId: string) => void;
	/** Takes the live app down. */
	onUnpublish: () => void;
	/** Opens the inline custom domain connect dialog, or falls back to the Domains panel. */
	onAddDomain: () => void;
	/** Opens the Domains panel of the More view. */
	onConnectDomain: () => void;
};

/**
 * Pure web publish panel that PublishWebBody wires and specs test directly.
 * Keeps subdomain editing, custom domain status, gate findings, and rollback controls together.
 */
export function PublishWebTargets({
	status,
	customDomains,
	draftSlug,
	slugAvailability,
	slugCheckError,
	isCheckingSlug,
	isSlugSaving,
	isPublishPending,
	isUnpublishPending,
	canAskFix,
	onAskFix,
	onSlugInputChange,
	onConfirmDraftSlug,
	onSaveSlug,
	onPublish,
	onRollback,
	onOverride,
	onUnpublish,
	onAddDomain,
	onConnectDomain,
}: PublishWebTargetsProps) {
	const { t, locale } = useTranslation();
	const { live, latestBuild, suspension } = status;
	const [isEditingSlug, setIsEditingSlug] = useState(false);
	const [slugInput, setSlugInput] = useState("");
	const slugInputRef = useRef<HTMLInputElement>(null);

	const liveSlug = live?.slug ?? null;
	const displaySlug = live?.slug ?? draftSlug ?? status.suggestedSlug;

	const runningBuild =
		latestBuild && LIVE_PUBLISH_STATUSES.has(latestBuild.status)
			? latestBuild
			: null;
	const failedBuild =
		latestBuild?.status === "failed" || latestBuild?.status === "blocked"
			? latestBuild
			: null;
	// Only a row that was live once can come back. The live row is the web card itself.
	const earlierDeployments = status.history
		.filter(
			(deployment) =>
				deployment.status === "superseded" ||
				deployment.status === "unpublished",
		)
		.slice(0, HISTORY_ROWS);
	// The Publish button spins while a publish, a rollback, or an override request runs. It also spins while the build it queued runs.
	const isPublishing = isPublishPending || runningBuild !== null;
	// One publish runs at a time, so every action waits for the running one. An unpublish blocks them too.
	const isBusy = isPublishing || isUnpublishPending;
	// A suspended app cannot go live again. The API also answers 403 PROJECT_SUSPENDED.
	const isPublishDisabled = isBusy || suspension !== null;
	const canEditSlug = !isBusy && suspension === null;
	const showSlugEditor = isEditingSlug && canEditSlug;

	const prevLiveSlugRef = useRef(liveSlug);
	useEffect(() => {
		const liveSlugChanged = prevLiveSlugRef.current !== liveSlug;
		prevLiveSlugRef.current = liveSlug;
		// Close edit mode and clear typedSlug if the app becomes busy, suspended, or renamed elsewhere.
		if (isEditingSlug && (!canEditSlug || liveSlugChanged)) {
			setIsEditingSlug(false);
			onSlugInputChange(null);
		}
	}, [canEditSlug, isEditingSlug, liveSlug, onSlugInputChange]);

	useEffect(() => {
		if (showSlugEditor) {
			slugInputRef.current?.focus();
		}
	}, [showSlugEditor]);

	const slugVerdict = publishSlugVerdict({
		slug: slugInput,
		dirty: showSlugEditor,
		unchanged: slugInput === displaySlug,
		checking: isCheckingSlug,
		isError: slugCheckError !== null,
		availability: slugAvailability,
	});
	const isSlugInvalidOrUnavailable =
		slugVerdict === "invalid" ||
		slugVerdict === "taken" ||
		slugVerdict === "reserved" ||
		slugVerdict === "blocked" ||
		slugVerdict === "error";
	// Allow save and publish on a transient availability lookup error because the server still enforces slug rules.
	const isSlugBlockingSave =
		slugVerdict === "invalid" ||
		slugVerdict === "checking" ||
		slugVerdict === "taken" ||
		slugVerdict === "reserved" ||
		slugVerdict === "blocked";
	const isSaveSlugDisabled = isSlugSaving || !canEditSlug || isSlugBlockingSave;
	const isPublishBlockedBySlug = showSlugEditor && isSlugBlockingSave;

	const { active: activeDomain, configuring: configuringDomain } =
		selectPrimaryCustomDomain(customDomains);
	const activeDomainUrl = activeDomain ? domainLiveUrl(activeDomain) : null;
	const activeDomainHost = activeDomainUrl
		? new URL(activeDomainUrl).host
		: null;

	// Priority keeps dot, text tone, and label aligned across suspension, running, failed, live, and idle states.
	const statusIndicator =
		suspension !== null
			? {
					dotClass:
						"bg-destructive shadow-[0_0_0_3px_color-mix(in_oklab,var(--destructive)_18%,transparent)]",
					textClass: "text-destructive",
					label: t("appBuilder.publish.status.blocked"),
				}
			: runningBuild !== null
				? {
						dotClass:
							"bg-primary animate-pulse motion-reduce:animate-none shadow-[0_0_0_3px_color-mix(in_oklab,var(--primary)_16%,transparent)]",
						textClass: "text-ember-text",
						label: t(`appBuilder.publish.status.${runningBuild.status}`),
					}
				: failedBuild !== null
					? {
							dotClass:
								"bg-destructive shadow-[0_0_0_3px_color-mix(in_oklab,var(--destructive)_18%,transparent)]",
							textClass: "text-destructive",
							label: t(`appBuilder.publish.status.${failedBuild.status}`),
						}
					: live !== null
						? {
								dotClass:
									"bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_18%,transparent)]",
								textClass: "text-success-text",
								label: t("appBuilder.publish.live"),
							}
						: {
								dotClass: "bg-popover-foreground/30",
								textClass: "text-popover-foreground/65",
								label: t("appBuilder.publish.notPublished"),
							};

	// Show the clean security row only after a live publish passes with zero findings.
	const showCleanSecurityRow =
		live !== null &&
		runningBuild === null &&
		failedBuild === null &&
		latestBuild?.status === "published" &&
		latestBuild.gateFindings.length === 0;

	const closeSlugEditor = () => {
		setIsEditingSlug(false);
		onSlugInputChange(null);
	};

	const handleStartEditSlug = () => {
		if (!canEditSlug) return;
		setSlugInput(displaySlug);
		setIsEditingSlug(true);
		onSlugInputChange(displaySlug);
	};

	const handleCancelSlug = () => {
		setSlugInput(displaySlug);
		closeSlugEditor();
	};

	const handleConfirmSlug = () => {
		if (isSaveSlugDisabled) return;
		if (slugInput === displaySlug) {
			closeSlugEditor();
			return;
		}
		if (live !== null) {
			onSaveSlug(slugInput, closeSlugEditor);
			return;
		}
		onConfirmDraftSlug(slugInput === status.suggestedSlug ? null : slugInput);
		closeSlugEditor();
	};

	const handlePublishClick = () => {
		if (showSlugEditor) {
			if (slugVerdict === "available" || slugVerdict === "error") {
				if (live === null) {
					onConfirmDraftSlug(
						slugInput === status.suggestedSlug ? null : slugInput,
					);
				}
				closeSlugEditor();
				onPublish(slugInput);
				return;
			}
			if (slugVerdict === "idle") {
				closeSlugEditor();
			}
		}
		onPublish(live === null && draftSlug !== null ? draftSlug : undefined);
	};

	const handleCopyUrl = async (url: string) => {
		if (await copyToClipboard(url)) {
			toast.success(t("appBuilder.publish.linkCopied"));
		}
	};

	const slugText = (
		<>
			<span className="font-semibold text-popover-foreground">
				{displaySlug}
			</span>
			<span className="text-popover-foreground/50">.{status.sitesDomain}</span>
		</>
	);

	return (
		<>
			<div className="flex flex-col gap-3 px-3 pb-3">
				<div className="flex items-center gap-2 px-1">
					<span
						aria-hidden
						className={cn(
							"size-2 shrink-0 rounded-full",
							statusIndicator.dotClass,
						)}
					/>
					<span
						className={cn(
							"font-grotesk font-medium text-[13px]",
							statusIndicator.textClass,
						)}
					>
						{statusIndicator.label}
					</span>
				</div>
				{suspension ? (
					<DestinationError
						text={
							// A staff `billing` stop gets this text too, but a top-up lifts only a meter stop. So the text sends a stuck owner to support.
							suspension.reasonCode === "billing"
								? t("appBuilder.publish.suspensionBilling")
								: t("appBuilder.publish.suspension", {
										reason: t(
											`appBuilder.publish.suspensionReasons.${suspension.reasonCode}`,
										),
									})
						}
					/>
				) : null}
				<div className="flex flex-col gap-1.5">
					<div className="flex items-center justify-between gap-2 px-1">
						<span className="font-grotesk font-medium text-popover-foreground/60 text-xs">
							{t("appBuilder.publish.websiteUrl")}
						</span>
						<button
							type="button"
							onClick={onAddDomain}
							className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-grotesk font-medium text-ember-text text-xs transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
						>
							<PlusIcon aria-hidden weight="bold" className="size-3" />
							{t("appBuilder.publish.addDomain")}
						</button>
					</div>
					<section className="rounded-[20px] border border-popover-foreground/[0.08] bg-paper dark:bg-white/[0.03]">
						<div className="flex flex-col gap-1.5 p-3">
							<div className="flex min-h-8 items-center gap-2.5">
								<span
									aria-hidden
									className="grid size-7 shrink-0 place-items-center rounded-lg bg-gradient-ember"
								>
									<Spark className="size-3.5 text-background" />
								</span>
								{showSlugEditor ? (
									<div className="flex min-w-0 flex-1 items-center gap-1">
										<div
											dir="ltr"
											className={cn(
												"flex h-8 min-w-0 flex-1 items-center rounded-lg border bg-background px-2 transition-colors focus-within:ring-2 focus-within:ring-ring/40",
												isSlugInvalidOrUnavailable
													? "border-destructive/60 focus-within:border-destructive focus-within:ring-destructive/20"
													: slugVerdict === "available"
														? "border-success/50 focus-within:border-success focus-within:ring-success/20"
														: "border-popover-foreground/15 focus-within:border-primary/50",
											)}
										>
											<input
												ref={slugInputRef}
												type="text"
												spellCheck={false}
												autoCapitalize="none"
												autoCorrect="off"
												value={slugInput}
												aria-label={t("appBuilder.publish.editSubdomain")}
												aria-invalid={isSlugInvalidOrUnavailable || undefined}
												disabled={isSlugSaving}
												onChange={(event) => {
													const next = event.target.value.toLowerCase();
													setSlugInput(next);
													onSlugInputChange(next);
												}}
												onKeyDown={(event) => {
													if (event.key === "Enter") {
														event.preventDefault();
														handleConfirmSlug();
													}
													if (event.key === "Escape") {
														event.preventDefault();
														handleCancelSlug();
													}
												}}
												className="min-w-0 flex-1 bg-transparent font-mono font-semibold text-[12.5px] text-popover-foreground outline-none placeholder:text-popover-foreground/35 disabled:opacity-60"
											/>
											<span className="shrink-0 font-mono text-[11.5px] text-popover-foreground/50">
												.{status.sitesDomain}
											</span>
										</div>
										<button
											type="button"
											disabled={isSlugSaving}
											aria-label={t("appBuilder.publish.cancelSubdomain")}
											onClick={handleCancelSlug}
											className={SUBDOMAIN_ICON_BUTTON_CLASS}
										>
											<XIcon aria-hidden weight="bold" className="size-3.5" />
										</button>
										<button
											type="button"
											disabled={isSaveSlugDisabled}
											aria-label={t("appBuilder.publish.saveSubdomain")}
											onClick={handleConfirmSlug}
											className={cn(
												SUBDOMAIN_ICON_BUTTON_CLASS,
												"text-ember-text hover:bg-primary/10 hover:text-ember-text",
											)}
										>
											{isSlugSaving ? (
												<CircleNotchIcon
													aria-hidden
													weight="bold"
													className="size-3.5 animate-spin motion-reduce:animate-none"
												/>
											) : (
												<CheckIcon
													aria-hidden
													weight="bold"
													className="size-3.5"
												/>
											)}
										</button>
									</div>
								) : (
									<>
										{/* Hostnames always read left to right in every locale. */}
										{canEditSlug ? (
											<button
												type="button"
												onClick={handleStartEditSlug}
												dir="ltr"
												className="min-w-0 flex-1 truncate rounded-md px-1 py-0.5 text-start font-mono text-[12.5px] transition-colors hover:bg-popover-foreground/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
											>
												{slugText}
											</button>
										) : (
											<span
												dir="ltr"
												className="min-w-0 flex-1 truncate px-1 py-0.5 font-mono text-[12.5px]"
											>
												{slugText}
											</span>
										)}
										<div className="flex shrink-0 items-center gap-0.5">
											{live ? (
												<UrlRowActions
													url={live.url}
													copyLabel={t("appBuilder.publish.copyLink")}
													openLabel={t("appBuilder.topBar.openExternal")}
													onCopy={(url) => void handleCopyUrl(url)}
												/>
											) : null}
											{canEditSlug ? (
												<button
													type="button"
													aria-label={t("appBuilder.publish.editSubdomain")}
													onClick={handleStartEditSlug}
													className={SUBDOMAIN_ICON_BUTTON_CLASS}
												>
													<PencilSimpleIcon
														aria-hidden
														weight="bold"
														className="size-3.5"
													/>
												</button>
											) : null}
										</div>
									</>
								)}
							</div>
							{showSlugEditor && slugVerdict !== "idle" ? (
								<SlugVerdictLine
									verdict={slugVerdict}
									errorText={slugCheckError}
								/>
							) : null}
						</div>
						{activeDomain && activeDomainUrl && activeDomainHost ? (
							<div className="flex items-center gap-2.5 border-popover-foreground/[0.07] border-t px-3 py-2.5">
								<span
									aria-hidden
									className="size-2 shrink-0 rounded-full bg-success"
								/>
								<span
									dir="ltr"
									className="min-w-0 flex-1 truncate font-medium font-mono text-[12.5px] text-popover-foreground"
								>
									{activeDomainHost}
								</span>
								{activeDomain.isPrimary ? (
									<span className="shrink-0 rounded-full bg-success/[0.12] px-2 py-0.5 font-grotesk font-medium text-[10.5px] text-success-text">
										{t("appBuilder.publish.primaryDomain")}
									</span>
								) : null}
								<div className="flex shrink-0 items-center gap-0.5">
									<UrlRowActions
										url={activeDomainUrl}
										copyLabel={`${t("appBuilder.publish.copyLink")}: ${activeDomainHost}`}
										openLabel={`${t("appBuilder.topBar.openExternal")}: ${activeDomainHost}`}
										onCopy={(url) => void handleCopyUrl(url)}
									/>
								</div>
							</div>
						) : null}
						{configuringDomain ? (
							<div className="flex items-center gap-2.5 border-popover-foreground/[0.07] border-t px-3 py-2.5">
								<CircleNotchIcon
									aria-hidden
									weight="bold"
									className="size-3.5 shrink-0 animate-spin text-ember-text motion-reduce:animate-none"
								/>
								<div className="min-w-0 flex-1">
									<span
										dir="ltr"
										className="block truncate font-medium font-mono text-[12.5px] text-popover-foreground"
									>
										{configuringDomain.name}
									</span>
									<span className="block text-[11.5px] text-popover-foreground/55">
										{t("appBuilder.publish.domainConfiguring")}
									</span>
								</div>
							</div>
						) : null}
						<div className="flex items-center gap-2.5 border-popover-foreground/[0.07] border-t px-3 py-2.5 text-popover-foreground/65 text-xs">
							<GlobeIcon
								aria-hidden
								weight="duotone"
								className="size-4 shrink-0 text-popover-foreground/50"
							/>
							<span className="min-w-0 flex-1">
								{t("appBuilder.publish.visibility")}
							</span>
						</div>
					</section>
				</div>
				{failedBuild ? (
					// The contract allows a failed row without a code. The generic `internal` text covers it.
					<DestinationError
						text={t(
							`appBuilder.publish.errors.${failedBuild.errorCode ?? "internal"}`,
						)}
					/>
				) : null}
				{latestBuild && latestBuild.gateFindings.length > 0 ? (
					<PublishGateFindings
						findings={latestBuild.gateFindings}
						isOverride={latestBuild.gateOverride}
						canAskFix={canAskFix}
						onAskFix={onAskFix}
					/>
				) : null}
				{/* The API sets the flag for the project creator when every block finding is overridable. */}
				{latestBuild && status.gateOverrideAllowed ? (
					<div className="flex items-center gap-3">
						<p className="min-w-0 flex-1 text-[12.5px] text-spark-deep leading-snug dark:text-spark">
							{t("appBuilder.publish.findings.overrideWarning")}
						</p>
						<Button
							variant="outline"
							size="sm"
							className={GATE_ACTION_CLASS}
							disabled={isPublishDisabled}
							onClick={() => onOverride(latestBuild.id)}
						>
							{t("appBuilder.publish.findings.override")}
						</Button>
					</div>
				) : null}
				{showCleanSecurityRow ? (
					<p className="flex items-center gap-2 px-1 font-grotesk font-medium text-success-text text-xs">
						<ShieldCheckIcon
							aria-hidden
							weight="duotone"
							className="size-4 shrink-0 text-success"
						/>
						<span>{t("appBuilder.publish.noSecurityFindings")}</span>
					</p>
				) : null}
				<Button
					className={DESTINATION_ACTION_CLASS}
					disabled={isPublishDisabled || isPublishBlockedBySlug || isSlugSaving}
					onClick={handlePublishClick}
				>
					{isPublishing ? (
						<CircleNotchIcon
							aria-hidden
							weight="bold"
							className="animate-spin motion-reduce:animate-none"
						/>
					) : (
						<RocketLaunchIcon aria-hidden weight="fill" />
					)}
					{t(
						live
							? "appBuilder.publish.update"
							: "appBuilder.publish.publishNow",
					)}
				</Button>
				{runningBuild ? (
					<p className="text-center text-popover-foreground/55 text-xs">
						{t("appBuilder.publish.liveHint")}
					</p>
				) : null}
				{live ? (
					<div className="flex items-center justify-between gap-3 ps-1">
						<a
							href={live.url}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1.5 rounded-full font-grotesk font-medium text-[13px] text-ember-text underline-offset-2 hover:underline"
						>
							{t("appBuilder.publish.open")}
							<ArrowSquareOutIcon
								aria-hidden
								weight="bold"
								className="size-3.5 rtl:-scale-x-100"
							/>
						</a>
						<button
							type="button"
							disabled={isBusy}
							onClick={onUnpublish}
							className="h-7 rounded-full px-2.5 font-grotesk font-medium text-[13px] text-destructive/85 transition-colors hover:bg-destructive/[0.08] hover:text-destructive disabled:pointer-events-none disabled:opacity-40"
						>
							{t("appBuilder.publish.unpublish")}
						</button>
					</div>
				) : null}
				{/* The publish costs no credits, but the `app-hosting` task bills a live app each UTC day. A suspended app pays no fixed fee and gets no traffic. */}
				{live && suspension === null ? (
					<p className="ps-1 text-popover-foreground/55 text-xs">
						{t("appBuilder.publish.hostingNote")}
					</p>
				) : null}
				{earlierDeployments.length > 0 ? (
					<HistoryList label={t("appBuilder.publish.history")}>
						{earlierDeployments.map((deployment) => (
							<li key={deployment.id} className={HISTORY_ROW_CLASS}>
								{/* A commit id reads left to right in every locale. */}
								<span
									dir="ltr"
									className="shrink-0 rounded-md bg-popover-foreground/[0.05] px-1.5 py-0.5 font-mono text-[11.5px] text-popover-foreground/75"
								>
									{deployment.commitSha.slice(0, SHORT_SHA_LENGTH)}
								</span>
								<span className="min-w-0 flex-1 truncate text-[13px]">
									<span className="font-grotesk font-medium text-popover-foreground/85">
										{t(
											`appBuilder.publish.deploymentStatus.${deployment.status}`,
										)}
									</span>
									<span className="text-popover-foreground/50">
										{" · "}
										{formatRelativeTime(deployment.createdAt, locale)}
									</span>
								</span>
								<button
									type="button"
									disabled={isPublishDisabled}
									onClick={() => onRollback(deployment.id)}
									className={HISTORY_ACTION_CLASS}
								>
									<ArrowCounterClockwiseIcon
										aria-hidden
										weight="bold"
										className="size-3.5"
									/>
									{t("appBuilder.publish.rollback")}
								</button>
							</li>
						))}
					</HistoryList>
				) : null}
			</div>
			<FooterRow
				icon={LinkSimpleIcon}
				title={t("appBuilder.publish.customDomain")}
				action={
					customDomains.length > 0
						? t("appBuilder.publish.manageDomains")
						: t("appBuilder.publish.connectOne")
				}
				onClick={onConnectDomain}
			/>
		</>
	);
}

/** Copy and open-in-new-tab icon buttons shared by the subdomain and custom domain rows. */
function UrlRowActions({
	url,
	copyLabel,
	openLabel,
	onCopy,
}: {
	/** Full https URL to copy and open. */
	url: string;
	/** Accessible label for the copy button. */
	copyLabel: string;
	/** Accessible label for the external link. */
	openLabel: string;
	/** Copies `url` to the clipboard and shows feedback. */
	onCopy: (url: string) => void;
}) {
	return (
		<>
			<button
				type="button"
				aria-label={copyLabel}
				onClick={() => onCopy(url)}
				className={SUBDOMAIN_ICON_BUTTON_CLASS}
			>
				<CopyIcon aria-hidden weight="bold" className="size-3.5" />
			</button>
			<a
				href={url}
				target="_blank"
				rel="noopener noreferrer"
				aria-label={openLabel}
				className={SUBDOMAIN_ICON_BUTTON_CLASS}
			>
				<ArrowSquareOutIcon
					aria-hidden
					weight="bold"
					className="size-3.5 rtl:-scale-x-100"
				/>
			</a>
		</>
	);
}

/** Single-line validation feedback under the inline subdomain editor. */
function SlugVerdictLine({
	verdict,
	errorText,
}: {
	/** Active non-idle verdict from `publishSlugVerdict`. */
	verdict: Exclude<PublishSlugVerdict, "idle">;
	/** API error message shown when `verdict` is `"error"`. */
	errorText: string | null;
}) {
	const { t } = useTranslation();
	const labelByVerdict: Record<Exclude<PublishSlugVerdict, "idle">, string> = {
		checking: t("appBuilder.publish.slugChecking"),
		available: t("appBuilder.publish.slugAvailable"),
		invalid: t("appBuilder.publish.slugInvalid"),
		taken: t("appBuilder.publish.slugTaken"),
		reserved: t("appBuilder.publish.slugReserved"),
		blocked: t("appBuilder.publish.slugBlocked"),
		error: errorText ?? t("appBuilder.publish.errors.internal"),
	};

	return (
		<p
			role={
				verdict === "checking" || verdict === "available" ? "status" : "alert"
			}
			className={cn(
				"flex items-center gap-1.5 ps-9 text-xs leading-snug",
				verdict === "available"
					? "text-success-text"
					: verdict === "checking"
						? "text-popover-foreground/55"
						: "text-destructive",
			)}
		>
			{verdict === "checking" ? (
				<CircleNotchIcon
					aria-hidden
					weight="bold"
					className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
				/>
			) : verdict === "available" ? (
				<CheckIcon aria-hidden weight="bold" className="size-3 shrink-0" />
			) : null}
			<span>{labelByVerdict[verdict]}</span>
		</p>
	);
}

/**
 * Reads the Android builds and wires the mobile actions. The builds poll
 * only while this body is mounted. "Show QR" opens the Expo Go panel under
 * its row; the next open of the popover starts closed again.
 */
function PublishMobileBody({
	projectId,
}: {
	/** Route param of the open project. */
	projectId: string;
}) {
	const builds = useQuery(mobileBuildsQuery(projectId));
	const createBuild = useCreateMobileBuild(projectId);
	const cancelBuild = useCancelMobileBuild(projectId);
	const [isQrOpen, setIsQrOpen] = useState(false);

	// A failed poll keeps the last list on screen. Only a first load without a list shows the error.
	if (builds.data === undefined) {
		return (
			<BodyPlaceholder
				errorText={builds.isError ? getApiErrorMessage(builds.error) : null}
			/>
		);
	}

	return (
		<PublishMobileTargets
			isQrOpen={isQrOpen}
			onToggleQr={() => setIsQrOpen((open) => !open)}
			// Each mount of the panel mints a new phone link, so it mounts only while open.
			qrPanel={isQrOpen ? <ExpoGoPanel projectId={projectId} /> : null}
			android={{
				builds: builds.data.items,
				isStarting: createBuild.isPending,
				isCanceling: cancelBuild.isPending,
				// A new key per click. A second click while a build is live gets 409 MOBILE_BUILD_ACTIVE.
				onBuild: () => createBuild.mutate(crypto.randomUUID()),
				onCancel: (buildId) => cancelBuild.mutate(buildId),
			}}
		/>
	);
}

/** What the mobile targets show and do. PublishMobileBody fills it; the spec passes plain values. */
export type PublishMobileTargetsProps = {
	/** True while the Expo Go panel shows under the test-on-phone row. */
	isQrOpen: boolean;
	/** Shows or hides the Expo Go panel. */
	onToggleQr: () => void;
	/** The Expo Go panel with the QR code, or null while it is closed. */
	qrPanel: ReactNode;
	/** Builds and actions of the Android APK card. */
	android: AndroidBuildCardProps;
};

/**
 * The Android APK card, the backend note, and the test-on-phone row with
 * the Expo Go panel under it. No iOS row until WANDIT-284 builds iOS: a row
 * with mock testers misled users.
 */
export function PublishMobileTargets({
	isQrOpen,
	onToggleQr,
	qrPanel,
	android,
}: PublishMobileTargetsProps) {
	const { t } = useTranslation();

	return (
		<>
			<div className="flex flex-col gap-2.5 px-3 pb-3">
				<AndroidBuildCard {...android} />
				<p className="flex items-center gap-1.5 px-1 text-popover-foreground/55 text-xs">
					<CloudCheckIcon
						aria-hidden
						weight="duotone"
						className="size-4 shrink-0 text-popover-foreground/45"
					/>
					{t("appBuilder.publish.backendNote")}
				</p>
			</div>
			<FooterRow
				icon={QrCodeIcon}
				title={t("appBuilder.publish.testOnPhone")}
				note={t("appBuilder.publish.scanQr")}
				action={
					isQrOpen
						? t("appBuilder.publish.hideQr")
						: t("appBuilder.publish.showQr")
				}
				isExpanded={isQrOpen}
				onClick={onToggleQr}
			/>
			{isQrOpen ? (
				<div className="px-3 pb-3">
					<div className="rounded-[20px] border border-popover-foreground/[0.08] bg-paper p-3.5 dark:bg-white/[0.03]">
						{qrPanel}
					</div>
				</div>
			) : null}
		</>
	);
}

/**
 * Reads the desktop overview and wires the desktop actions. The overview
 * polls only while this body is mounted. The SmartScreen note (D34) and,
 * when macOS is on or a macOS link is live, the Gatekeeper note (D36) sit
 * under the card. The setup exe has no Authenticode signature, and Apple does
 * not notarize the macOS app.
 */
function PublishDesktopBody({
	project,
}: {
	/** The open project. `id` reads the overview; `name` fills the product name field of the first build. */
	project: AppProject;
}) {
	const { t } = useTranslation();
	const overview = useQuery(desktopOverviewQuery(project.id));
	const createBuild = useCreateDesktopBuild(project.id);
	const cancelBuild = useCancelDesktopBuild(project.id);
	const releaseBuild = useReleaseDesktopBuild(project.id);

	// A failed poll keeps the last overview on screen. Only a first load without an overview shows the error.
	if (overview.data === undefined) {
		return (
			<BodyPlaceholder
				errorText={overview.isError ? getApiErrorMessage(overview.error) : null}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-2.5 px-3 pb-3">
			<DesktopBuildCard
				app={overview.data.app}
				builds={overview.data.builds}
				projectName={project.name}
				suspension={overview.data.suspension}
				buildablePlatforms={overview.data.buildablePlatforms}
				isStarting={createBuild.isPending}
				isCanceling={cancelBuild.isPending}
				isReleasing={releaseBuild.isPending}
				// A new key per click. A second click while a build is live gets 409 DESKTOP_BUILD_ACTIVE.
				onBuild={(input) =>
					createBuild.mutate({ ...input, requestKey: crypto.randomUUID() })
				}
				onCancel={(buildId) => cancelBuild.mutate(buildId)}
				onRelease={(buildId) => releaseBuild.mutate(buildId)}
			/>
			<p className="flex items-start gap-1.5 px-1 text-popover-foreground/55 text-xs leading-snug">
				<ShieldWarningIcon
					aria-hidden
					weight="duotone"
					className="mt-px size-4 shrink-0 text-popover-foreground/45"
				/>
				{t("appBuilder.desktopBuilds.smartScreen")}
			</p>
			{/* A macOS link stays live when the flag turns macOS off. Its users still need the steps. */}
			{overview.data.buildablePlatforms.includes("macos") ||
			overview.data.app?.releases.macos.downloadUrl ? (
				<p className="flex items-start gap-1.5 px-1 text-popover-foreground/55 text-xs leading-snug">
					<ShieldWarningIcon
						aria-hidden
						weight="duotone"
						className="mt-px size-4 shrink-0 text-popover-foreground/45"
					/>
					{t("appBuilder.desktopBuilds.gatekeeper")}
				</p>
			) : null}
		</div>
	);
}

/**
 * The one row button at the foot of the popover, under a hairline: medallion,
 * title, note, and the action word. The action word is the accessible name;
 * the title and the note describe it.
 */
function FooterRow({
	icon: RowIcon,
	title,
	note,
	action,
	isExpanded,
	onClick,
}: {
	icon: Icon;
	title: string;
	/** A second line under the title. */
	note?: string;
	/** The ember word at the end, for example "Connect one". */
	action: string;
	/** Set only on a row that shows or hides a panel under it. True while the panel shows. */
	isExpanded?: boolean;
	onClick: () => void;
}) {
	const textId = useId();

	return (
		<div className="border-popover-foreground/[0.07] border-t p-1.5">
			<button
				type="button"
				aria-label={action}
				aria-describedby={textId}
				aria-expanded={isExpanded}
				onClick={onClick}
				className="group/footer flex w-full items-center gap-3 rounded-[14px] px-2.5 py-2 text-start outline-none transition-colors hover:bg-popover-foreground/[0.05] focus-visible:bg-popover-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring/50"
			>
				<span
					aria-hidden
					className="grid size-8 shrink-0 place-items-center rounded-full bg-popover-foreground/[0.05] text-popover-foreground/60 transition-colors group-hover/footer:text-primary"
				>
					<RowIcon weight="duotone" className="size-[18px]" />
				</span>
				<span id={textId} className="min-w-0 flex-1">
					<span className="block truncate font-grotesk font-medium text-sm">
						{title}
					</span>
					{note ? (
						<span className="block truncate text-popover-foreground/55 text-xs">
							{note}
						</span>
					) : null}
				</span>
				<span className="shrink-0 font-grotesk font-medium text-[13px] text-ember-text">
					{action}
				</span>
				<CaretRightIcon
					aria-hidden
					weight="bold"
					className="size-3.5 shrink-0 text-popover-foreground/40 rtl:-scale-x-100"
				/>
			</button>
		</div>
	);
}
