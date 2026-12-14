/**
 * AppBuilderPage and WorkspacePage share the project background and dashboard link.
 * The header uses the landing page Spark, personal trophies and the referral dialog.
 * The editor colors come from studio.css.
 */
import { GiftIcon } from "@phosphor-icons/react/Gift";
import { Link } from "@tanstack/react-router";
import { Button } from "@wandit/ui/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { TrophyButton } from "@/features/trophies";
import {
	ReferralDialog,
	useUserReferralsEnabled,
} from "@/features/user-referrals";
import { useTranslation } from "@/lib/i18n";
import { Spark } from "./logo";
import "../studio.css";

/** The single background spans both halves of the header when the user resizes the chat. */
export function ProjectStudio({ children }: { children: ReactNode }) {
	// Radix mounts menus under the document body. Set the theme at the root to include them.
	useLayoutEffect(() => {
		const root = document.documentElement;
		root.dataset.studio = "";
		return () => {
			delete root.dataset.studio;
		};
	}, []);

	return (
		<div className="relative isolate flex h-dvh flex-col overflow-hidden bg-background text-foreground">
			<div
				aria-hidden
				className="pointer-events-none absolute inset-x-1 top-2 -z-10 h-24 rounded-[18px] bg-ember sm:inset-x-3 md:h-14 dark:bg-[#151d4b] dark:ring-1 dark:ring-white/10"
			/>
			{children}
		</div>
	);
}

/** Personal XP stays visible in both editors even when the referral program is off. */
export function ProjectRewards() {
	const { t } = useTranslation();
	const referralsEnabled = useUserReferralsEnabled();
	const [open, setOpen] = useState(false);

	return (
		<div className="ms-auto flex shrink-0 items-center gap-1 sm:gap-1.5">
			<TrophyButton />
			{/* The program switch controls the invitation button. XP stays available to all users. */}
			{referralsEnabled ? (
				<>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						aria-haspopup="dialog"
						aria-expanded={open}
						onClick={() => setOpen(true)}
						className="group/earn gap-1.5 bg-cream/30 font-semibold @max-[460px]:text-xs text-[13px] text-night hover:bg-cream/50 @max-[460px]:has-[>svg]:px-1.5 has-[>svg]:px-2.5 dark:bg-white/10 dark:text-paper dark:hover:bg-white/15"
					>
						<GiftIcon
							aria-hidden
							weight="duotone"
							className="@max-[350px]:hidden @max-[440px]/work:hidden size-[17px] motion-safe:transition-transform motion-safe:group-hover/earn:-rotate-12"
						/>
						{t("userReferrals.entry.button")}
					</Button>
					<ReferralDialog open={open} onOpenChange={setOpen} />
				</>
			) : null}
		</div>
	);
}

/** The landing mark occupies only the gap between actions. It hides when the header needs that space. */
export function ProjectHeaderSpark() {
	return (
		<div
			aria-hidden
			className="@container/mark pointer-events-none hidden h-14 min-w-0 flex-1 items-center justify-center overflow-hidden lg:flex"
		>
			<Spark className="@min-[144px]/mark:block hidden size-32 -rotate-12 fill-none stroke-cream/40 [stroke-width:1.5px] dark:stroke-spark/20 [&_path]:[vector-effect:non-scaling-stroke]" />
		</div>
	);
}

/** The project menu keeps the dashboard link available on phones, where the brand tile hides. */
export function ProjectHomeLink({ label }: { label: string }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Link
					to="/dashboard"
					aria-label={label}
					className="group/logo me-1 hidden shrink-0 items-center gap-2 rounded-xl outline-offset-2 focus-visible:outline-2 focus-visible:outline-white sm:flex"
				>
					<span className="grid size-8 place-items-center rounded-xl bg-night dark:ring-1 dark:ring-white/15">
						<Spark className="size-4.5 text-spark transition-transform duration-500 ease-out group-hover/logo:rotate-90 motion-reduce:transition-none" />
					</span>
					{/* The Latin wordmark keeps its original type in every language. */}
					<span
						lang="en"
						className="@min-[1080px]/pagebar:flex @min-[360px]/project:flex hidden items-center gap-3 font-extrabold font-grotesk text-[1.375rem] text-white leading-none tracking-[-0.045em] after:h-4 after:w-px after:rotate-12 after:bg-white/55 rtl:after:-rotate-12"
					>
						wandit
					</span>
				</Link>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}
