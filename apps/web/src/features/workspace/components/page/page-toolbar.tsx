/**
 * MainPaneHeader shows the version, viewport and edit actions for the page preview.
 * The workspace store selects the version. The page editor checks mode changes for unsaved edits.
 */

import { Button } from "@wandit/ui/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";
import {
	Crosshair,
	ExternalLink,
	Loader2,
	Monitor,
	Pencil,
	RefreshCw,
	Smartphone,
} from "lucide-react";
import type * as React from "react";

import { useTranslation } from "@/lib/i18n";
import { getVersionHtml } from "../../api/pages.services";
import { openHtmlInNewTab } from "../../lib/helpers";
import { useWorkspace, type Viewport } from "../../lib/store";
import { usePageEditor } from "../../lib/use-page-editor";
import { VersionSwitcher } from "./version-switcher";

function IconAction({
	label,
	onClick,
	pressed,
	disabled,
	className,
	children,
}: {
	label: string;
	onClick: () => void;
	/** Only the edit and target buttons keep a mode active. */
	pressed?: boolean;
	disabled?: boolean;
	className?: string;
	children: React.ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={label}
					aria-pressed={pressed}
					onClick={onClick}
					disabled={disabled}
					className={cn(
						"size-8 text-muted-foreground hover:text-foreground",
						pressed !== undefined &&
							"@min-[1060px]/main:w-auto gap-1.5 @min-[1060px]/main:px-2 text-[13px] aria-pressed:bg-ember/10 aria-pressed:text-ember-text",
						className,
					)}
				>
					{children}
					{pressed !== undefined ? (
						<span className="@min-[1060px]/main:inline hidden">{label}</span>
					) : null}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}

/** A historical version keeps its preview controls but locks the edit actions. */
export function PageControls({ onReload }: { onReload: () => void }) {
	const { t } = useTranslation();
	const {
		viewport,
		setViewport,
		previewVersion,
		serverActiveVersion,
		isPreviewingHistorical,
		isGenerating,
		pendingVersionNumber,
	} = useWorkspace();
	const editor = usePageEditor();

	const openInNewTab = () => {
		if (!previewVersion) return;
		// Versions are immutable; open the same one currently on the canvas.
		void getVersionHtml(previewVersion.id).then(({ html }) =>
			openHtmlInNewTab(html),
		);
	};

	const viewportButton = (
		target: Viewport,
		label: string,
		icon: React.ReactNode,
	) => (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					type="button"
					aria-label={label}
					aria-pressed={viewport === target}
					onClick={() => setViewport(target)}
					className={cn(
						"grid h-7 w-8 place-items-center rounded-xl text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
						viewport === target
							? "bg-night text-spark shadow-key dark:bg-spark dark:text-night"
							: "hover:text-foreground",
					)}
				>
					{icon}
				</button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);

	return (
		<div className="flex flex-wrap items-center justify-center gap-1">
			{isGenerating ? (
				<span
					title={t("workspace.page.generatingTitle", {
						n: pendingVersionNumber,
					})}
					className="flex items-center gap-1.5 rounded-lg bg-ember/10 px-2 py-1 text-ember-text text-xs"
				>
					<Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
					<span className="@max-[990px]/main:sr-only">
						{t("workspace.page.generatingTitle", { n: pendingVersionNumber })}
					</span>
				</span>
			) : null}

			<VersionSwitcher />

			<div className="mx-1 flex items-center gap-0.5 rounded-[14px] bg-muted p-0.5">
				{viewportButton(
					"desktop",
					t("workspace.page.viewportDesktop"),
					<Monitor className="size-4" />,
				)}
				{viewportButton(
					"mobile",
					t("workspace.page.viewportMobile"),
					<Smartphone className="size-4" />,
				)}
			</div>
			{/* Historical versions keep the controls visible but disabled so the
			    read-only state is explicit. A build only blocks ENTERING a mode —
			    exiting must stay possible if one starts mid-edit. */}
			{previewVersion ? (
				<>
					<IconAction
						label={
							editor.mode === "select"
								? t("workspace.page.editor.done")
								: t("workspace.page.editor.target")
						}
						onClick={() =>
							editor.requestMode(editor.mode === "select" ? "browse" : "select")
						}
						disabled={
							isPreviewingHistorical ||
							!serverActiveVersion ||
							(isGenerating && editor.mode !== "select")
						}
						pressed={editor.mode === "select"}
					>
						<Crosshair className="size-4" />
					</IconAction>
					<IconAction
						label={
							editor.mode === "edit"
								? t("workspace.page.editor.done")
								: t("workspace.page.editor.edit")
						}
						onClick={() =>
							editor.requestMode(editor.mode === "edit" ? "browse" : "edit")
						}
						disabled={
							isPreviewingHistorical ||
							!serverActiveVersion ||
							(isGenerating && editor.mode !== "edit")
						}
						pressed={editor.mode === "edit"}
					>
						<Pencil className="size-4" />
					</IconAction>
				</>
			) : null}
			{/* Refresh/open always target the resolved canvas version. */}
			<IconAction
				label={t("workspace.page.refresh")}
				onClick={onReload}
				disabled={!previewVersion}
				className="hidden sm:inline-flex"
			>
				<RefreshCw className="size-4" />
			</IconAction>
			<IconAction
				label={t("workspace.page.openInNewTab")}
				onClick={openInNewTab}
				disabled={!previewVersion}
				className="hidden sm:inline-flex"
			>
				<ExternalLink className="size-4" />
			</IconAction>
		</div>
	);
}
