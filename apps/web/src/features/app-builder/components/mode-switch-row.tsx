/**
 * The unlocked and locked model menus use this switch for Fast mode.
 * The caller supplies the selected state and the cost or availability message.
 */

import type { Icon } from "@phosphor-icons/react";
import { Switch } from "@wandit/ui/components/switch";
import { cn } from "@wandit/ui/lib/utils";
import { useId } from "react";

/** Props of one row. The callers pass translated text. */
export type ModeSwitchRowProps = {
	/** Phosphor icon of the badge: regular while off, fill while on. */
	icon: Icon;
	title: string;
	/** The line under the title while the row is available. */
	hint: string;
	/** Set when the mode cannot change now: the switch is disabled, and this text replaces `hint`. */
	unavailableHint: string | undefined;
	/** The state the next send uses. A disabled row still shows it, for example Fast on while a card waits. */
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
};

/** An unavailable switch keeps its current state and explains the restriction to keyboard users. */
export function ModeSwitchRow({
	icon: BadgeIcon,
	title,
	hint,
	unavailableHint,
	checked,
	onCheckedChange,
}: ModeSwitchRowProps) {
	const switchId = useId();
	const hintId = useId();
	const isAvailable = unavailableHint === undefined;
	return (
		<div className="mt-3 grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1.5 border-t pt-3 first:mt-0 first:border-t-0">
			<span
				aria-hidden
				className={cn(
					"grid size-7 place-items-center rounded-[10px] transition-colors motion-reduce:transition-none",
					checked
						? "bg-spark/25 text-ember-text"
						: "bg-muted text-muted-foreground",
				)}
			>
				<BadgeIcon weight={checked ? "fill" : "regular"} className="size-4" />
			</span>
			<label
				htmlFor={switchId}
				className={cn(
					"font-grotesk font-semibold text-sm leading-tight",
					isAvailable ? "cursor-pointer" : "text-muted-foreground",
				)}
			>
				{title}
			</label>
			{/* aria-disabled, not disabled: Tab still reaches the switch, so a screen reader reads the hint that says why. */}
			<Switch
				id={switchId}
				checked={checked}
				aria-disabled={!isAvailable}
				onCheckedChange={(isChecked) => {
					if (!isAvailable) return;
					onCheckedChange(isChecked);
				}}
				aria-describedby={hintId}
				className="aria-disabled:cursor-not-allowed aria-disabled:opacity-60 data-[state=checked]:bg-night data-[state=unchecked]:bg-stone dark:data-[state=checked]:bg-spark [&[data-state=checked]_[data-slot=switch-thumb]]:bg-spark dark:[&[data-state=checked]_[data-slot=switch-thumb]]:bg-night [&_[data-slot=switch-thumb]]:bg-white"
			/>
			<p
				id={hintId}
				className="col-span-full font-sans text-muted-foreground text-xs leading-relaxed"
			>
				{unavailableHint ?? hint}
			</p>
		</div>
	);
}
