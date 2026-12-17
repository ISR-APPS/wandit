/**
 * Trophy summary card: the level ring, the level name, and the points to the next level.
 * It also shows the 3 locked trophies nearest to their target, and a link to /trophies.
 * The wallet page and the project XP button render it. Both read the session user's trophies.
 */
import { ArrowRightIcon } from "@phosphor-icons/react/ArrowRight";
import { TrophyIcon } from "@phosphor-icons/react/Trophy";
import { Link } from "@tanstack/react-router";
import { TROPHY_POINTS, type TrophiesResponse } from "@wandit/contracts";
import { formatNumber, type Locale } from "@wandit/internationalization";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@wandit/ui/components/popover";
import { Progress } from "@wandit/ui/components/progress";
import { Skeleton } from "@wandit/ui/components/skeleton";
import { cn } from "@wandit/ui/lib/utils";

import { useDictionary, useTranslation } from "@/lib/i18n";
import { useTrophiesQuery } from "../api/trophies.queries";
import {
	levelProgressRatio,
	nearestTrophies,
	nextLevelId,
	toTrophyViews,
} from "../lib/helpers";
import { useTrophyText } from "../lib/hooks";
import { LevelRing } from "./level-ring";
import { TrophyMedallion } from "./trophy-medallion";

/** Both project headers show lifetime points as XP. The numbered ring tracks only the current level. */
export function TrophyButton() {
	const { t, locale } = useTranslation();
	const { data, isPending, isFetched } = useTrophiesQuery();

	// A retry returns to pending. Keep the open popover mounted during that request.
	if (isPending && !isFetched) {
		return (
			<Skeleton className="h-8 w-20 rounded-full bg-night/15 dark:bg-white/10" />
		);
	}

	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					className="group/xp inline-flex h-8 items-center @max-[460px]:gap-1 gap-1.5 rounded-full bg-night ps-1 @max-[460px]:pe-2 pe-2.5 font-bold @max-[460px]:text-xs text-[13px] text-paper tabular-nums shadow-key outline-offset-2 transition-colors hover:bg-[#202752] focus-visible:outline-2 focus-visible:outline-foreground aria-expanded:bg-[#202752] motion-safe:active:scale-[0.98] dark:ring-1 dark:ring-white/15"
				>
					<span className="sr-only">{t("trophies.summary.title")}</span>
					{data ? (
						<>
							<LevelRing
								levelIndex={data.level.index}
								progressRatio={levelProgressRatio(data.points, data.level)}
								className="size-6 text-[12px]"
							/>
							<span className="sr-only">
								{t("trophies.page.level", {
									index: formatNumber(data.level.index, locale),
								})}
							</span>
							<bdi dir="ltr" className="whitespace-nowrap">
								{formatNumber(data.points, locale)}{" "}
								<span className="text-spark">XP</span>
							</bdi>
						</>
					) : (
						// Keep the summary available for a retry without showing a false zero.
						<span className="ps-1.5">{t("trophies.nav.title")}</span>
					)}
					<TrophyIcon
						aria-hidden
						weight="fill"
						className="@min-[540px]:block hidden size-4 text-spark motion-safe:transition-transform motion-safe:group-hover/xp:-rotate-12"
					/>
				</button>
			</PopoverTrigger>
			<PopoverContent
				aria-label={t("trophies.summary.title")}
				// Keep the panel inside the same phone gutters as the header controls.
				collisionPadding={12}
				className="@container/xp scroll-warm max-h-(--radix-popover-content-available-height) w-96 max-w-(--radix-popover-content-available-width) overflow-y-auto p-0"
			>
				<TrophySummaryCard className="p-4 sm:p-4" />
			</PopoverContent>
		</Popover>
	);
}

/** `className` lets the wallet page give the card its own frame (ring, radius, shadow). */
export function TrophySummaryCard({ className }: { className?: string }) {
	const { t } = useTranslation();
	// The card is the entry point of the trophies, so it shows the newest state on each visit.
	const trophiesQuery = useTrophiesQuery({ refetchOnMount: "always" });

	return (
		<section className={cn("@container/trophies p-5 sm:p-6", className)}>
			{/* A failed refetch, for example a 429, keeps the last answer on screen. The error shows only when no answer exists. */}
			{trophiesQuery.isPending ? (
				<div aria-hidden className="grid gap-4">
					<div className="flex items-center gap-4">
						<Skeleton className="size-14 rounded-full" />
						<div className="grid flex-1 gap-2">
							<Skeleton className="h-4 w-28" />
							<Skeleton className="h-6 w-40" />
						</div>
					</div>
					<Skeleton className="h-36 w-full rounded-2xl" />
				</div>
			) : trophiesQuery.data === undefined ? (
				<p role="alert" className="text-muted-foreground text-sm">
					{t("trophies.summary.loadError")}
				</p>
			) : (
				<SummaryBody response={trophiesQuery.data} />
			)}
		</section>
	);
}

function SummaryBody({ response }: { response: TrophiesResponse }) {
	const { locale, t } = useTranslation();
	const levelNames = useDictionary().trophies.levels;
	const trophyText = useTrophyText();
	const { level, points } = response;
	const nextUp = nearestTrophies(toTrophyViews(response));
	const nextId = nextLevelId(level);
	const pointsPhrase = (count: number) =>
		t("trophies.units.points", {
			count,
			countDisplay: formatNumber(count, locale),
		});

	return (
		<div className="grid @max-md/trophies:grid-cols-[auto_minmax(0,1fr)] grid-cols-[auto_minmax(0,1fr)_auto] items-center @max-md/trophies:gap-x-3 gap-x-4">
			<LevelRing
				levelIndex={level.index}
				progressRatio={levelProgressRatio(points, level)}
				className="text-night dark:text-foreground"
			/>
			<div className="min-w-0">
				<p className="flex flex-wrap items-center gap-2 font-grotesk font-semibold text-[11px] text-night/55 uppercase tracking-[0.08em] rtl:tracking-normal dark:text-foreground/55">
					{t("trophies.summary.title")}
					<span className="rounded-full bg-night/[0.06] px-2 py-0.5 text-[10px] text-night/60 normal-case tracking-normal dark:bg-white/10 dark:text-foreground/60">
						{t("trophies.summary.personal")}
					</span>
				</p>
				<h3 className="mt-1 font-bold font-grotesk text-night text-xl tracking-[-0.03em] dark:text-foreground">
					{t("trophies.page.level", {
						index: formatNumber(level.index, locale),
					})}
					<span
						aria-hidden
						className="mx-1.5 text-night/25 dark:text-foreground/25"
					>
						·
					</span>
					{levelNames[level.id]}
				</h3>
				<p className="mt-0.5 text-night/60 text-sm dark:text-foreground/60">
					{nextId === null || level.nextLevelPoints === null
						? t("trophies.page.maxLevel")
						: t("trophies.page.toNext", {
								points: pointsPhrase(level.nextLevelPoints - points),
								level: levelNames[nextId],
							})}
				</p>
			</div>
			<Link
				to="/trophies"
				className="group/see @max-md/trophies:order-last @max-md/trophies:col-span-full @max-md/trophies:mt-4 inline-flex h-9 items-center @max-md/trophies:justify-center gap-1.5 rounded-full px-3 font-grotesk font-semibold text-night text-sm outline-offset-2 ring-1 ring-night/10 transition-colors hover:bg-night/[0.04] focus-visible:outline-2 focus-visible:outline-ember dark:text-foreground dark:ring-white/15 dark:hover:bg-white/[0.06]"
			>
				{t("trophies.summary.seeAll")}
				<ArrowRightIcon
					aria-hidden
					weight="bold"
					className="size-3.5 transition-transform group-hover/see:translate-x-0.5 motion-reduce:transition-none rtl:-scale-x-100 rtl:group-hover/see:-translate-x-0.5"
				/>
			</Link>

			{nextUp.length === 0 ? (
				<p className="col-span-full mt-5 rounded-2xl bg-spark/[0.12] px-4 py-3 text-night text-sm ring-1 ring-spark/30 dark:text-foreground">
					{t("trophies.summary.allEarned")}
				</p>
			) : (
				<ul className="col-span-full @max-md/trophies:mt-4 mt-5 grid gap-2">
					{nextUp.map((view) => {
						const text = trophyText(view.definition);
						return (
							<li
								key={view.definition.id}
								className="flex items-center gap-3 rounded-2xl bg-night/[0.02] p-2.5 pe-4 ring-1 ring-night/[0.05] dark:bg-white/[0.03] dark:ring-white/10"
							>
								<TrophyMedallion
									trophyId={view.definition.id}
									state={view.state}
									progressRatio={view.progressRatio}
									size="sm"
								/>
								<div className="min-w-0 flex-1">
									<div className="flex items-baseline justify-between gap-3">
										<p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 font-grotesk font-semibold text-night text-sm dark:text-foreground">
											<span className="truncate @max-md/trophies:whitespace-normal">
												{text.name}
											</span>
											<bdi
												dir="ltr"
												className="@max-md/xp:inline hidden shrink-0 rounded-full bg-spark/20 px-1.5 py-0.5 font-bold text-[10px] text-ember-text tabular-nums"
											>
												+
												{formatNumber(
													TROPHY_POINTS[view.definition.rarity],
													locale,
												)}{" "}
												XP
											</bdi>
										</p>
										<p className="shrink-0 text-night/55 text-xs tabular-nums dark:text-foreground/55">
											<ProgressCount
												current={view.current ?? 0}
												target={view.definition.target}
												locale={locale}
											/>
										</p>
									</div>
									<p className="truncate @max-md/trophies:whitespace-normal @max-md/trophies:text-muted-foreground text-night/55 text-xs dark:text-foreground/55">
										{text.rule}
									</p>
									<Progress
										value={view.progressRatio * 100}
										className="mt-2 h-1.5 bg-night/[0.08] dark:bg-white/10"
										indicatorColor="bg-spark"
										aria-label={text.name}
									/>
								</div>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

/**
 * "7 / 10" in locale digits, left to right in every locale. A decimal fact (spent credits) rounds down.
 * The summary card and the trophies page render it.
 */
export function ProgressCount({
	current,
	target,
	locale,
}: {
	/** Fact value, capped at the target by the API. */
	current: number;
	target: number;
	locale: Locale;
}) {
	return (
		<span dir="ltr">
			{formatNumber(Math.floor(current), locale)} /{" "}
			{formatNumber(target, locale)}
		</span>
	);
}
