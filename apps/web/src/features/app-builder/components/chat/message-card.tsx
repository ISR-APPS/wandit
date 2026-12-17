/**
 * Shared surface of the builder cards in the thread. Rendered by
 * approval-card.tsx, diff-card.tsx, plan-card.tsx, and
 * security-report-card.tsx. It also holds the icon at the start of a
 * card and the looks of the card actions.
 */

import type { Icon } from "@phosphor-icons/react";
import { cn } from "@wandit/ui/lib/utils";
import type { ComponentProps } from "react";

/** The composer and the cards use the same background in both themes. */
export function MessageCard({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			className={cn("rounded-xl border bg-card p-3.5 shadow-raised", className)}
			{...props}
		/>
	);
}

/** The warm tint marks an action that needs attention, such as an approval. */
export function CardMedallion({ icon: MedallionIcon }: { icon: Icon }) {
	return (
		<span
			aria-hidden
			className="grid size-8 shrink-0 place-items-center rounded-lg bg-ember/10 text-ember-text"
		>
			<MedallionIcon weight="duotone" className="size-[18px]" />
		</span>
	);
}

/** A quiet 28 px icon button in a card corner (copy). Goes on a ghost `icon-sm` kit Button inside IconAction. */
export const CARD_ICON_BUTTON_CLASS =
	"size-7 text-muted-foreground hover:bg-accent hover:text-foreground";

/** The default button color marks the primary choice on approval and plan cards. */
export const CARD_PRIMARY_BUTTON_CLASS =
	"h-8 px-3 font-medium text-[13px] shadow-ember";

/** The retry button and the second choice on a card share this outline. */
export const CARD_SECONDARY_BUTTON_CLASS =
	"h-8 border-input bg-card px-3 font-medium text-[13px] text-foreground hover:bg-muted dark:bg-card";
