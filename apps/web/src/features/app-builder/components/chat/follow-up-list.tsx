/**
 * The follow-up ideas under the last reply: a small "Follow-ups" label and
 * one shortcut per idea. A click sends the idea as
 * the next user message. chat-message.tsx renders it from the
 * `data-follow-ups` part, or with fixed ideas under an applied starter
 * template note; chat-pane.tsx decides when the list can send.
 */

import { ArrowUpRightIcon } from "@phosphor-icons/react/ArrowUpRight";

import { useTranslation } from "@/lib/i18n";

/** Short suggestions share a row. Longer ones wrap inside their own button. */
export function FollowUpList({
	followUps,
	onSend,
}: {
	/** The prompts of the last `suggest_follow_ups` call, or the starter template ideas. 2 or 3, no repeats. */
	followUps: string[];
	/** Sends one prompt through the composer send path of chat-pane.tsx. */
	onSend: (text: string) => void;
}) {
	const { t } = useTranslation();
	return (
		<div className="flex flex-col">
			<p className="font-grotesk font-semibold text-muted-foreground text-xs">
				{t("appBuilder.chat.followUps")}
			</p>
			<ul className="mt-2 flex flex-wrap gap-1.5">
				{followUps.map((followUp) => (
					<li key={followUp} className="min-w-0 max-w-full">
						<button
							type="button"
							onClick={() => onSend(followUp)}
							className="group flex w-full items-center gap-2 rounded-[14px] border bg-card px-2.5 py-1.5 text-start font-medium text-[13px] text-ink-soft leading-snug outline-none transition-colors hover:border-ember/40 hover:bg-cream/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-muted dark:hover:bg-accent"
						>
							<span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">
								{followUp}
							</span>
							<ArrowUpRightIcon
								className="size-3.5 shrink-0 text-ember-text transition-transform motion-safe:group-hover:-translate-y-0.5 rtl:-scale-x-100"
								aria-hidden
							/>
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}
