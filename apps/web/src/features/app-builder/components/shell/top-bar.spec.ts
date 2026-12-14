// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { trophyLevelFor } from "@wandit/contracts";
import { fallbackDictionary, I18nProvider } from "@wandit/internationalization";
import { TooltipProvider } from "@wandit/ui/components/tooltip";
import {
	type ComponentProps,
	createElement,
	type ReactNode,
	useState,
} from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The router is a third-party module. The stub lets the bar render outside a RouterProvider.
vi.mock("@tanstack/react-router", () => ({
	Link: (props: {
		to: string;
		className?: string;
		"aria-label"?: string;
		children?: ReactNode;
	}) =>
		createElement(
			"a",
			{
				href: props.to,
				className: props.className,
				"aria-label": props["aria-label"],
			},
			props.children,
		),
	useNavigate: () => vi.fn(),
}));

import { ProjectRewards } from "@/components/project-studio";
import { trophiesKeys } from "@/features/trophies";
import type { AppProject } from "../../api/dto";
import { ProjectBar, ViewSwitcher } from "./top-bar";

const PROJECT: AppProject = {
	id: "nadi-fitness",
	name: "Nadi Fitness",
	kind: "web",
	languages: ["en"],
	templateVersion: "1.0.0",
	engine: "v2_app",
	versionNumber: 4,
	unpublishedChanges: 3,
	hasCodeChanges: true,
	starterTemplateId: null,
};

// Both halves of the bar use the page's translation and tooltip providers.
function renderControls(controls: ReactNode) {
	const providerProps: ComponentProps<typeof I18nProvider> = {
		locale: "en",
		dictionary: fallbackDictionary,
		setLocale: () => {},
		children: createElement(TooltipProvider, null, controls),
	};
	render(createElement(I18nProvider, providerProps));
}

function renderBar(chatOpen: boolean) {
	const onExpandChat = vi.fn();
	renderControls(
		createElement(ProjectBar, {
			project: PROJECT,
			chatOpen,
			onExpandChat,
			liveCommitSha: null,
			onRestored: vi.fn(),
		}),
	);
	return { onExpandChat };
}

afterEach(cleanup);

it("keeps the trophy panel open while the first failed XP request retries", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	const queryKey = trophiesKeys.list();
	await client.prefetchQuery({
		queryKey,
		queryFn: () => Promise.reject(new Error("Trophies unavailable")),
	});
	renderControls(
		createElement(
			QueryClientProvider,
			{ client },
			createElement(ProjectRewards),
		),
	);
	fireEvent.click(screen.getByRole("button", { name: /Your trophies/ }));
	expect(screen.getByRole("alert")).toBeTruthy();

	// Keep the retry pending until the summary replaces the error with its loading state.
	void client.prefetchQuery({
		queryKey,
		queryFn: () => new Promise<never>(() => {}),
	});
	await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	client.setQueryData(queryKey, {
		points: 415,
		level: trophyLevelFor(415),
		trophies: [],
	});
	expect(await screen.findByRole("heading", { name: /Blaze/ })).toBeTruthy();
	expect(screen.getByRole("button", { name: /415 XP/ })).toBeTruthy();
});

describe("ProjectBar", () => {
	it("shows the project name and hides the expand button while the chat is open", () => {
		renderBar(true);
		expect(screen.getByText("Nadi Fitness")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Show the chat" })).toBeNull();
	});

	it("opens the chat from the expand button while the chat is closed", () => {
		const { onExpandChat } = renderBar(false);
		fireEvent.click(screen.getByRole("button", { name: "Show the chat" }));
		expect(onExpandChat).toHaveBeenCalledOnce();
	});
});

describe("ViewSwitcher", () => {
	it("reveals the selected work view under the chat on a phone", () => {
		function PhoneViews() {
			const [isOpen, onOpenChange] = useState(true);
			const [view, onChangeView] = useState<"preview" | "more">("preview");
			return createElement(ViewSwitcher, {
				view,
				onChangeView,
				mobileChat: { isOpen, onOpenChange },
			});
		}

		renderControls(createElement(PhoneViews));

		const selected = () => screen.getByRole("button", { pressed: true });
		const preview = screen.getByRole("button", { name: "Preview" });
		expect(selected()).not.toBe(preview);
		fireEvent.click(preview);
		expect(selected()).toBe(preview);
		const chat = screen.getByRole("button", { name: "Chat" });
		fireEvent.click(chat);
		expect(selected()).toBe(chat);
		const more = screen.getByRole("button", { name: "More" });
		fireEvent.click(more);
		expect(selected()).toBe(more);
	});

	it("lists Preview and More, and no Cloud or Code view", () => {
		const onChangeView = vi.fn();
		renderControls(
			createElement(ViewSwitcher, { view: "preview", onChangeView }),
		);

		const views = screen.getByRole("group", { name: "Workspace views" });
		expect(
			[...views.querySelectorAll("button")].map(
				(button) => button.getAttribute("aria-label") ?? button.textContent,
			),
		).toEqual(["Preview", "More"]);

		fireEvent.click(screen.getByRole("button", { name: "More" }));
		expect(onChangeView).toHaveBeenCalledWith("more");
	});
});
