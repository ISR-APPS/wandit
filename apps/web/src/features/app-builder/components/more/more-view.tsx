/**
 * More view of the app builder: the section nav on the start side and the
 * open panel on the other side. The nav moves above the panel when the split leaves little room.
 * Every panel renders inside panel-shell.tsx, which draws its icon tile and
 * its title; a Cloud panel renders through cloud/cloud-panel-content.tsx.
 * The `code` panel is different. The code screen of code/code-view.tsx
 * replaces the nav and the shell. Its Back button returns to the last panel.
 * Rendered by pages/app-builder-page.tsx, which keeps it mounted while
 * hidden. A project viewer gets a note in place of the AI and Security
 * panels. The Security panel sends its turns through the page, and the
 * Integrations panel uses the GitHub Update pull of the page. The MCP panel
 * body comes from the coding-agents feature.
 */

import { InfoIcon } from "@phosphor-icons/react/Info";
import { useQueryClient } from "@tanstack/react-query";
import type { SecurityFixTarget } from "@wandit/contracts";
import { cn } from "@wandit/ui/lib/utils";
import { type ReactNode, useEffect, useState } from "react";

import { ProjectConnectSteps } from "@/features/coding-agents";
import { hasProjectRole } from "@/features/project-sharing";
import { type TranslationKey, useTranslation } from "@/lib/i18n";
import { appBuilderKeys } from "../../api/app-builder.queries";
import type { AppProject } from "../../api/dto";
import type {
	CloudPanel,
	MorePanel,
	ProjectPanel,
	ShellPanel,
} from "../../lib/constants";
import { isCloudPanel, resolvePanel } from "../../lib/helpers";
import { CloudPanelContent } from "../cloud/cloud-panel-content";
import type { LogsFilter } from "../cloud/logs-panel";
import { CodeView } from "../code/code-view";
import { loadCodeEditor } from "../code/code-viewer";
import { AiPanel } from "./ai-panel";
import { AppStoresPanel } from "./app-stores-panel";
import { DomainsPanel } from "./domains-panel";
import { EmptyPanel } from "./empty-panel";
import {
	type GithubUpdateControl,
	IntegrationsPanel,
} from "./integrations-panel";
import { MoreNav } from "./more-nav";
import { PANEL_CARD_CLASS, PanelMessage, PanelShell } from "./panel-shell";
import { PaymentsPanel } from "./payments-panel";
import { type SecurityFixRequest, SecurityPanel } from "./security-panel";
import { SettingsPanel } from "./settings-panel";
import { SignInPanel } from "./sign-in-panel";

/** Props of MoreView. The page owns the open panel through `?panel=`. */
export type MoreViewProps = {
	project: AppProject;
	/** Open panel, already resolved by resolvePanel in the page for the kind and the Cloud gate. `code` opens the code screen. */
	panel: ProjectPanel;
	/** True while the More view is on screen. The view stays mounted, so every Cloud query and the AI status wait for it. */
	isActive: boolean;
	/** True when the nav shows the Backend group. The page reads it from useCloudTabEnabled. */
	showBackendGroup: boolean;
	/** Opens chat with an editable AI feature request. */
	onInsertDraft: (text: string) => void;
	onSelectPanel: (panel: ProjectPanel) => void;
	/** Open file of the code screen, from `?file=` of the URL. Undefined opens the default file of the snapshot. */
	codeFilePath: string | undefined;
	/** Writes a file pick of the code screen to `?file=`. */
	onSelectCodeFile: (path: string) => void;
	/** True while a builder turn runs, from useBuilderThread. The code screen polls for the files while a turn sets up the sandbox. */
	isTurnRunning: boolean;
	/** False while the chat loads or a turn runs. The Security panel disables its scan and Fix buttons then. */
	canSendTurn: boolean;
	/** Security scan findings actively being fixed by the running turn, or null when idle. */
	fixingSecurityScan: SecurityFixTarget | null;
	/** Sends the `security_scan` turn of the Security panel and opens the chat. */
	onRunSecurityScan: () => void;
	/** Sends a build turn that asks the AI to fix security findings, and opens the chat. */
	onAskSecurityFix: (request: SecurityFixRequest) => void;
	/** The Update pull of the page. The chat banner uses the same one, and a success reloads the preview. */
	githubUpdate: GithubUpdateControl;
};

/** Panels that are not built yet. Each one shows the Soon state with its own action label. */
type EmptyMorePanel = Extract<MorePanel, "analytics">;

const EMPTY_PANEL_CTA: Record<EmptyMorePanel, TranslationKey> = {
	analytics: "appBuilder.panels.analytics.cta",
};

/**
 * The nav and one open panel, or the code screen. Also keeps the filter that
 * Logs opens with after "View logs", and the last panel that is not `code`.
 */
export function MoreView({
	project,
	panel,
	isActive,
	showBackendGroup,
	onInsertDraft,
	onSelectPanel,
	codeFilePath,
	onSelectCodeFile,
	isTurnRunning,
	canSendTurn,
	fixingSecurityScan,
	onRunSecurityScan,
	onAskSecurityFix,
	githubUpdate,
}: MoreViewProps) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	// The filter Logs opens with. "View logs" of the Functions panel sets it; a nav click clears it.
	const [logsFilter, setLogsFilter] = useState<LogsFilter | undefined>(
		undefined,
	);
	const isCodeOpen = panel === "code";
	// The panel under the code screen. The nav and the shell stay mounted with
	// it, so a SQL draft survives Database, Code, Back. Back returns to it.
	const [shellPanel, setShellPanel] = useState<ShellPanel>(() =>
		panel === "code"
			? // SAFETY: with no request, resolvePanel returns its fallback, "database" or "analytics" (lib/helpers.ts).
				(resolvePanel(project.kind, undefined, showBackendGroup) as ShellPanel)
			: panel,
	);
	if (panel !== "code" && panel !== shellPanel) setShellPanel(panel);
	// The code screen mounts at its first open on screen, then stays mounted.
	// So the open folders, the search, and the editor survive. While hidden it
	// does not poll, but a turn end still refetches its snapshot. So the next
	// open shows the new files at once.
	const isCodeActive = isCodeOpen && isActive;
	const [hasOpenedCode, setHasOpenedCode] = useState(false);
	if (isCodeActive && !hasOpenedCode) setHasOpenedCode(true);
	// The shell panels read their data only while they are on screen.
	const isShellActive = isActive && !isCodeOpen;

	// The CodeMirror chunk downloads while More is on screen, before the first open of the code screen.
	useEffect(() => {
		if (!isActive) return;
		loadCodeEditor().catch(() => {
			// A failed early download only loses the head start: the lazy
			// editor fails the same way, and its error boundary in
			// code-viewer.tsx shows the message and reports it.
		});
	}, [isActive]);

	// The mounted code screen does not refetch at a reopen. The 30 s default
	// staleTime (lib/query-client.ts) can hide a head that another client moved.
	// So each time the code screen comes on screen, the snapshot refetches.
	// The answer is a cheap 304.
	useEffect(() => {
		if (!isCodeActive) return;
		// cancelRefetch false: at the first open, this call joins the fetch of the mount.
		// A failed refetch goes to the query state; CodeView keeps the last good data.
		void queryClient.refetchQueries(
			{ queryKey: appBuilderKeys.code(project.id), exact: true },
			{ cancelRefetch: false },
		);
	}, [isCodeActive, queryClient, project.id]);

	function selectFromNav(next: ProjectPanel) {
		setLogsFilter(undefined);
		onSelectPanel(next);
	}

	function renderMorePanel(
		morePanel: Exclude<ShellPanel, CloudPanel>,
	): ReactNode {
		switch (morePanel) {
			case "analytics":
				return <EmptyPanel ctaLabel={t(EMPTY_PANEL_CTA[morePanel])} />;
			case "ai":
				// Every AI key route needs the editor role, the GET too. A viewer gets a note and no API call.
				return hasProjectRole(project.access, "editor") ? (
					<AiPanel
						project={project}
						isActive={isShellActive}
						onInsertDraft={onInsertDraft}
						onOpenSettings={() => selectFromNav("settings")}
					/>
				) : (
					<PanelMessage
						icon={InfoIcon}
						text={t("sharing.readOnly.editorsOnly")}
					/>
				);
			case "security":
				// The scan route and the report route need the editor role. The findings show weak spots.
				return hasProjectRole(project.access, "editor") ? (
					<SecurityPanel
						projectId={project.id}
						isActive={isShellActive}
						canSendTurn={canSendTurn}
						fixingScan={fixingSecurityScan}
						onRunScan={onRunSecurityScan}
						onAskFix={onAskSecurityFix}
					/>
				) : (
					<PanelMessage
						icon={InfoIcon}
						text={t("sharing.readOnly.editorsOnly")}
					/>
				);
			case "signIn":
				return <SignInPanel projectId={project.id} />;
			case "payments":
				return <PaymentsPanel />;
			case "integrations":
				return (
					<IntegrationsPanel
						project={project}
						isActive={isShellActive}
						githubUpdate={githubUpdate}
					/>
				);
			case "mcp":
				return (
					<section className={cn(PANEL_CARD_CLASS, "p-5 sm:p-6")}>
						<ProjectConnectSteps projectId={project.id} />
					</section>
				);
			case "domains":
				return <DomainsPanel projectId={project.id} access={project.access} />;
			case "appStores":
				return <AppStoresPanel projectId={project.id} />;
			case "settings":
				return (
					<SettingsPanel
						project={project}
						// Without the Backend group the Secrets panel does not open, so Settings hides its link.
						onOpenSecrets={
							showBackendGroup ? () => selectFromNav("secrets") : undefined
						}
					/>
				);
			default: {
				// The compiler fails here when MORE_PANELS gains a panel without a case above.
				const unhandled: never = morePanel;
				return unhandled;
			}
		}
	}

	return (
		<div className="@container/more h-full min-h-0">
			{/* Hidden, not unmounted, while the code screen shows. */}
			{/* The panel needs enough room for tables even on a desktop with a wide chat. */}
			<div
				className={cn(
					"h-full min-h-0 @min-[740px]/more:flex-row flex-col",
					isCodeOpen ? "hidden" : "flex",
				)}
			>
				<div className="scroll-warm @min-[740px]/more:w-52 shrink-0 overflow-x-auto @min-[740px]/more:overflow-y-auto @min-[740px]/more:border-e border-b @min-[740px]/more:border-b-0 @min-[740px]/more:p-3 p-2">
					<MoreNav
						kind={project.kind}
						active={shellPanel}
						showBackendGroup={showBackendGroup}
						onSelect={selectFromNav}
					/>
				</div>
				<div className="scroll-warm min-w-0 flex-1 overflow-y-auto bg-sand @min-[580px]/more:p-7 @min-[960px]/more:p-10 px-4 py-6">
					<PanelShell panel={shellPanel}>
						{isCloudPanel(shellPanel) ? (
							<CloudPanelContent
								projectId={project.id}
								isActive={isShellActive}
								panel={shellPanel}
								logsFilter={logsFilter}
								onViewFunctionLogs={(slug) => {
									// The logs route has no function filter. A function log line
									// holds the function URL, so a search on the slug finds its calls.
									// LIMIT: the search also finds a longer slug that holds this one.
									// Upgrade: a function id filter on the logs route (log_attributes['function_id']).
									setLogsFilter({ source: "functions", search: slug });
									onSelectPanel("logs");
								}}
							/>
						) : (
							renderMorePanel(shellPanel)
						)}
					</PanelShell>
				</div>
			</div>
			{hasOpenedCode ? (
				// The code screen fills the More view: no shell, no padding, no max width.
				<div className={cn("h-full min-h-0", !isCodeOpen && "hidden")}>
					<CodeView
						projectId={project.id}
						filePath={codeFilePath}
						onSelectFile={onSelectCodeFile}
						isTurnRunning={isTurnRunning}
						onBack={() => onSelectPanel(shellPanel)}
						isActive={isCodeActive}
					/>
				</div>
			) : null}
		</div>
	);
}
