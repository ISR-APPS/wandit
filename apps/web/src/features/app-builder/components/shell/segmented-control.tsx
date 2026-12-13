/**
 * The top bar, preview bars, chat pane, and theme sheet use this single-choice control.
 * The caller sets the selection. TooltipProvider supplies hints for buttons without visible labels.
 */

import type { Icon } from "@phosphor-icons/react";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";

/** The label also provides the accessible name of an icon button. */
export type SegmentedOption<T extends string> = {
	value: T;
	label: string;
	/** The icon keeps its width when the active option changes. */
	icon?: Icon;
	/** Show the icon only. The label stays as the accessible name and shows in a tooltip. */
	iconOnly?: boolean;
};

export type SegmentedControlProps<T extends string> = {
	options: readonly SegmentedOption<T>[];
	value: T;
	onChange: (value: T) => void;
	/** Accessible name of the whole group. */
	ariaLabel: string;
	className?: string;
};

/** The selected surface sits inside the track so the group fits in a 32 px toolbar row. */
export function SegmentedControl<T extends string>({
	options,
	value,
	onChange,
	ariaLabel,
	className,
}: SegmentedControlProps<T>) {
	return (
		<fieldset
			aria-label={ariaLabel}
			className={cn(
				"flex min-w-0 shrink-0 items-center gap-0.5 rounded-[14px] bg-night/[0.06] p-0.5 dark:bg-white/[0.09]",
				className,
			)}
		>
			{options.map((option) => {
				const isActive = option.value === value;
				const button = (
					<button
						key={option.value}
						type="button"
						aria-pressed={isActive}
						aria-label={option.iconOnly ? option.label : undefined}
						onClick={() => onChange(option.value)}
						className={cn(
							"flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl font-semibold text-[13px] outline-none transition-[color,background-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring/60 motion-reduce:transition-none",
							option.iconOnly ? "w-8" : "px-2.5",
							isActive
								? "bg-night text-paper shadow-key dark:bg-spark dark:text-night [&_svg]:text-spark dark:[&_svg]:text-night"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{option.icon ? (
							<option.icon
								aria-hidden
								weight={isActive ? "duotone" : "regular"}
								className="size-4 shrink-0"
							/>
						) : null}
						{option.iconOnly ? null : <span>{option.label}</span>}
					</button>
				);
				if (!option.iconOnly) return button;
				return (
					<Tooltip key={option.value}>
						<TooltipTrigger asChild>{button}</TooltipTrigger>
						<TooltipContent side="bottom">{option.label}</TooltipContent>
					</Tooltip>
				);
			})}
		</fieldset>
	);
}
