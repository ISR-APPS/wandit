/**
 * The active chat step animates the text color between two readable shades.
 * ThoughtRow, StepRow and WorkingRow use the shared shimmer keyframes.
 */

import { cn } from "@wandit/ui/lib/utils";
import type { ReactNode } from "react";

/** Faint text with a moving band of full ink. With reduced motion the band stops and the text is plain. */
export function ShimmerText({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}) {
	return (
		<span
			className={cn(
				// The animation moves two gradient widths per cycle and follows the reading direction.
				"animate-shimmer bg-[length:225%_100%] bg-[linear-gradient(90deg,var(--muted-foreground)_35%,var(--foreground)_50%,var(--muted-foreground)_65%)] bg-clip-text text-transparent [animation-direction:reverse] motion-reduce:animate-none motion-reduce:bg-none motion-reduce:text-muted-foreground rtl:[animation-direction:normal]",
				className,
			)}
		>
			{children}
		</span>
	);
}
