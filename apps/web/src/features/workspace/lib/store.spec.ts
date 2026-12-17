// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { fallbackDictionary, I18nProvider } from "@wandit/internationalization";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_OPEN_STORAGE_KEY } from "./constants";
import { useWorkspace, WorkspaceProvider } from "./store";

// The test needs the pane state without a router or a network request.
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

afterEach(() => {
	cleanup();
	window.localStorage.removeItem(CHAT_OPEN_STORAGE_KEY);
});

it.each([
	{ isMobile: true, staysOpen: false },
	{ isMobile: false, staysOpen: true },
])("reveals the Page tab from chat when isMobile is $isMobile", ({
	isMobile,
	staysOpen,
}) => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	const { result } = renderHook(useWorkspace, {
		wrapper: ({ children }: { children: ReactNode }) => {
			const workspace = {
				projectId: "sample",
				tab: "page" as const,
				isMobile,
				children,
			};
			const language = {
				locale: "en" as const,
				dictionary: fallbackDictionary,
				setLocale: () => {},
				children: createElement(WorkspaceProvider, workspace),
			};
			return createElement(
				QueryClientProvider,
				{ client },
				createElement(I18nProvider, language),
			);
		},
	});

	// A completed build can link to the active tab. The URL then stays the same.
	expect(result.current.chatOpen).toBe(true);
	act(() => result.current.setTab("page"));
	expect(result.current.chatOpen).toBe(staysOpen);
});
