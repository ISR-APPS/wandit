/**
 * WorkspacePage puts the project switcher and account actions above both panes.
 * The header reads the active chat for feedback and opens the publish popover.
 */

import { GiftIcon } from "@phosphor-icons/react/Gift";
import { Link } from "@tanstack/react-router";
import { Button } from "@wandit/ui/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { GraduationCap, Zap } from "lucide-react";
import { useState } from "react";

import {
	ProjectHeaderSpark,
	ProjectHomeLink,
} from "@/components/project-studio";
import { UserMenu } from "@/features/auth";
import {
	useBillingModal,
	useBillingWalletQuery,
	usePurchasesEnabled,
} from "@/features/billing";
import { CreditsChip } from "@/features/credits";
import { FeedbackButton } from "@/features/feedback";
import {
	ReferralDialog,
	useUserReferralsEnabled,
} from "@/features/user-referrals";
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
		<header className="studio-bar @container/pagebar relative z-40 flex h-18 shrink-0 items-center gap-1 px-3 sm:gap-2 sm:px-6">
			<ProjectHomeLink label={t("workspace.backToDashboard")} />
			<WorkspaceSwitcher className="hidden h-8 w-28 shrink-0 rounded-xl border-0 bg-transparent text-[13px] text-muted-foreground md:flex lg:w-36" />
			<ProjectSwitcher />

			<ProjectHeaderSpark />
			<div className="ms-auto flex shrink-0 items-center gap-1 text-muted-foreground sm:gap-1.5">
				<span className="me-3 hidden items-center gap-1.5 text-xs xl:flex">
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
				<ReferralEntry />
				<span aria-hidden className="mx-1 hidden h-4 w-px bg-border sm:block" />
				<CreditsChip className="@max-[460px]/pagebar:size-8 max-w-40 justify-center rounded-xl border-transparent bg-muted px-2 tabular-nums hover:border-border sm:max-w-60 @max-[460px]/pagebar:[&>span:not([aria-hidden])]:sr-only [&>span]:truncate" />
				<TopupButton />
				<PublishButton />
				<UserMenu />
			</div>
		</header>
	);
}

/** The "Earn free credits" button of the header. It opens the referral dialog and keeps the open state. */
function ReferralEntry() {
	const { t } = useTranslation();
	const isUserReferralsEnabled = useUserReferralsEnabled();
	const [isDialogOpen, setIsDialogOpen] = useState(false);

	// Product rule: the entry shows only while the admin switch of the referral program is on.
	if (!isUserReferralsEnabled) return null;

	return (
		<>
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("userReferrals.entry.button")}
						onClick={() => setIsDialogOpen(true)}
						// The account menu also contains this action on phones.
						className="hidden md:inline-flex"
					>
						<GiftIcon weight="duotone" className="size-4" aria-hidden />
					</Button>
				</TooltipTrigger>
				<TooltipContent side="bottom">
					{t("userReferrals.entry.button")}
				</TooltipContent>
			</Tooltip>
			<ReferralDialog open={isDialogOpen} onOpenChange={setIsDialogOpen} />
		</>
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
			className="h-8 text-[13px] text-foreground max-lg:size-8 max-lg:has-[>svg]:px-0"
			onClick={() => openTopup("workspace_header")}
		>
			<Zap className="text-ember-text" aria-hidden />
			<span className="max-lg:sr-only">{t("workspace.topup")}</span>
		</Button>
	);
}
