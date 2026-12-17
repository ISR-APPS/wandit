/**
 * Announces that Wandit V2 is live for every user.
 * SiteNav renders it on landing and pricing pages; DashboardPage renders it for signed-in users.
 * Reads the auth session and stores one dismissal flag per user or guest in localStorage.
 */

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

/** New prefix so users who dismissed the old rollout dialog still see the V2 launch notice. */
const SEEN_KEY_PREFIX = "wandit:v2-live-dialog-seen:";

// LIMIT: one time per browser, not per account. A new device shows it again. Upgrade: store the dismissal on the server.
function hasSeenDialog(viewerKey: string): boolean {
	try {
		return window.localStorage.getItem(SEEN_KEY_PREFIX + viewerKey) !== null;
	} catch {
		// Storage is unavailable in some private or embedded browsers. Do not open the modal on each visit there.
		return true;
	}
}

function markDialogSeen(viewerKey: string): void {
	try {
		window.localStorage.setItem(SEEN_KEY_PREFIX + viewerKey, "1");
	} catch {
		// Storage is full or blocked. The modal closes now, but it can open again on the next visit.
	}
}

/** One-time launch modal shown to signed-in users and guests until they dismiss it. */
export function V2RolloutDialog() {
	const { t } = useTranslation();
	const { data: session, isPending } = useSession();
	const viewerKey = session?.user.id ?? "guest";
	const [open, setOpen] = useState(false);

	// Wait for the session check so signed-in users store dismissal under their user id, not guest.
	useEffect(() => {
		if (!isPending && !hasSeenDialog(viewerKey)) setOpen(true);
	}, [isPending, viewerKey]);

	// The close button, Escape, an outside click, and the button all mark the modal as seen.
	const close = () => {
		markDialogSeen(viewerKey);
		setOpen(false);
	};

	const features = [
		t("landing.v2Dialog.featureWeb"),
		t("landing.v2Dialog.featureDesktop"),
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
					{t("landing.v2Dialog.mobileComingSoon")}
				</p>
				<DialogFooter className="gap-2 sm:gap-2">
					<Button
						type="button"
						onClick={close}
						className="rounded-full bg-spark font-semibold text-night hover:bg-spark/90"
					>
						{t("landing.v2Dialog.dismiss")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
