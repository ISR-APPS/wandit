/**
 * AiPanel uses these totals, limits and daily spending details from the status query.
 * Settings supplies the permission check and the shared limit editor.
 */
import { ChartBarIcon } from "@phosphor-icons/react/ChartBar";
import { type AppAiStatus, centiCreditsToCredits } from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import { cn } from "@wandit/ui/lib/utils";
import { useState } from "react";
import { formatCreditAmount } from "@/features/credits";
import { useWorkspace } from "@/features/workspaces";
import {
	formatDate,
	formatNumber,
	type Locale,
	useTranslation,
} from "@/lib/i18n";
import type { AppProject } from "../../api/dto";
import { CLOUD_EMPTY_CELL } from "../../lib/constants";
import { SegmentedControl } from "../shell/segmented-control";
import {
	AI_MODELS,
	buildDailyUsageSeries,
	modelGroups,
} from "./ai-panel-catalog";
import {
	PANEL_CARD_CLASS,
	PANEL_CARD_ROW_CLASS,
	PANEL_CARD_TITLE_CLASS,
	PANEL_FIELD_LABEL_CLASS,
	PANEL_HINT_CLASS,
	PANEL_SECONDARY_BUTTON_CLASS,
	PanelChip,
	PanelMessage,
} from "./panel-shell";
import { canManageCaps, SpendingLimits } from "./settings-panel";

function credits(amount: number, locale: Locale) {
	// The gateway counts centi-credits. The formatter accepts whole and fractional credits.
	return formatCreditAmount(centiCreditsToCredits(amount), locale);
}

/** Overview includes calls. Spending compares today's credits with yesterday's credits. */
export function AiTotals({
	status,
	overview = false,
}: {
	status: AppAiStatus;
	overview?: boolean;
}) {
	const { t, locale } = useTranslation();
	const today = {
		label: t(overview ? "appBuilder.ai.usedToday" : "appBuilder.ai.today"),
		amount: status.todayCredits,
	};
	const month = {
		label: t(overview ? "appBuilder.ai.monthCredits" : "appBuilder.ai.month"),
		amount: status.monthCredits,
	};
	const allTime = {
		label: t("appBuilder.ai.allTime"),
		amount: status.allTimeCredits,
	};
	const totals = overview
		? [
				today,
				month,
				{
					label: t("appBuilder.ai.monthRequests"),
					calls: status.monthRequests,
				},
				allTime,
			]
		: [
				today,
				{
					label: t("appBuilder.ai.yesterday"),
					amount: status.yesterdayCredits,
				},
				month,
				allTime,
			];
	return (
		<dl className="grid @min-[580px]/more:grid-cols-4 grid-cols-2 gap-2">
			{totals.map((total) => (
				<div
					key={total.label}
					className={cn(
						PANEL_CARD_CLASS,
						"flex flex-col justify-between gap-1 px-3 py-3",
					)}
				>
					<dt className={PANEL_HINT_CLASS}>{total.label}</dt>
					<dd className="flex flex-wrap items-baseline gap-x-1 font-grotesk font-semibold text-lg tabular-nums [overflow-wrap:anywhere]">
						{"calls" in total ? (
							formatNumber(total.calls, locale)
						) : (
							<>
								{credits(total.amount, locale)}
								<span className={cn(PANEL_HINT_CLASS, "font-normal text-xs")}>
									{t("appBuilder.settings.creditsUnit")}
								</span>
							</>
						)}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** Read-only editors see the same progress and reset times as the project owner. */
export function AiLimits({
	project,
	status,
}: {
	project: AppProject;
	status: AppAiStatus;
}) {
	const { t, locale } = useTranslation();
	const { actorCanManageWorkspace } = useWorkspace();
	const canEdit = canManageCaps(project.access, actorCanManageWorkspace);
	const [editing, setEditing] = useState(false);
	const limits = [
		{
			label: t("appBuilder.ai.dailyLimit"),
			spent: status.todayCredits,
			cap: status.dayCapCredits,
			reset: status.dayResetsAt,
		},
		{
			label: t("appBuilder.ai.monthlyLimit"),
			spent: status.monthCredits,
			cap: status.monthCapCredits,
			reset: status.monthResetsAt,
		},
	];
	return (
		<section className={cn(PANEL_CARD_CLASS, "space-y-4 p-5")}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className={PANEL_CARD_TITLE_CLASS}>
					{t("appBuilder.settings.limitsTitle")}
				</h2>
				{canEdit ? (
					<Button
						size="sm"
						variant="outline"
						className={PANEL_SECONDARY_BUTTON_CLASS}
						aria-expanded={editing}
						onClick={() => setEditing(!editing)}
					>
						{t(editing ? "appBuilder.settings.cancel" : "appBuilder.ai.edit")}
					</Button>
				) : null}
			</div>
			{limits.map(({ label, spent, cap, reset }) => {
				// A zero budget blocks every call. An absent budget has no percentage.
				const ratio = cap === null ? null : cap === 0 ? 1 : spent / cap;
				// Round down so the label never shows a reached limit before the gateway blocks calls.
				const percent =
					ratio === null
						? null
						: new Intl.NumberFormat(locale, {
								style: "percent",
								roundingMode: "floor",
							}).format(ratio);
				// Warn at four fifths of the budget while calls can still run.
				const warning = ratio !== null && ratio >= 0.8;
				return (
					<div
						key={label}
						className={cn(PANEL_CARD_ROW_CLASS, "space-y-2 pt-4 tabular-nums")}
					>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<h3 className={PANEL_FIELD_LABEL_CLASS}>{label}</h3>
							<div className="flex flex-wrap items-center gap-2 text-sm">
								{cap === null ? (
									<>
										{credits(spent, locale)}{" "}
										{t("appBuilder.settings.creditsUnit")}
										<PanelChip>{t("appBuilder.ai.unlimited")}</PanelChip>
									</>
								) : (
									<>
										{t("appBuilder.ai.spent", {
											used: credits(spent, locale),
											cap: credits(cap, locale),
										})}
										<PanelChip
											tone={
												spent >= cap
													? "danger"
													: warning
														? "warning"
														: "neutral"
											}
										>
											{percent}
										</PanelChip>
									</>
								)}
							</div>
						</div>
						<div
							aria-hidden
							className="h-1.5 overflow-hidden rounded-full bg-muted"
						>
							{ratio !== null ? (
								<div
									className={cn(
										"h-full rounded-full",
										ratio >= 1
											? "bg-destructive"
											: warning
												? "bg-spark"
												: "bg-ember",
									)}
									// The bar stops at full width even when charges exceed the cap.
									style={{ width: `${Math.min(1, ratio) * 100}%` }}
								/>
							) : null}
						</div>
						<div
							className={cn(
								PANEL_HINT_CLASS,
								"flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs",
							)}
						>
							{cap !== null ? (
								<span>
									{t("appBuilder.ai.remaining", {
										amount: credits(Math.max(0, cap - spent), locale),
									})}
								</span>
							) : null}
							<span>
								{t("appBuilder.ai.resets", {
									date: formatDate(reset, locale, {
										dateStyle: "medium",
										timeStyle: "short",
										timeZone: "UTC",
									}),
								})}
							</span>
						</div>
					</div>
				);
			})}
			{!canEdit ? (
				<p className={PANEL_HINT_CLASS}>
					{t(
						project.access?.workspace.kind === "personal"
							? "appBuilder.ai.ownerOnly"
							: "appBuilder.ai.managersOnly",
					)}
				</p>
			) : editing ? (
				<div className={PANEL_CARD_ROW_CLASS}>
					<SpendingLimits
						projectId={project.id}
						onAiSaved={() => setEditing(false)}
					/>
				</div>
			) : null}
		</section>
	);
}

function DailyChart({ status }: { status: AppAiStatus }) {
	const { t, locale } = useTranslation();
	const [period, setPeriod] = useState<"week" | "month">("week");
	// The gateway provides a rolling 30-day history, independent of the calendar month.
	const days = period === "week" ? 7 : 30;
	const [selected, setSelected] = useState<string | null>(null);
	// Use the server day so a local clock change cannot move the last bar.
	const today = new Date(Date.parse(status.dayResetsAt) - 1);
	const points = buildDailyUsageSeries(status.dailyUsage, days, today);
	const peak = Math.max(1, ...points.map((point) => point.credits));
	const current =
		points.find((point) => point.date === selected) ?? points[days - 1];
	const dateLabel = (date: string) =>
		formatDate(date, locale, {
			month: "short",
			day: "numeric",
			timeZone: "UTC",
		});
	const details = (point: typeof current) =>
		t("appBuilder.ai.dayDetails", {
			date: dateLabel(point.date),
			amount: credits(point.credits, locale),
			requests: formatNumber(point.requests, locale),
		});
	return (
		<section className={cn(PANEL_CARD_CLASS, "space-y-4 p-5")}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className={PANEL_CARD_TITLE_CLASS}>
					{t("appBuilder.ai.dailyUsage")}
				</h2>
				<SegmentedControl
					ariaLabel={t("appBuilder.ai.dailyUsage")}
					options={[
						{ value: "week", label: t("appBuilder.ai.week") },
						{ value: "month", label: t("appBuilder.ai.monthWindow") },
					]}
					value={period}
					onChange={(value) => {
						setPeriod(value);
						setSelected(null);
					}}
				/>
			</div>
			<p className="font-grotesk text-sm tabular-nums">{details(current)}</p>
			<div>
				<div className="flex h-32 items-end border-b">
					{points.map((point) => (
						<button
							key={point.date}
							type="button"
							aria-label={details(point)}
							aria-pressed={current.date === point.date}
							onFocus={() => setSelected(point.date)}
							onMouseEnter={() => setSelected(point.date)}
							onClick={() => setSelected(point.date)}
							className="group flex h-full min-w-0 flex-1 items-end justify-center rounded-sm hover:bg-muted focus-visible:outline-ring"
						>
							{/* A baseline mark keeps an empty day visible and easy to find with the keyboard. */}
							<span
								className={cn(
									"w-4/5 max-w-10 rounded-t-sm",
									point.credits
										? "min-h-1 bg-ember/50 group-aria-pressed:bg-ember"
										: "bg-muted-foreground/25 group-aria-pressed:bg-muted-foreground",
								)}
								style={{
									height: point.credits
										? `${(point.credits / peak) * 100}%`
										: "2px",
								}}
							/>
						</button>
					))}
				</div>
				<div
					className={cn(PANEL_HINT_CLASS, "mt-2 flex justify-between text-xs")}
				>
					<span>{dateLabel(points[0].date)}</span>
					<span>{dateLabel(points[days - 1].date)}</span>
				</div>
			</div>
		</section>
	);
}

/** Historical calls still count when the owner turns AI off or the gateway retires a model. */
export function AiSpending({
	status,
	onBrowse,
}: {
	status: AppAiStatus;
	onBrowse: () => void;
}) {
	const { t, locale } = useTranslation();
	// A call can cost less than one centi-credit. Keep its history visible.
	if (status.allTimeRequests === 0 && status.allTimeCredits === 0)
		return (
			<PanelMessage
				icon={ChartBarIcon}
				title={t("appBuilder.ai.emptyTitle")}
				text={t("appBuilder.ai.empty")}
			>
				<Button
					variant="outline"
					className={PANEL_SECONDARY_BUTTON_CLASS}
					onClick={onBrowse}
				>
					{t("appBuilder.ai.browseFeatures")}
				</Button>
			</PanelMessage>
		);
	const models = new Map<
		string,
		{ label: string; kind: "chat" | keyof AppAiStatus["mediaModels"] }
	>();
	for (const { kind, models: ids } of modelGroups(status)) {
		for (const id of ids) models.set(id, { label: AI_MODELS[id].label, kind });
	}
	return (
		<>
			<AiTotals status={status} />
			<DailyChart status={status} />
			<section className={cn(PANEL_CARD_CLASS, "space-y-4 p-5")}>
				<h2 className={PANEL_CARD_TITLE_CLASS}>{t("appBuilder.ai.byModel")}</h2>
				{!status.modelUsage.length ? (
					<p className={PANEL_HINT_CLASS}>{t("appBuilder.ai.noMonth")}</p>
				) : null}
				{status.modelUsage.map((row) => {
					const model = models.get(row.model);
					// An average can be smaller than one centi-credit. Show it in credits with extra precision.
					const average = row.requests
						? formatNumber(
								centiCreditsToCredits(row.monthCredits) / row.requests,
								locale,
							)
						: CLOUD_EMPTY_CELL;
					const metrics = [
						[t("appBuilder.ai.today"), credits(row.todayCredits, locale)],
						[t("appBuilder.ai.month"), credits(row.monthCredits, locale)],
						[t("appBuilder.ai.calls"), formatNumber(row.requests, locale)],
						[t("appBuilder.ai.average"), average],
					];
					return (
						<div
							key={row.model}
							className={cn(PANEL_CARD_ROW_CLASS, "space-y-3 pt-4")}
						>
							<div className="flex flex-wrap items-center gap-2">
								{model ? (
									<>
										<span
											dir="ltr"
											className="font-grotesk font-medium text-sm"
										>
											{model.label}
										</span>
										<PanelChip>
											{t(`appBuilder.ai.modelGroups.${model.kind}`)}
										</PanelChip>
									</>
								) : (
									t("appBuilder.ai.otherModel")
								)}
							</div>
							<dl className="grid @min-[580px]/more:grid-cols-4 grid-cols-2 gap-2">
								{metrics.map(([label, value]) => (
									<div key={label}>
										<dt className={PANEL_HINT_CLASS}>{label}</dt>
										<dd className="font-grotesk text-sm tabular-nums">
											{value}
										</dd>
									</div>
								))}
							</dl>
						</div>
					);
				})}
			</section>
		</>
	);
}
