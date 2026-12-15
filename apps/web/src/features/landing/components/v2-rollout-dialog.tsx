/**
 * The modal that tells a signed-in user that V2 opens gradually and what V2
 * builds. The dashboard page renders it through the landing barrel, only
 * for users without V2. It opens one time for each user in each browser,
 * and it keeps that fact in localStorage. Its link goes to the pricing page.
 */

import { Link } from "@tanstack/react-router";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@wandit/ui/components/dialog";
import { CheckIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Spark } from "@/components/logo";
import { useSession } from "@/features/auth";
import { useTranslation } from "@/lib/i18n";

/** The user id follows this prefix, so two accounts in one browser each see the modal one time. */
const SEEN_KEY_PREFIX = "wandit:v2-rollout-dialog-seen:";

// LIMIT: one time per browser, not per account. A new device shows it again. Upgrade: store the dismissal on the server.
function hasSeenDialog(userId: string): boolean {
	try {
		return window.localStorage.getItem(SEEN_KEY_PREFIX + userId) !== null;
	} catch {
		// Storage is unavailable in some private or embedded browsers. Do not open the modal on each visit there.
		return true;
	}
}

function markDialogSeen(userId: string): void {
	try {
		window.localStorage.setItem(SEEN_KEY_PREFIX + userId, "1");
	} catch {
		// Storage is full or blocked. The modal closes now, but it can open again on the next visit.
	}
}

/** Delete it with V2ComingSoonBanner when V2 opens for every user. */
export function V2RolloutDialog() {
	const { t } = useTranslation();
	const { data: session } = useSession();
	const userId = session?.user.id;
	const [open, setOpen] = useState(false);

	// The session can load after the first render, so the check runs when the user id is known.
	useEffect(() => {
		if (userId && !hasSeenDialog(userId)) setOpen(true);
	}, [userId]);

	// The close button, Escape, a click outside, and the two buttons all mark the modal as seen.
	const close = () => {
		if (userId) markDialogSeen(userId);
		setOpen(false);
	};

	const features = [
		t("landing.v2Dialog.featureMobile"),
		t("landing.v2Dialog.featurePhone"),
		t("landing.v2Dialog.featureBackend"),
	];

	return (
		// The modal has no trigger, so Radix calls onOpenChange only to close it.
		<Dialog open={open} onOpenChange={close}>
			<DialogContent
				className="gap-5 border-0 bg-night text-paper sm:max-w-md dark:ring-1 dark:ring-white/10 [&>[data-slot=dialog-close]]:text-paper"
				closeLabel={t("common.close")}
			>
				<DialogHeader className="gap-3">
					<span
						aria-hidden
						className="grid size-12 -rotate-6 place-items-center rounded-[28%] bg-spark/15"
					>
						<Spark className="size-6 text-spark" />
					</span>
					<DialogTitle className="text-balance font-bold font-grotesk text-2xl text-paper tracking-[-0.03em] rtl:tracking-normal">
						{t("landing.v2Dialog.title")}
					</DialogTitle>
					<DialogDescription className="text-paper/75">
						{t("landing.v2Dialog.body")}
					</DialogDescription>
				</DialogHeader>
				<ul className="grid gap-2.5 text-sm">
					{features.map((feature) => (
						<li key={feature} className="flex items-start gap-2.5">
							<CheckIcon
								aria-hidden
								className="mt-0.5 size-4 shrink-0 text-spark"
							/>
							<span>{feature}</span>
						</li>
					))}
				</ul>
				<p className="text-paper/75 text-sm">
					{t("landing.v2Dialog.subscribers")}
				</p>
				<DialogFooter className="gap-2 sm:gap-2">
					<Button
						type="button"
						variant="ghost"
						onClick={close}
						className="rounded-full text-paper hover:bg-white/10 hover:text-paper"
					>
						{t("landing.v2Dialog.dismiss")}
					</Button>
					<Button
						asChild
						className="rounded-full bg-spark font-semibold text-night hover:bg-spark/90"
					>
						<Link to="/pricing" onClick={close}>
							{t("landing.v2Banner.cta")}
						</Link>
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
