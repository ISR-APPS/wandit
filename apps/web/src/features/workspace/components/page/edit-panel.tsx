// Left-pane edit panel — replaces the chat in the left pane while the editor
// is in "edit" (Modifier) mode; workspace-page.tsx CSS-toggles the two so both
// stay mounted (composer draft, chat scroll and streams survive). Content is
// the former inspector rail, stretched to the pane's full width: element panel
// on top when something is targeted, then a [Thème | Données] tab switcher.
// Tokens are parsed from the CANONICAL html once per version — pending edits
// overlay in the panels. The header X hands back to browse mode through
// requestMode, so the dirty-state discard confirm comes free from the
// provider.

import { PaletteIcon } from "@phosphor-icons/react/Palette";
import { Button } from "@wandit/ui/components/button";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@wandit/ui/components/tabs";
import { useIsMobile } from "@wandit/ui/hooks/use-mobile";
import { cn } from "@wandit/ui/lib/utils";
import { Loader2, X } from "lucide-react";
import { useMemo, useState } from "react";

import { Spark } from "@/components/logo";
import { KeycapButton } from "@/features/landing";
import { useTranslation } from "@/lib/i18n";
import { useVersionHtmlQuery } from "../../api/pages.queries";
import { parsePageTheme } from "../../lib/preview-editor/parse-tokens";
import { useWorkspace } from "../../lib/store";
import { usePageEditor } from "../../lib/use-page-editor";
import { DataPanel } from "./data-panel";
import { EditorWorkingState, ElementPanel } from "./element-panel";
import { ThemePanel } from "./theme-panel";

// Keep the active tab distinct even when the user changes the colors of the preview.
const TAB_CLASS =
	"rounded-[12px] font-grotesk font-semibold text-[13px] data-[state=active]:bg-night data-[state=active]:text-paper dark:data-[state=active]:bg-spark dark:data-[state=active]:text-night";

/** The panel stays mounted while the user switches between the chat and the theme editor. */
export function EditPanel({ className }: { className?: string }) {
	const { t } = useTranslation();
	const { previewVersion } = useWorkspace();
	const editor = usePageEditor();
	const isMobile = useIsMobile();
	const [tab, setTab] = useState<"theme" | "data">("theme");

	// This is a cache hit — PreviewStage already fetched the resolved canvas.
	const htmlQuery = useVersionHtmlQuery(previewVersion?.id);
	const html = htmlQuery.data?.html ?? "";

	const pageTheme = useMemo(
		() =>
			html
				? parsePageTheme(html)
				: ({ tokens: {}, colorScheme: null } as const),
		[html],
	);

	return (
		<aside
			className={cn(
				"flex h-full min-h-0 w-full flex-col overflow-hidden bg-card",
				className,
			)}
		>
			<div className="relative isolate mx-3 flex shrink-0 items-center gap-3 overflow-hidden rounded-2xl bg-night px-3.5 py-3 text-paper dark:bg-card">
				<Spark className="pointer-events-none absolute -end-6 -z-10 size-36 -rotate-12 fill-none stroke-spark/20 [stroke-width:1.5px] [&_path]:[vector-effect:non-scaling-stroke]" />
				<span className="grid size-9 shrink-0 place-items-center rounded-xl bg-spark text-night">
					<PaletteIcon weight="duotone" className="size-5" aria-hidden />
				</span>
				<span className="min-w-0 flex-1 font-bold font-grotesk text-lg leading-tight tracking-tight rtl:tracking-normal">
					{t("workspace.page.editor.panelTitle")}
				</span>
				<Button
					variant="ghost"
					size="icon-sm"
					className="bg-white/10 text-paper hover:bg-white/20 hover:text-paper focus-visible:ring-spark dark:hover:bg-white/20"
					aria-label={t("workspace.page.editor.closePanel")}
					onClick={() => editor.requestMode("browse")}
				>
					<X className="size-4" />
				</Button>
			</div>
			<div
				data-slot="edit-panel-body"
				aria-busy={editor.isAskAiDispatching}
				className="scroll-warm min-h-0 flex-1 overflow-y-auto overscroll-contain"
			>
				{editor.isAskAiDispatching ? <EditorWorkingState /> : null}
				<div
					hidden={editor.isAskAiDispatching}
					inert={editor.isAskAiDispatching ? true : undefined}
				>
					{editor.selection ? <ElementPanel /> : null}
					<Tabs
						value={tab}
						onValueChange={(next) => setTab(next === "data" ? "data" : "theme")}
						className="gap-0"
					>
						<div className="px-3.5 pt-3.5">
							<TabsList className="w-full rounded-[14px] border-0 bg-muted">
								<TabsTrigger value="theme" className={TAB_CLASS}>
									{t("workspace.page.editor.theme")}
								</TabsTrigger>
								<TabsTrigger value="data" className={TAB_CLASS}>
									{t("workspace.page.editor.data")}
								</TabsTrigger>
							</TabsList>
						</div>
						<TabsContent value="theme">
							<ThemePanel
								baseTokens={pageTheme.tokens}
								colorScheme={pageTheme.colorScheme}
							/>
						</TabsContent>
						<TabsContent value="data">
							<DataPanel html={html} />
						</TabsContent>
					</Tabs>
				</div>
			</div>
			{/* The phone overlay covers the save bar. PageTab still owns the discard dialog. */}
			{!editor.isAskAiDispatching && isMobile && editor.dirtyCount > 0 ? (
				<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-card px-3.5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
					<span className="text-muted-foreground text-xs">
						{t("workspace.page.editor.changesCount", {
							count: editor.dirtyCount,
						})}
					</span>
					<div className="flex items-center gap-1.5">
						<Button
							variant="ghost"
							size="sm"
							className="h-9"
							disabled={editor.isSaving}
							onClick={() => editor.openDiscardPrompt(null)}
						>
							{t("workspace.page.editor.discard")}
						</Button>
						<KeycapButton
							type="button"
							size="sm"
							className="focus-visible:outline-night dark:focus-visible:outline-white"
							disabled={editor.isSaving}
							onClick={() => void editor.save()}
						>
							{editor.isSaving ? (
								<Loader2 className="size-3.5 animate-spin" aria-hidden />
							) : null}
							{t("workspace.page.editor.save")}
						</KeycapButton>
					</div>
				</div>
			) : null}
		</aside>
	);
}
