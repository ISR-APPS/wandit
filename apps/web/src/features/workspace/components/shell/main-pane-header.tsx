/**
 * WorkspaceMain puts the project tabs and current view controls in this bar.
 * A collapsed chat reopens through the workspace store.
 */

import { Button } from "@wandit/ui/components/button";
import { Separator } from "@wandit/ui/components/separator";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { PanelLeftOpen } from "lucide-react";

import { useTranslation } from "@/lib/i18n";
import type { WorkspaceTab } from "../../api/dto";
import { useWorkspace } from "../../lib/store";
import { MarketingControls } from "../marketing/marketing-controls";
import { PageControls } from "../page/page-toolbar";
import { WorkspaceTabs } from "./workspace-tabs";

/** The actions wrap below the tabs when the preview pane gets narrow. */
export function MainPaneHeader({
	tab,
	onReloadPage,
}: {
	tab: WorkspaceTab;
	onReloadPage: () => void;
}) {
	const { t } = useTranslation();
	const { chatOpen, toggleChat } = useWorkspace();

	return (
		<div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b bg-card @min-[600px]/main:px-3 px-2 py-2">
			{!chatOpen ? (
				<>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								variant="ghost"
								size="icon-sm"
								onClick={toggleChat}
								aria-label={t("workspace.chat.expand")}
							>
								<PanelLeftOpen className="size-4 rtl:-scale-x-100" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">
							{t("workspace.chat.expand")}
						</TooltipContent>
					</Tooltip>
					<Separator
						orientation="vertical"
						className="data-[orientation=vertical]:h-4"
					/>
				</>
			) : null}

			<WorkspaceTabs />

			<div className="ms-auto flex min-w-0 @max-[560px]/main:basis-full items-center @max-[560px]/main:justify-center gap-2 empty:hidden">
				{tab === "page" ? <PageControls onReload={onReloadPage} /> : null}
				{tab === "marketing" ? <MarketingControls /> : null}
			</div>
		</div>
	);
}
