/**
 * The night strip that announces V2 at the top of the page, with a live
 * countdown to the release. SiteNav renders it above the landing and pricing
 * bar. The dashboard page gets it through the landing barrel. Its link goes
 * to the pricing page, because subscribers get V2 first. The pricing page
 * shows no link.
 */

import { Link, useLocation } from "@tanstack/react-router";
import { formatDate } from "@wandit/internationalization";
import { cn } from "@wandit/ui/lib/utils";
import { ArrowRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Spark } from "@/components/logo";
import { useTranslation } from "@/lib/i18n";

/** V2 release: Friday 4 December 2026 at 00:00 in Algiers. After this instant, the strip says that V2 opens gradually. */
const V2_RELEASE_AT_MS = Date.parse("2026-12-04T00:00:00+01:00");

/** Our users are in Algeria, so the release day shows in the Algiers time zone. */
const RELEASE_TIME_ZONE = "Africa/Algiers";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Delete it when V2 opens on production. On a phone the text wraps to a few lines. */
export function V2ComingSoonBanner({ className }: { className?: string }) {
	const { locale, t } = useTranslation();
	const pathname = useLocation({ select: (location) => location.pathname });
	const [nowMs, setNowMs] = useState(() => Date.now());
	const remainingMs = Math.max(0, V2_RELEASE_AT_MS - nowMs);
	const isReleaseDay = remainingMs === 0;

	// One tick per second while the release is ahead. At zero the timer stops.
	useEffect(() => {
		if (isReleaseDay) return;
		const timer = window.setInterval(() => setNowMs(Date.now()), SECOND_MS);
		return () => window.clearInterval(timer);
	}, [isReleaseDay]);

	// Intl gives the short unit in each language: "3d" in English, "3j" in French.
	const unit = (
		name: "day" | "hour" | "minute" | "second",
		value: number,
	): string =>
		new Intl.NumberFormat(locale, {
			style: "unit",
			unit: name,
			unitDisplay: "narrow",
		}).format(value);
	const countdown = [
		unit("day", Math.floor(remainingMs / DAY_MS)),
		unit("hour", Math.floor((remainingMs % DAY_MS) / HOUR_MS)),
		unit("minute", Math.floor((remainingMs % HOUR_MS) / MINUTE_MS)),
		unit("second", Math.floor((remainingMs % MINUTE_MS) / SECOND_MS)),
	].join(" ");

	return (
		<div className={cn("bg-night px-4 py-2 text-paper", className)}>
			{/* Inline flow, not flex: the link can then stay on the last text line. */}
			<p className="mx-auto max-w-7xl text-balance text-center text-xs leading-relaxed md:text-sm">
				<Spark className="me-1.5 inline-block size-3.5 align-[-2px] text-spark" />
				<span className="font-semibold">
					{isReleaseDay
						? t("landing.v2Banner.titleRollout")
						: t("landing.v2Banner.title", {
								date: formatDate(V2_RELEASE_AT_MS, locale, {
									day: "numeric",
									month: "long",
									timeZone: RELEASE_TIME_ZONE,
									weekday: "long",
								}),
							})}
				</span>{" "}
				{isReleaseDay ? null : (
					<>
						{/* role="timer" keeps screen readers quiet: they do not read each tick. */}
						<span
							role="timer"
							className="inline-block rounded-full bg-spark/15 px-2 font-mono font-semibold text-spark tabular-nums"
						>
							{countdown}
						</span>{" "}
					</>
				)}
				<span className="text-paper/75">{t("landing.v2Banner.body")}</span>{" "}
				{/* On the pricing page the plans are already below, so the link would go nowhere. */}
				{pathname === "/pricing" ? null : (
					<Link
						to="/pricing"
						className="inline-flex items-center gap-1 rounded-sm font-semibold text-spark underline-offset-4 outline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-spark"
					>
						{t("landing.v2Banner.cta")}
						<ArrowRightIcon aria-hidden className="size-3.5 rtl:rotate-180" />
					</Link>
				)}
			</p>
		</div>
	);
}
