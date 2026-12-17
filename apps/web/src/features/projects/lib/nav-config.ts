// Typed sidebar nav config for the dashboard shell. AFFILIATE_NAV_GROUP stays
// separate from the always-visible groups because AppSidebar only adds it after
// the signed-in user is confirmed to have a linked affiliate profile.

import type { Icon } from "@phosphor-icons/react";
import { ChartLineUpIcon } from "@phosphor-icons/react/ChartLineUp";
import { ChatCircleDotsIcon } from "@phosphor-icons/react/ChatCircleDots";
import { GraduationCapIcon } from "@phosphor-icons/react/GraduationCap";
import { HandshakeIcon } from "@phosphor-icons/react/Handshake";
import { ImagesSquareIcon } from "@phosphor-icons/react/ImagesSquare";
import { SquaresFourIcon } from "@phosphor-icons/react/SquaresFour";
import { TrayIcon } from "@phosphor-icons/react/Tray";
import { TrophyIcon } from "@phosphor-icons/react/Trophy";
import { UsersThreeIcon } from "@phosphor-icons/react/UsersThree";

import type { TranslationKey } from "@/lib/i18n";

type NavItemBase = {
	titleKey: TranslationKey;
	/** A Phosphor icon. AppSidebar picks the weight: fill when active, duotone when idle. */
	icon: Icon;
};

/** Every page that the sidebar links to. Each path needs a route file, so `<Link to>` type-checks. */
export type NavRoutePath =
	| "/dashboard"
	| "/leads"
	| "/assets"
	| "/academy"
	| "/trophies"
	| "/affiliates"
	| "/workspace/people";

/** One sidebar entry. AppSidebar picks the element from `type`: a `soon` entry is disabled and shows a badge. */
export type NavItem = NavItemBase &
	(
		| { type: "route"; to: NavRoutePath }
		| { type: "external"; href: string }
		// Opens the feedback dialog over the current page. It does not navigate.
		| { type: "feedback" }
		| { type: "soon" }
	);

export type NavGroup = {
	titleKey: TranslationKey;
	items: NavItem[];
};

/** The links of the dashboard sidebar, in display order. AppSidebar renders one group per entry. */
export const NAV_GROUPS: NavGroup[] = [
	{
		titleKey: "projects.sidebar.groupWorkspace",
		items: [
			{
				type: "route",
				titleKey: "projects.nav.projects",
				to: "/dashboard",
				// A grid of app tiles, like a phone home screen: each project is an app.
				icon: SquaresFourIcon,
			},
			{
				type: "route",
				titleKey: "projects.nav.leads",
				to: "/leads",
				// Every order that the projects capture arrives here, like mail in a tray.
				icon: TrayIcon,
			},
			{
				type: "route",
				titleKey: "projects.nav.assets",
				to: "/assets",
				icon: ImagesSquareIcon,
			},
			// AppSidebar hides it while the collaboration toggle hides People (useCollaborationGates).
			{
				type: "route",
				titleKey: "workspaces.people.title",
				to: "/workspace/people",
				icon: UsersThreeIcon,
			},
			{
				type: "soon",
				titleKey: "projects.nav.analytics",
				icon: ChartLineUpIcon,
			},
		],
	},
	{
		titleKey: "projects.sidebar.groupResources",
		items: [
			{
				type: "route",
				titleKey: "academy.navLabel",
				to: "/academy",
				icon: GraduationCapIcon,
			},
			// Trophies belong to the user, so the link sits with the user-level resources, not with the workspace pages.
			{
				type: "route",
				titleKey: "trophies.nav.title",
				to: "/trophies",
				icon: TrophyIcon,
			},
			// The dialog opens over the current page, so the report keeps the page URL and screenshot.
			{
				type: "feedback",
				titleKey: "common.feedback.open",
				icon: ChatCircleDotsIcon,
			},
		],
	},
];

export const AFFILIATE_NAV_GROUP: NavGroup = {
	titleKey: "affiliates.sidebarGroup",
	items: [
		{
			type: "route",
			titleKey: "affiliates.navLabel",
			to: "/affiliates",
			icon: HandshakeIcon,
		},
	],
};
