/**
 * The project route opens this page for a page project.
 * The workspace provider keeps the chat, editor and preview in sync.
 * Desktop uses a resizable split. A phone shows one pane at a time.
 */

import { Link } from "@tanstack/react-router";
import { Button } from "@wandit/ui/components/button";
import {
	ResizableHandle,
	ResizablePanel,
	ResizablePanelGroup,
	type ResizablePanelHandle,
} from "@wandit/ui/components/resizable";
import { TooltipProvider } from "@wandit/ui/components/tooltip";
import { useIsMobile } from "@wandit/ui/hooks/use-mobile";
import { cn } from "@wandit/ui/lib/utils";
import { MotionConfig } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Spark } from "@/components/logo";
import { ProjectStudio } from "@/components/project-studio";
import { useDomainCheckoutReturn } from "@/features/domains/lib/use-domain-checkout-return";
import { setSupportChatBubbleVisible } from "@/features/support";
import { useTranslation } from "@/lib/i18n";
import type { WorkspaceTab } from "../api/dto";
import { AssetsTab } from "../components/assets/assets-tab";
import { ChatPane } from "../components/chat/chat-pane";
import { LeadsTab } from "../components/leads/leads-tab";
import { MarketingTab } from "../components/marketing/marketing-tab";
import { EditPanel } from "../components/page/edit-panel";
import { PageTab } from "../components/page/page-tab";
import { PublishConfirmDialog } from "../components/publish/publish-confirm-dialog";
import { SettingsTab } from "../components/settings/settings-tab";
import { MainPaneHeader } from "../components/shell/main-pane-header";
import { WorkspaceHeader } from "../components/shell/workspace-header";
import { AiChatProvider } from "../lib/ai-chat-context";
import {
	readWorkspacePanelLayout,
	writeWorkspacePanelLayout,
} from "../lib/helpers";
import { useWorkspace, WorkspaceProvider } from "../lib/store";
import { PageEditorProvider, usePageEditor } from "../lib/use-page-editor";

/** The editor and both panes share one chat stream for each project. */
export default function WorkspacePage({
	projectId,
	tab,
}: {
	projectId: string;
	tab: WorkspaceTab;
}) {
	const isMobile = useIsMobile();
	useDomainCheckoutReturn(projectId);

	return (
		<WorkspaceProvider
			key={projectId}
			projectId={projectId}
			tab={tab}
			isMobile={isMobile}
		>
			{/* The editor and ONE AI SDK chat instance wrap both left panes. Their
			    CSS swap must never remount the live stream or inspector state. */}
			<PageEditorProvider>
				<AiChatProvider projectId={projectId}>
					<WorkspaceLayout isMobile={isMobile} />
				</AiChatProvider>
			</PageEditorProvider>
		</WorkspaceProvider>
	);
}

function WorkspaceLayout({ isMobile }: { isMobile: boolean }) {
	const { tab, projectMissing } = useWorkspace();
	const { mode, requestMode } = usePageEditor();

	// Leaving the Page tab while targeting/editing hands the mode back to
	// browse — otherwise the left pane would keep the edit panel (chat
	// unreachable) steering a now-hidden preview. The dirty guard inside
	// requestMode turns this into the discard confirm when unsaved edits
	// exist; cancelling it keeps editing (the user can return to the Page
	// tab), confirming discards and restores the chat.
	useEffect(() => {
		if (tab !== "page" && mode !== "browse") requestMode("browse");
	}, [tab, mode, requestMode]);

	// On phones the chat/edit overlay fills the screen and its composer sits
	// at the bottom, exactly where the fixed live-chat launcher renders.
	// Hide the launcher here; the sidebar "Support" action still opens it.
	useEffect(() => {
		if (!isMobile) return;
		setSupportChatBubbleVisible(false);
		return () => setSupportChatBubbleVisible(true);
	}, [isMobile]);

	if (projectMissing) return <ProjectNotFound />;

	return (
		<TooltipProvider>
			<MotionConfig reducedMotion="user">
				<ProjectStudio>
					<WorkspaceHeader />
					<div className="relative z-10 min-h-0 flex-1">
						{isMobile ? <MobileSplit tab={tab} /> : <DesktopSplit tab={tab} />}
					</div>
					<PublishConfirmDialog />
				</ProjectStudio>
			</MotionConfig>
		</TooltipProvider>
	);
}

function MobileSplit({ tab }: { tab: WorkspaceTab }) {
	const { chatOpen } = useWorkspace();
	const editor = usePageEditor();
	const editing = editor.mode === "edit";
	return (
		<div className="relative h-full min-h-0">
			{/* One overlay slot, edit wins over chat: the edit panel mirrors the
			    chat's full-screen behavior; both stay mounted (CSS toggle) so the
			    composer draft, chat scroll and streams survive the swap. Closing
			    via the panel's X reveals the preview (browse mode). */}
			<div
				className={cn(
					"absolute inset-0 z-30",
					!(chatOpen || editing) && "hidden",
				)}
			>
				<div className={cn("h-full", editing && "hidden")}>
					<ChatPane />
				</div>
				<div className={cn("h-full", !editing && "hidden")}>
					<EditPanel />
				</div>
			</div>
			<div className="h-full px-1.5 pb-1.5" inert={chatOpen || editing}>
				<WorkspaceMain tab={tab} />
			</div>
		</div>
	);
}

// The default width fits the composer on one line. On a tablet its controls can wrap.
const DEFAULT_CHAT_WIDTH = "430px";
// The smallest desktop split leaves 42 percent of a 768 px screen for the chat.
const MIN_CHAT_WIDTH = "320px";

function DesktopSplit({ tab }: { tab: WorkspaceTab }) {
	const { chatOpen, setChatOpenState } = useWorkspace();
	const editor = usePageEditor();
	const editing = editor.mode === "edit";
	// Edit (Modifier) swaps the LEFT pane's content from chat to the edit
	// panel — so the pane must be open whenever editing, even if the chat was
	// collapsed; leaving edit falls back to the persisted chatOpen state.
	const paneOpen = chatOpen || editing;
	const chatPanelRef = useRef<ResizablePanelHandle>(null);

	// Button-driven open/close (from the store) imperatively drives the panel;
	// drag-driven collapse/expand is synced back via onLayoutChanged below.
	useEffect(() => {
		const panel = chatPanelRef.current;
		if (!panel) return;
		if (paneOpen && panel.isCollapsed()) panel.expand();
		if (!paneOpen && !panel.isCollapsed()) panel.collapse();
	}, [paneOpen]);

	return (
		<ResizablePanelGroup
			orientation="horizontal"
			// The iframe must not capture a pointer during a drag across the preview.
			className="has-[[data-separator=active]]:[&_iframe]:pointer-events-none"
			defaultLayout={readWorkspacePanelLayout()}
			onLayoutChanged={(layout, meta) => {
				// isUserInteraction is only true for a real pointer/keyboard drag —
				// unlike onResize, it never fires for programmatic collapse/expand
				// or the animation frames those produce, so it's safe to trust here.
				if (!meta.isUserInteraction) return;
				// While editing, paneOpen never transitions, so the expand effect
				// above could not recover from a drag-collapse: edit mode would be
				// stranded with a zero-width panel (and chatOpen would desync from
				// the physical pane on exit). Snap the pane back open instead and
				// skip persisting the transient collapsed layout.
				if (editing && (layout.chat ?? 0) === 0) {
					chatPanelRef.current?.expand();
					return;
				}
				writeWorkspacePanelLayout(layout);
				// While editing, the pane shows the edit panel — a drag-resize
				// must not rewrite the user's persisted chat preference.
				if (editing) return;
				const collapsed = (layout.chat ?? 0) === 0;
				if (collapsed === chatOpen) setChatOpenState(!collapsed);
			}}
		>
			<ResizablePanel
				id="chat"
				defaultSize={chatOpen ? DEFAULT_CHAT_WIDTH : "0%"}
				minSize={MIN_CHAT_WIDTH}
				maxSize="42%"
				collapsible
				collapsedSize="0%"
				panelRef={chatPanelRef}
				className="overflow-hidden"
			>
				{/* Chat and edit panel both stay MOUNTED (CSS toggle) so the
				    composer draft, chat scroll and streams survive the swap. */}
				<div className="h-full pe-1">
					<div className={cn("h-full", editing && "hidden")}>
						<ChatPane />
					</div>
					<div className={cn("h-full", !editing && "hidden")}>
						<EditPanel className="bg-background" />
					</div>
				</div>
			</ResizablePanel>
			{/* The grip stays clear of the preview corners. */}
			<ResizableHandle
				className={cn(
					"bg-transparent after:inset-y-auto after:h-9 after:w-[3px] after:rounded-full after:bg-stone/70 after:transition-colors data-[separator=active]:after:bg-ember data-[separator=hover]:after:bg-muted-foreground data-[separator=keyboard]:after:bg-ember",
					!paneOpen && "hidden",
				)}
			/>
			<ResizablePanel id="main" minSize="40%">
				<div className={cn("h-full pe-3 pb-3", paneOpen ? "ps-1" : "ps-3")}>
					<WorkspaceMain tab={tab} />
				</div>
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}

function WorkspaceMain({ tab }: { tab: WorkspaceTab }) {
	// Bumping the key remounts the preview iframe — the header's reload
	// control lives outside PageTab, so the key is owned here.
	const [pageReloadKey, setPageReloadKey] = useState(0);

	return (
		<main className="@container/main relative flex h-full min-h-0 w-full flex-col overflow-hidden rounded-[18px] border bg-card shadow-raised">
			<MainPaneHeader
				tab={tab}
				onReloadPage={() => setPageReloadKey((key) => key + 1)}
			/>
			{/* Page stays mounted across tab switches so the preview iframe
			    keeps its state. */}
			<div
				className={cn(
					"h-full min-h-0 flex-col",
					tab === "page" ? "flex" : "hidden",
				)}
			>
				<PageTab reloadKey={pageReloadKey} />
			</div>
			{tab === "assets" ? (
				<div className="flex min-h-0 flex-1 flex-col">
					<AssetsTab />
				</div>
			) : null}
			{tab === "marketing" ? (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<MarketingTab />
				</div>
			) : null}
			{tab === "leads" ? (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<LeadsTab />
				</div>
			) : null}
			{tab === "settings" ? (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<SettingsTab />
				</div>
			) : null}
		</main>
	);
}

function ProjectNotFound() {
	const { t } = useTranslation();
	return (
		<div className="grid h-svh place-items-center bg-background">
			<div className="flex flex-col items-center gap-3 text-center">
				<span className="grid size-11 place-items-center rounded-full border border-primary/25 bg-card">
					<Spark className="size-4 text-primary/60" />
				</span>
				<h1 className="font-display font-semibold text-xl">
					{t("workspace.notFound.title")}
				</h1>
				<p className="text-muted-foreground text-sm">
					{t("workspace.notFound.body")}
				</p>
				<Button asChild variant="secondary" className="mt-2">
					<Link to="/dashboard">{t("workspace.notFound.cta")}</Link>
				</Button>
			</div>
		</div>
	);
}
