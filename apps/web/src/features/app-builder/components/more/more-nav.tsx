/**
 * Section nav of the More view: Analytics, then the Backend group of the
 * seven Cloud panels, then the App group of the other panels of the kind.
 * The navigation follows the width of the main pane. The active item has a filled icon.
 * Rendered by components/more/more-view.tsx, which owns the open panel and
 * the URL change. Reads MORE_PANEL_META, CLOUD_PANELS, and panelsForKind.
 */

import type { Icon } from "@phosphor-icons/react";
import { cn } from "@wandit/ui/lib/utils";
import { type ReactNode, useId } from "react";

import { useTranslation } from "@/lib/i18n";
import type { AppProjectKind } from "../../api/dto";
import {
	CLOUD_PANEL_ICONS,
	CLOUD_PANELS,
	MORE_PANEL_META,
	type ProjectPanel,
} from "../../lib/constants";
import { panelsForKind } from "../../lib/helpers";

/** Props of MoreNav. More view passes the resolved open panel and the Cloud gate. */
export type MoreNavProps = {
	/** Web apps list Domains, mobile apps list App stores. Desktop apps list neither, and no Sign-in or Payments. */
	kind: AppProjectKind;
	/** The active row identifies this panel with aria-current. */
	active: ProjectPanel;
	/** True when the Backend group shows. The page reads it from useCloudTabEnabled. */
	showBackendGroup: boolean;
	onSelect: (panel: ProjectPanel) => void;
};

// Narrow panes keep all sections in one scrollable row.
const NAV_ROW_CLASS = cn(
	"flex h-8 @min-[740px]/more:w-full shrink-0 items-center gap-2.5 rounded-xl px-2.5 font-medium text-[13px] text-ink-soft outline-none transition-colors",
	"hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
	"aria-[current=page]:bg-accent aria-[current=page]:text-foreground aria-[current=page]:[&_svg]:text-ember-text",
);

/** The More panels in nav order. Each row opens its panel. */
export function MoreNav({
	kind,
	active,
	showBackendGroup,
	onSelect,
}: MoreNavProps) {
	const { t } = useTranslation();
	const backendHeadingId = useId();
	const appHeadingId = useId();
	// Analytics is listed for every kind. It stays alone at the top, as the overview of the app.
	const appPanels = panelsForKind(kind).filter(
		(panel) => panel !== "analytics",
	);

	return (
		<nav
			aria-label={t("appBuilder.moreNavAriaLabel")}
			className="flex @min-[740px]/more:flex-col @min-[740px]/more:gap-0.5 gap-1"
		>
			<NavRow
				icon={MORE_PANEL_META.analytics.icon}
				label={t(MORE_PANEL_META.analytics.title)}
				isActive={active === "analytics"}
				onClick={() => onSelect("analytics")}
			/>
			{/* The Backend group follows Analytics: the backend is the main content of a project. */}
			{showBackendGroup ? (
				<NavGroup
					headingId={backendHeadingId}
					heading={t("appBuilder.panels.backend.title")}
				>
					{CLOUD_PANELS.map((cloudPanel) => (
						<NavRow
							key={cloudPanel}
							icon={CLOUD_PANEL_ICONS[cloudPanel]}
							label={t(`workspace.cloud.panels.${cloudPanel}`)}
							isActive={cloudPanel === active}
							onClick={() => onSelect(cloudPanel)}
						/>
					))}
				</NavGroup>
			) : null}
			{/* The App heading ends the Backend group, so Sign-in does not read as a backend item. */}
			<NavGroup
				headingId={appHeadingId}
				heading={t("appBuilder.panels.app.title")}
			>
				{appPanels.map((panel) => (
					<NavRow
						key={panel}
						icon={MORE_PANEL_META[panel].icon}
						label={t(MORE_PANEL_META[panel].title)}
						isActive={panel === active}
						onClick={() => onSelect(panel)}
					/>
				))}
			</NavGroup>
		</nav>
	);
}

/** A labelled group of rows. A fieldset gives the group role and its name; Biome rejects role="group" on a div. */
function NavGroup({
	headingId,
	heading,
	children,
}: {
	/** Id of the heading, from useId. The fieldset reads its name from it. */
	headingId: string;
	/** Translated group name, for example "Backend". */
	heading: string;
	children: ReactNode;
}) {
	return (
		<fieldset
			aria-labelledby={headingId}
			className="flex shrink-0 @min-[740px]/more:flex-col @min-[740px]/more:gap-0.5 gap-1"
		>
			{/* Keep the group name for screen readers when the heading hides. */}
			<p
				id={headingId}
				className="@min-[740px]/more:block hidden px-2.5 pt-4 pb-1 font-medium text-muted-foreground text-xs"
			>
				{heading}
			</p>
			{children}
		</fieldset>
	);
}

/** Each item keeps its label in the horizontal layout. */
function NavRow({
	icon: RowIcon,
	label,
	isActive,
	onClick,
}: {
	icon: Icon;
	/** Translated panel name. Also the accessible name of the button. */
	label: string;
	isActive: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			aria-current={isActive ? "page" : undefined}
			onClick={onClick}
			className={NAV_ROW_CLASS}
		>
			<RowIcon
				aria-hidden
				weight={isActive ? "fill" : "regular"}
				className="size-[17px] shrink-0 text-muted-foreground"
			/>
			<span className="truncate">{label}</span>
		</button>
	);
}
