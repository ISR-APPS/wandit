// Scroll-triggered reveal wrapper for public pages and sections.
// Public marketing and product pages use it instead of GSAP or CDN motion libraries.
// Renders visible on SSR, with reduced motion, and for above-the-fold elements.

import type * as React from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "~/shared/lib/utils";

/** Direction the element slides from before entering the viewport. */
export type RevealDirection = "up" | "down" | "start" | "end" | "none";

const HIDDEN_OFFSET: Record<RevealDirection, string> = {
	up: "translate-y-4",
	down: "-translate-y-4",
	start: "ltr:-translate-x-4 rtl:translate-x-4",
	end: "ltr:translate-x-4 rtl:-translate-x-4",
	none: "",
};

/** Props for `Reveal`: standard div props plus motion direction, delay, and duration. */
export type RevealProps = React.ComponentProps<"div"> & {
	/** Direction the element enters from. Defaults to `"up"`. */
	direction?: RevealDirection;
	/** Stagger delay in milliseconds before the reveal transition starts. */
	delayMs?: number;
	/** Transition length in milliseconds. Defaults to `500`. */
	durationMs?: number;
};

/**
 * Reveals children once when they scroll into view using `IntersectionObserver`.
 * Keeps SSR markup and above-the-fold content visible, and honors `prefers-reduced-motion`.
 */
export function Reveal({
	children,
	className,
	delayMs = 0,
	direction = "up",
	durationMs = 500,
	style,
	...props
}: RevealProps) {
	const ref = useRef<HTMLDivElement>(null);
	const [hidden, setHidden] = useState(false);

	// effect: observe element viewport entry for one-shot scroll reveal
	useEffect(() => {
		const el = ref.current;
		if (!el || typeof IntersectionObserver === "undefined") {
			return;
		}
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			return;
		}
		// Keep elements already in view visible so initial paint never flashes.
		const rect = el.getBoundingClientRect();
		if (rect.top < window.innerHeight * 0.96) {
			return;
		}
		setHidden(true);
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					setHidden(false);
					observer.disconnect();
				}
			},
			{ rootMargin: "0px 0px -8% 0px", threshold: 0.05 },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	return (
		<div
			ref={ref}
			data-slot="reveal"
			data-state={hidden ? "hidden" : "shown"}
			style={{
				transitionDelay: delayMs > 0 ? `${delayMs}ms` : undefined,
				transitionDuration: `${durationMs}ms`,
				...style,
			}}
			className={cn(
				"transition-[opacity,transform] ease-out motion-reduce:transform-none motion-reduce:transition-none",
				hidden
					? cn("opacity-0", HIDDEN_OFFSET[direction])
					: "translate-x-0 translate-y-0 opacity-100",
				className,
			)}
			{...props}
		>
			{children}
		</div>
	);
}
