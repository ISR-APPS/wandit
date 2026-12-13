// PageControls opens the history menu for the current preview.
// The workspace store changes the preview without changing the live version.

import { Badge } from "@wandit/ui/components/badge";
import { Button } from "@wandit/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@wandit/ui/components/dropdown-menu";
import { Check, ChevronDown } from "lucide-react";

import { useTranslation } from "@/lib/i18n";
import { relativeTime } from "@/lib/relative-time";
import { useWorkspace } from "../../lib/store";

/** The menu marks the live and latest versions independently. */
export function VersionSwitcher() {
	const { t } = useTranslation();
	const { versions, previewVersion, serverActiveVersion, selectVersion } =
		useWorkspace();

	if (!previewVersion) return null;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					title={t("workspace.page.versionsMenuLabel")}
					size="sm"
					className="gap-1.5 bg-muted text-foreground has-[>svg]:px-2.5 aria-expanded:bg-accent"
				>
					<span dir="ltr" className="font-mono text-xs tabular-nums">
						{t("workspace.page.versionShort", { n: previewVersion.number })}
					</span>
					<ChevronDown className="size-3.5 text-muted-foreground" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-72">
				<DropdownMenuLabel className="text-muted-foreground text-xs">
					{t("workspace.page.versionsMenuLabel")}
				</DropdownMenuLabel>
				<div className="max-h-80 overflow-y-auto">
					{[...versions].reverse().map((version) => (
						<DropdownMenuItem
							key={version.id}
							onSelect={() => selectVersion(version)}
							className="gap-2.5"
						>
							<span
								dir="ltr"
								className="rounded-md border bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
							>
								v{version.number}
							</span>
							<div className="min-w-0 flex-1">
								<p dir="auto" className="truncate text-sm">
									{version.label ??
										t("workspace.page.versionShort", { n: version.number })}
								</p>
								<p className="font-mono text-[10px] text-muted-foreground">
									{relativeTime(version.createdAt)}
								</p>
							</div>
							{version.isLive ? (
								<Badge variant="success" className="font-mono text-[10px]">
									{t("workspace.page.liveBadge")}
								</Badge>
							) : null}
							{version.id === serverActiveVersion?.id ? (
								<Badge variant="outline" className="font-mono text-[10px]">
									{t("workspace.page.latestSuffix")}
								</Badge>
							) : null}
							{version.id === previewVersion.id ? (
								<Check className="size-4 shrink-0 text-primary" />
							) : null}
						</DropdownMenuItem>
					))}
				</div>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
