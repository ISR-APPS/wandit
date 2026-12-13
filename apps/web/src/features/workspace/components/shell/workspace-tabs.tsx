/**
 * MainPaneHeader shows all project views in a single row.
 * A tab updates the route through the workspace store.
 */

import { cn } from "@wandit/ui/lib/utils";
import { motion } from "motion/react";
import { useId } from "react";

import { useTranslation } from "@/lib/i18n";
import { WORKSPACE_TABS } from "../../lib/constants";
import { useWorkspace } from "../../lib/store";

/** Icons retain their names when the pane has no room for labels. */
export function WorkspaceTabs() {
	const { t } = useTranslation();
	const { tab, setTab, project } = useWorkspace();
	const pillId = useId();

	return (
		// The tabs navigate (they drive the ?tab= search param), so nav is the
		// honest semantic wrapper; buttons stay aria-pressed toggles.
		<nav
			aria-label={t("workspace.tabsAriaLabel")}
			className="flex min-w-0 @max-[560px]/main:flex-1 items-center gap-0.5 rounded-[14px] bg-muted p-0.5"
		>
			{WORKSPACE_TABS.map((def) => {
				const isActive = tab === def.value;
				const label = t(`workspace.tabs.${def.value}`);
				return (
					<button
						key={def.value}
						type="button"
						title={label}
						aria-pressed={isActive}
						onClick={() => setTab(def.value)}
						className={cn(
							"relative flex h-7 min-w-0 @max-[560px]/main:grow items-center justify-center gap-1.5 rounded-xl px-2 font-semibold text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
							isActive
								? "text-paper dark:text-night [&_svg]:text-spark dark:[&_svg]:text-night"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{isActive ? (
							<motion.span
								aria-hidden
								layoutId={`workspace-tab-pill-${pillId}`}
								transition={{ type: "spring", bounce: 0.18, duration: 0.45 }}
								className="absolute inset-0 rounded-xl bg-night shadow-key dark:bg-spark"
							/>
						) : null}
						<def.icon className="relative size-4 shrink-0" strokeWidth={1.7} />
						<span
							className={cn(
								"relative truncate",
								isActive
									? "@max-[370px]/main:sr-only"
									: "@max-[860px]/main:sr-only",
							)}
						>
							{label}
						</span>
						{def.value === "leads" && project?.leadCount ? (
							<span
								className={cn(
									"relative max-w-14 truncate rounded-md px-1 font-mono text-[11px] tabular-nums",
									isActive
										? "bg-spark text-night dark:bg-night dark:text-spark"
										: "bg-ember/10 text-ember-text",
								)}
							>
								{project.leadCount}
							</span>
						) : null}
					</button>
				);
			})}
		</nav>
	);
}
