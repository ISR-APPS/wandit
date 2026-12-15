/**
 * MoreView mounts this panel inside PanelShell for project editors.
 * It reads the AI status, confirms key changes and opens chat drafts for review.
 */

import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { WarningCircleIcon } from "@phosphor-icons/react/WarningCircle";
import { useQuery } from "@tanstack/react-query";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@wandit/ui/components/alert-dialog";
import { Button } from "@wandit/ui/components/button";
import { Skeleton } from "@wandit/ui/components/skeleton";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@wandit/ui/components/tabs";
import { cn } from "@wandit/ui/lib/utils";
import { useState } from "react";
import { toast } from "sonner";

import { getApiErrorMessage } from "@/lib/api-client";
import { formatDate, useTranslation } from "@/lib/i18n";
import {
	type AppAiKeyAction,
	useChangeAppAiKey,
} from "../../api/app-ai.mutations";
import { appAiStatusQuery } from "../../api/app-ai.queries";
import type { AppProject } from "../../api/dto";
import { CLOUD_DATE_TIME_FORMAT } from "../../lib/constants";
import { AiFeatures, AiModelBrowser } from "./ai-panel-features";
import { AiLimits, AiSpending, AiTotals } from "./ai-panel-spending";
import {
	PANEL_CARD_CLASS,
	PANEL_CARD_ROW_CLASS,
	PANEL_CARD_TITLE_CLASS,
	PANEL_HINT_CLASS,
	PANEL_PRIMARY_BUTTON_CLASS,
	PANEL_SECONDARY_BUTTON_CLASS,
	PANEL_TABS_LIST_CLASS,
	PANEL_TABS_TRIGGER_CLASS,
	PanelChip,
	PanelMessage,
} from "./panel-shell";

const TABS = ["overview", "features", "spending", "settings"] as const;

/** MoreView keeps the current panel mounted when the preview covers it. */
export type AiPanelProps = {
	project: AppProject;
	/** Fetch status only while the panel is visible. */
	isActive: boolean;
	/** Open the chat without sending the request. */
	onInsertDraft: (text: string) => void;
	onOpenSettings: () => void;
};

/** Key changes require confirmation in both the status card and Settings. */
export function AiPanel({
	project,
	isActive,
	onInsertDraft,
	onOpenSettings,
}: AiPanelProps) {
	const { t, locale, dir } = useTranslation();
	const status = useQuery(appAiStatusQuery(project.id, isActive));
	const change = useChangeAppAiKey(project.id);
	const [tab, setTab] = useState("overview");
	const browse = () => setTab("features");
	// The dialog keeps the last action while it closes, so its text does not
	// go blank during the close animation.
	const [confirmAction, setConfirmAction] = useState<AppAiKeyAction>("enable");
	const [isConfirmOpen, setIsConfirmOpen] = useState(false);

	// A failed refetch keeps the last status on screen. Only a first load without data shows the error.
	if (status.data === undefined) {
		return status.isError ? (
			<PanelMessage
				icon={WarningCircleIcon}
				text={getApiErrorMessage(status.error)}
			/>
		) : (
			<Skeleton className="h-[260px] rounded-[20px] bg-night/[0.06] dark:bg-white/[0.07]" />
		);
	}

	const {
		enabled,
		keyUpdatedAt,
		lastUsedAt,
		todayCredits,
		dayCapCredits,
		monthCredits,
		monthCapCredits,
	} = status.data;
	// Either limit stops calls. A zero limit keeps calls paused after the reset.
	const paused =
		(dayCapCredits !== null && todayCredits >= dayCapCredits) ||
		monthCredits >= monthCapCredits;
	const blocked = dayCapCredits === 0 || monthCapCredits === 0;

	function askConfirm(action: AppAiKeyAction) {
		setConfirmAction(action);
		setIsConfirmOpen(true);
	}

	function actionButton(
		action: AppAiKeyAction,
		label = t(`appBuilder.ai.actions.${action}`),
	) {
		return (
			<Button
				variant={action === "enable" ? "default" : "outline"}
				className={
					action === "enable"
						? PANEL_PRIMARY_BUTTON_CLASS
						: PANEL_SECONDARY_BUTTON_CLASS
				}
				disabled={change.isPending}
				onClick={() => askConfirm(action)}
			>
				{change.isPending && change.variables === action ? (
					<CircleNotchIcon aria-hidden weight="bold" className="animate-spin" />
				) : null}
				{label}
			</Button>
		);
	}

	return (
		<>
			<section className={cn(PANEL_CARD_CLASS, "space-y-3 p-5")}>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="min-w-0 flex-[1_1_14rem] space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<h2 className={PANEL_CARD_TITLE_CLASS}>
								{t("appBuilder.ai.title")}
							</h2>
							<PanelChip tone={enabled ? "success" : "neutral"}>
								{t(enabled ? "appBuilder.ai.on" : "appBuilder.ai.off")}
							</PanelChip>
						</div>
						<p className={PANEL_HINT_CLASS}>{t("appBuilder.ai.howItWorks")}</p>
						{lastUsedAt ? (
							<p className={cn(PANEL_HINT_CLASS, "text-xs tabular-nums")}>
								{t("appBuilder.ai.lastUsed", {
									date: formatDate(lastUsedAt, locale, CLOUD_DATE_TIME_FORMAT),
								})}
							</p>
						) : null}
					</div>
					{!enabled ? actionButton("enable", t("appBuilder.ai.turnOn")) : null}
				</div>
				{enabled && paused ? (
					<p
						role="status"
						className="flex items-start gap-2 rounded-lg bg-spark/15 p-3 text-[13px] text-foreground"
					>
						<WarningCircleIcon
							aria-hidden
							className="size-5 shrink-0 text-ember-text"
							weight="duotone"
						/>
						{t(blocked ? "appBuilder.ai.blocked" : "appBuilder.ai.paused")}
					</p>
				) : null}
			</section>
			<Tabs
				dir={dir}
				value={tab}
				onValueChange={setTab}
				className="min-w-0 gap-4"
			>
				<div className="scroll-warm overflow-x-auto">
					<TabsList
						aria-label={t("appBuilder.panels.ai.title")}
						className={PANEL_TABS_LIST_CLASS}
					>
						{TABS.map((name) => (
							<TabsTrigger
								key={name}
								className={PANEL_TABS_TRIGGER_CLASS}
								value={name}
							>
								{t(`appBuilder.ai.tabs.${name}`)}
							</TabsTrigger>
						))}
					</TabsList>
				</div>
				<TabsContent value="overview" className="space-y-4">
					<AiTotals status={status.data} overview />
					<AiLimits status={status.data} project={project} />
					<AiFeatures onInsertDraft={onInsertDraft} onBrowse={browse} />
				</TabsContent>
				<TabsContent value="features" className="space-y-4">
					<p className={PANEL_HINT_CLASS}>{t("appBuilder.ai.review")}</p>
					<AiFeatures onInsertDraft={onInsertDraft} />
					<AiModelBrowser status={status.data} />
				</TabsContent>
				<TabsContent value="spending" className="space-y-4">
					<AiSpending status={status.data} onBrowse={browse} />
				</TabsContent>
				<TabsContent value="settings">
					<section className={cn(PANEL_CARD_CLASS, "space-y-4 p-5")}>
						<div className="flex items-center gap-2">
							<h2 className={PANEL_CARD_TITLE_CLASS}>
								{t("appBuilder.ai.gateway")}
							</h2>
							<PanelChip tone={enabled ? "success" : "neutral"}>
								{t(enabled ? "appBuilder.ai.on" : "appBuilder.ai.off")}
							</PanelChip>
						</div>
						<div className={cn(PANEL_HINT_CLASS, "space-y-1 leading-relaxed")}>
							<p>{t("appBuilder.ai.keySafety")}</p>
							<p>{t("appBuilder.ai.noCredits")}</p>
							{enabled && keyUpdatedAt ? (
								<p className="tabular-nums">
									{t("appBuilder.ai.keyUpdated", {
										date: formatDate(
											keyUpdatedAt,
											locale,
											CLOUD_DATE_TIME_FORMAT,
										),
									})}
								</p>
							) : null}
						</div>
						<div className="flex flex-wrap gap-3">
							{enabled ? (
								<>
									{actionButton("rotate")}
									{actionButton("disable")}
								</>
							) : (
								actionButton("enable")
							)}
						</div>
						<div
							className={cn(
								PANEL_CARD_ROW_CLASS,
								"flex flex-wrap items-center justify-between gap-3 pt-4",
							)}
						>
							<p className={PANEL_HINT_CLASS}>
								{t("appBuilder.ai.builderLimits")}
							</p>
							<Button
								variant="outline"
								className={PANEL_SECONDARY_BUTTON_CLASS}
								onClick={onOpenSettings}
							>
								{t("appBuilder.ai.openSettings")}
							</Button>
						</div>
					</section>
				</TabsContent>
			</Tabs>
			<AlertDialog open={isConfirmOpen} onOpenChange={setIsConfirmOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{t(`appBuilder.ai.confirm.${confirmAction}.title`)}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{t(`appBuilder.ai.confirm.${confirmAction}.description`)}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>
							{t("appBuilder.ai.confirm.cancel")}
						</AlertDialogCancel>
						<AlertDialogAction
							variant={confirmAction === "disable" ? "destructive" : "default"}
							onClick={() =>
								change.mutate(confirmAction, {
									onSuccess: () =>
										toast.success(
											t(`appBuilder.ai.confirm.${confirmAction}.done`),
										),
								})
							}
						>
							{t(`appBuilder.ai.actions.${confirmAction}`)}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
