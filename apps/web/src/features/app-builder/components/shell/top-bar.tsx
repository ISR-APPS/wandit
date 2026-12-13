/**
 * The two halves of the top bar of the app builder. ProjectBar holds the
 * project controls: back link, project menu, version history, and the chat
 * expand button. WorkBar holds the view switcher, the referral button,
 * the Share button, the Publish popover, and the user menu. A project viewer
 * sees History without Restore, and no Publish.
 * It shows no credit balance. Billing opens from the user menu.
 * On phones, chat joins Preview and More because it covers the selected work view.
 * Rendered by pages/app-builder-page.tsx, which owns every value shown
 * here and places each half over its card.
 */

import { ChatCircleIcon } from "@phosphor-icons/react/ChatCircle";
import { EyeIcon } from "@phosphor-icons/react/Eye";
import { GiftIcon } from "@phosphor-icons/react/Gift";
import { SidebarSimpleIcon } from "@phosphor-icons/react/SidebarSimple";
import { SquaresFourIcon } from "@phosphor-icons/react/SquaresFour";
import { Button } from "@wandit/ui/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";
import { type ReactNode, useState } from "react";

import {
	ProjectHeaderSpark,
	ProjectHomeLink,
} from "@/components/project-studio";
import { UserMenu } from "@/features/auth";
import { hasProjectRole, ShareButton } from "@/features/project-sharing";
import {
	ReferralDialog,
	useUserReferralsEnabled,
} from "@/features/user-referrals";
import { useTranslation } from "@/lib/i18n";
import type { AppProject } from "../../api/dto";
import type { BuilderView } from "../../lib/constants";
import { ProjectMenu } from "./project-menu";
import { PublishPopover } from "./publish-popover";
import { SegmentedControl } from "./segmented-control";
import { VersionsPopover } from "./versions-popover";

/** When the desktop chat collapses, its project actions move above the preview. */
export type ProjectBarProps = {
	/** The open project, from appProjectQuery in the page. */
	project: AppProject;
	/** Desktop shows the expand button when chat closes. Phones keep chat in the view switcher. */
	chatOpen: boolean;
	/** Opens the chat card. The collapse button lives in the card header. */
	onExpandChat: () => void;
	/** Sha of the commit the live web app runs, from the publish status in the page. Null when nothing is live. */
	liveCommitSha: string | null;
	/** Runs after a restore succeeds. The page mints a new preview token with it. */
	onRestored: () => void;
};

/** On desktop this half sits over the chat card. While the chat is closed it moves to the main card. */
export function ProjectBar({
	project,
	chatOpen,
	onExpandChat,
	liveCommitSha,
	onRestored,
}: ProjectBarProps) {
	const { t } = useTranslation();

	return (
		// The project title can shrink when the work controls share the row.
		<div
			className={cn(
				"@container/project flex min-w-0 flex-1 items-center gap-0.5 sm:gap-1",
				!chatOpen && "md:flex-initial md:basis-80 md:ps-3",
			)}
		>
			<ProjectHomeLink label={t("appBuilder.topBar.backToDashboard")} />
			<ProjectMenu project={project} />
			<span className="ms-auto flex shrink-0 items-center gap-0.5">
				{/* Every width shows it: a phone user must be able to list and restore versions too. */}
				<VersionsPopover
					projectId={project.id}
					liveCommitSha={liveCommitSha}
					onRestored={onRestored}
					// Product rule: a restore needs the editor role (workspaces-sharing.md 2.2).
					canRestore={hasProjectRole(project.access, "editor")}
				/>
				{chatOpen ? null : (
					<IconAction label={t("appBuilder.topBar.expandChat")}>
						<Button
							variant="ghost"
							size="icon-sm"
							className={cn(TOOLBAR_ICON_BUTTON_CLASS, "max-md:hidden")}
							onClick={onExpandChat}
						>
							{/* In RTL the chat sits on the right, so the icon mirrors. */}
							<SidebarSimpleIcon aria-hidden className="rtl:-scale-x-100" />
						</Button>
					</IconAction>
				)}
			</span>
		</div>
	);
}

/** Props of WorkBar. The page passes them; ViewSwitcher reuses the view fields. */
export type WorkBarProps = {
	/** The open project, from appProjectQuery in the page. */
	project: AppProject;
	/** The open view: `preview` or `more`. The page reads it from `?view=` of the URL. */
	view: BuilderView;
	/** Writes the picked view to `?view=` of the URL. The view switcher calls it. */
	onChangeView: (view: BuilderView) => void;
	/** Only phones show one pane at a time. The page keeps the chat state outside the URL. */
	mobileChat?: { isOpen: boolean; onOpenChange: (open: boolean) => void };
	/** True when the chat can take a message. Passed to the publish popover for "Ask the AI to fix". */
	canAskFix: boolean;
	/** Sends one chat message and opens the chat. The publish popover sends the gate findings with it. */
	onAskFix: (text: string) => void;
};

/** On desktop this half sits over the main card. A drag of the split moves it with the card. */
export function WorkBar({
	project,
	view,
	onChangeView,
	mobileChat,
	canAskFix,
	onAskFix,
}: WorkBarProps) {
	return (
		<div className="flex shrink-0 items-center gap-1 sm:gap-2 md:grow">
			<ViewSwitcher
				view={view}
				onChangeView={onChangeView}
				mobileChat={mobileChat}
			/>
			<ProjectHeaderSpark />
			<div className="ms-auto flex shrink-0 items-center @min-[500px]/work:gap-2 gap-1">
				<ReferralEntry />
				{/* An older API sends no access and has no sharing routes. */}
				{project.access === undefined ? null : (
					<ShareButton projectId={project.id} projectName={project.name} />
				)}
				{/* Product rule: publish needs the editor role (workspaces-sharing.md). The API refuses a viewer too. */}
				{hasProjectRole(project.access, "editor") ? (
					<PublishPopover
						project={project}
						canAskFix={canAskFix}
						onAskFix={onAskFix}
					/>
				) : null}
				<UserMenu />
			</div>
		</div>
	);
}

/** The gift button opens the referral dialog. Small screens keep this action in the account menu. */
function ReferralEntry() {
	const { t } = useTranslation();
	const isUserReferralsEnabled = useUserReferralsEnabled();
	const [isDialogOpen, setIsDialogOpen] = useState(false);

	// Product rule: the entry shows only while the admin switch of the referral program is on.
	if (!isUserReferralsEnabled) return null;

	return (
		<>
			<IconAction label={t("userReferrals.entry.button")}>
				<Button
					variant="ghost"
					size="icon-sm"
					onClick={() => setIsDialogOpen(true)}
					className={cn(TOOLBAR_ICON_BUTTON_CLASS, "@max-[480px]/work:hidden")}
				>
					<GiftIcon aria-hidden weight="duotone" />
				</Button>
			</IconAction>
			<ReferralDialog open={isDialogOpen} onOpenChange={setIsDialogOpen} />
		</>
	);
}

/** Props of ViewSwitcher: the same open view and change handler that WorkBar gets from the page. */
export type ViewSwitcherProps = Pick<
	WorkBarProps,
	"view" | "onChangeView" | "mobileChat"
>;

/** A phone shows the open pane as selected, even when chat covers a preview that stays mounted. */
export function ViewSwitcher({
	view,
	onChangeView,
	mobileChat,
}: ViewSwitcherProps) {
	const { t } = useTranslation();

	return (
		<SegmentedControl<BuilderView | "chat">
			ariaLabel={t("appBuilder.topBar.viewsAriaLabel")}
			value={mobileChat?.isOpen ? "chat" : view}
			onChange={(next) => {
				// On phones the chat must leave the screen before the selected work view becomes visible.
				mobileChat?.onOpenChange(next === "chat");
				if (next !== "chat") onChangeView(next);
			}}
			className="bg-cream/45 @max-[520px]/work:[&_button]:w-8 @max-[520px]/work:[&_button]:px-0 @max-[520px]/work:[&_span]:sr-only"
			options={[
				...(mobileChat
					? [
							{
								value: "chat" as const,
								label: t("appBuilder.chat.title"),
								icon: ChatCircleIcon,
								iconOnly: true,
							},
						]
					: []),
				{
					value: "preview",
					label: t("appBuilder.views.preview"),
					icon: EyeIcon,
					iconOnly: Boolean(mobileChat),
				},
				{
					value: "more",
					label: t("appBuilder.views.more"),
					icon: SquaresFourIcon,
					iconOnly: Boolean(mobileChat),
				},
			]}
		/>
	);
}

/** The preview, chat, code and log tools use the same hover and open states. */
export const TOOLBAR_ICON_BUTTON_CLASS =
	"size-8 rounded-xl text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground disabled:opacity-40 [&_svg:not([class*='size-'])]:size-[18px]";

/**
 * Wraps one icon button with its tooltip. The label is also the accessible
 * name. The Code view header uses it too.
 */
export function IconAction({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild aria-label={label}>
				{children}
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}
