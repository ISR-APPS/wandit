/**
 * WorkspacePage puts the project switcher and account actions above both panes.
 * The header reads the active chat for feedback and opens the publish popover.
 */

import { Link } from "@tanstack/react-router";
import { Button } from "@wandit/ui/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { GraduationCap, Zap } from "lucide-react";

import {
	ProjectHeaderSpark,
	ProjectHomeLink,
	ProjectRewards,
} from "@/components/project-studio";
import { UserMenu } from "@/features/auth";
import {
	useBillingModal,
	useBillingWalletQuery,
	usePurchasesEnabled,
} from "@/features/billing";
import { CreditsChip } from "@/features/credits";
import { FeedbackButton } from "@/features/feedback";
import { useWorkspace } from "@/features/workspaces";
import { WorkspaceSwitcher } from "@/features/workspaces/components/workspace-switcher";
import { useTranslation } from "@/lib/i18n";
import { useSharedAiChat } from "../../lib/ai-chat-context";
import { ProjectSwitcher } from "./project-switcher";
import { PublishButton } from "./publish-button";

/** The top bar of the V1 project screen. It needs the shared AI chat context for the feedback button. */
export function WorkspaceHeader() {
	const { t } = useTranslation();
	const { chatId } = useSharedAiChat();
	return (
		<header className="studio-bar @container/pagebar relative z-40 flex h-28 shrink-0 flex-wrap content-center items-center gap-x-1 gap-y-2 px-3 sm:gap-x-2 sm:px-6 md:h-18 md:flex-nowrap">
			<ProjectHomeLink label={t("workspace.backToDashboard")} />
			<WorkspaceSwitcher className="hidden h-8 w-14 shrink-0 rounded-xl border-0 bg-transparent text-[13px] text-muted-foreground md:flex md:max-lg:gap-1 lg:w-28 xl:w-36 md:max-lg:[&>.truncate]:sr-only" />
			<div className="flex min-w-0 flex-1 md:contents">
				<ProjectSwitcher />
			</div>

			<ProjectHeaderSpark />
			<ProjectRewards />
			<div className="flex shrink-0 items-center gap-1 text-muted-foreground max-md:basis-full sm:gap-1.5">
				<span className="me-2 hidden items-center gap-1.5 text-xs 2xl:flex">
					<span aria-hidden className="size-1.5 rounded-full bg-success" />
					{t("workspace.autosaved")}
				</span>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button asChild size="icon-sm" variant="ghost">
							<Link to="/academy" aria-label={t("academy.navLabel")}>
								<GraduationCap className="size-4" aria-hidden />
							</Link>
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("academy.navLabel")}</TooltipContent>
				</Tooltip>
				{/* The feedback label stays in its tooltip to leave room for the project name. */}
				<div className="[&_[data-feedback-widget]>span]:hidden [&_[data-feedback-widget]]:size-8 [&_[data-feedback-widget]]:border-0 [&_[data-feedback-widget]]:px-0">
					<FeedbackButton chatId={chatId} />
				</div>
				<span
					aria-hidden
					className="mx-1 h-4 w-px bg-border max-md:ms-auto max-md:bg-transparent"
				/>
				<CreditsChip className="@max-[460px]/pagebar:size-8 max-w-36 justify-center rounded-xl border-transparent bg-muted px-2 tabular-nums hover:border-border md:max-xl:size-8 xl:max-w-48 2xl:max-w-60 @max-[460px]/pagebar:[&>span:not([aria-hidden])]:sr-only md:max-xl:[&>span:not([aria-hidden])]:sr-only [&>span]:truncate" />
				<TopupButton />
				<PublishButton />
				<UserMenu />
			</div>
		</header>
	);
}

/**
 * Compact "Top up" button next to Publish. Only a billing owner with no top-up yet sees it.
 * A paid owner tops up from the credits chip. app-sidebar.tsx holds the same rule.
 */
function TopupButton() {
	const { t } = useTranslation();
	const { openTopup } = useBillingModal();
	const { actorCanManageBilling, isPersonal } = useWorkspace();
	const purchasesEnabled = usePurchasesEnabled();
	const walletQuery = useBillingWalletQuery();
	// Wait for the wallet: a top-up call to action that flashes at a paying customer is worse than a late one.
	const visible =
		(isPersonal || actorCanManageBilling) &&
		purchasesEnabled !== false &&
		walletQuery.data?.isPaidOwner === false;

	if (!visible) {
		return null;
	}

	return (
		<Button
			type="button"
			size="sm"
			variant="secondary"
			title={t("workspace.topup")}
			className="h-8 text-[13px] text-foreground max-xl:size-8 max-xl:has-[>svg]:px-0"
			onClick={() => openTopup("workspace_header")}
		>
			<Zap className="text-ember-text" aria-hidden />
			<span className="max-xl:sr-only">{t("workspace.topup")}</span>
		</Button>
	);
}
