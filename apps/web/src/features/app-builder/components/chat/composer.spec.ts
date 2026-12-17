// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { fallbackDictionary, I18nProvider } from "@wandit/internationalization";
import { TooltipProvider } from "@wandit/ui/components/tooltip";
import { type ComponentProps, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	Composer,
	type ComposerProps,
	type ComposerSubmitOverride,
} from "./composer";

// The page mounts one TooltipProvider; the icon buttons need it too.
function renderComposer(props: Partial<ComposerProps> = {}) {
	// The API admits every send of these cases.
	const onSend = vi.fn<ComposerProps["onSend"]>(async () => true);
	// I18nProvider requires children in its props type for createElement calls.
	// The dictation hook refreshes the credits, so it needs a query client.
	const client = new QueryClient();
	const tree = (pendingDraft: ComposerProps["pendingDraft"]) => {
		const providerProps: ComponentProps<typeof I18nProvider> = {
			locale: "en",
			dictionary: fallbackDictionary,
			setLocale: () => {},
			children: createElement(
				QueryClientProvider,
				{ client },
				createElement(
					TooltipProvider,
					null,
					createElement(Composer, {
						targets: [],
						onRemoveTarget: vi.fn(),
						isSending: false,
						onSend,
						placeholder: "Ask Wandit…",
						isPlanMode: false,
						onPlanModeChange: vi.fn(),
						// No tier list: the menu hides, as while the list loads.
						modelPick: {
							tiers: undefined,
							modelId: undefined,
							setModelId: vi.fn(),
							thinking: "balanced",
							setThinking: vi.fn(),
						},
						modelLock: null,
						canCloneSite: false,
						contextUsage: null,
						...props,
						pendingDraft,
					}),
				),
			),
		};
		return createElement(I18nProvider, providerProps);
	};
	const { rerender } = render(tree(props.pendingDraft));
	return {
		onSend,
		insert: (pendingDraft: ComposerProps["pendingDraft"]) =>
			rerender(tree(pendingDraft)),
		textarea: screen.getByRole<HTMLTextAreaElement>("textbox"),
	};
}

function typeAndEnter(textarea: HTMLTextAreaElement, value: string) {
	fireEvent.change(textarea, { target: { value } });
	fireEvent.keyDown(textarea, { key: "Enter" });
}

// jsdom has no layout: no ResizeObserver for the popover and the @-tag, and
// no scrollIntoView for the active row of the sources menu (cmdk).
class ResizeObserverStub implements ResizeObserver {
	disconnect() {}
	observe() {}
	takeRecords(): ResizeObserverEntry[] {
		return [];
	}
	unobserve() {}
}

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", ResizeObserverStub);
	Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("Composer", () => {
	const standardTier = {
		id: "standard" as const,
		hasThinking: false,
		isStandard: true,
		costRatio: 1,
	};
	const nuclearTier = {
		id: "nuclear" as const,
		hasThinking: true,
		isStandard: false,
		costRatio: 5,
	};

	it("keeps keyboard focus in the menu when only one tier is available", async () => {
		renderComposer({
			modelPick: {
				tiers: [standardTier],
				modelId: "standard",
				setModelId: vi.fn(),
				thinking: "balanced",
				setThinking: vi.fn(),
			},
		});
		fireEvent.click(screen.getByRole("button", { name: "Model: Standard" }));
		const balanced = await screen.findByRole("radio", { name: "Balanced" });
		await waitFor(() => expect(document.activeElement).toBe(balanced));
	});

	it("quotes the Nuclear price and keeps the current tier until confirmation", async () => {
		const setModelId = vi.fn();
		renderComposer({
			modelPick: {
				tiers: [standardTier, nuclearTier],
				modelId: "standard",
				setModelId,
				thinking: "balanced",
				setThinking: vi.fn(),
			},
		});
		fireEvent.click(screen.getByRole("button", { name: "Model: Standard" }));
		const nuclearButton = screen.getByRole("button", { name: /^Nuclear/ });
		fireEvent.click(nuclearButton);
		const dialog = await screen.findByRole("dialog", {
			name: "Nuclear mode",
			description: /≈ ×5/,
		});
		fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
		expect(setModelId).not.toHaveBeenCalled();
		fireEvent.click(nuclearButton);
		fireEvent.click(
			await screen.findByRole("button", { name: "Launch Nuclear" }),
		);
		expect(setModelId).toHaveBeenCalledExactlyOnceWith("nuclear");
	});

	it("appends each feature request once and leaves it in focus for review", () => {
		const consumed = vi.fn();
		const { insert, onSend, textarea } = renderComposer({
			onConsumePendingDraft: consumed,
		});
		fireEvent.change(textarea, { target: { value: "Keep this" } });
		insert({ id: 1, text: "Add a chat" });
		insert({ id: 1, text: "Add a chat" });
		expect(textarea.value).toBe("Keep this\n\nAdd a chat");
		expect(document.activeElement).toBe(textarea);
		expect(consumed).toHaveBeenCalledTimes(1);
		fireEvent.change(textarea, { target: { value: "  " } });
		insert({ id: 2, text: "Add a chat" });
		expect(textarea.value).toBe("Add a chat");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("sends the trimmed draft on Enter and clears it", () => {
		const { onSend, textarea } = renderComposer();
		typeAndEnter(textarea, "  Add a login page  ");
		expect(onSend).toHaveBeenCalledWith({
			text: "Add a login page",
			files: [],
		});
		expect(textarea.value).toBe("");
	});

	it("sends the @-tag picked with Enter as the action, then clears it", () => {
		const { onSend, textarea } = renderComposer();
		fireEvent.change(textarea, { target: { value: "@web" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(textarea.value).toBe("");
		expect(
			screen.getByRole("button", { name: "Remove @Web search" }),
		).toBeTruthy();
		typeAndEnter(textarea, "Latest React version");
		expect(onSend).toHaveBeenCalledWith({
			text: "Latest React version",
			files: [],
			action: { kind: "web_search" },
		});
		expect(
			screen.queryByRole("button", { name: "Remove @Web search" }),
		).toBeNull();
	});

	it("removes the tag on Backspace at the start of the textarea", () => {
		const { textarea } = renderComposer();
		fireEvent.change(textarea, { target: { value: "@deep" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		fireEvent.keyDown(textarea, { key: "Backspace" });
		expect(
			screen.queryByRole("button", { name: "Remove @Deep search" }),
		).toBeNull();
	});

	it("keeps an @ after a letter as text, like an email, and opens no menu", () => {
		const { onSend, textarea } = renderComposer();
		typeAndEnter(textarea, "Ping a@web");
		expect(onSend).toHaveBeenCalledWith({ text: "Ping a@web", files: [] });
	});

	it("never sends a whitespace-only draft", () => {
		const { onSend, textarea } = renderComposer();
		typeAndEnter(textarea, "   ");
		expect(onSend).not.toHaveBeenCalled();
		expect(
			screen.getByRole("button", { name: "Send" }).hasAttribute("disabled"),
		).toBe(true);
	});

	it("keeps the draft on Shift+Enter and on an IME Enter", () => {
		const { onSend, textarea } = renderComposer();
		fireEvent.change(textarea, { target: { value: "First line" } });
		fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
		fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
		expect(onSend).not.toHaveBeenCalled();
	});

	it("locks the textarea and the send button while a turn runs", () => {
		const { textarea } = renderComposer({ isSending: true });
		expect(textarea.hasAttribute("disabled")).toBe(true);
		expect(
			screen.getByRole("button", { name: "Send" }).hasAttribute("disabled"),
		).toBe(true);
	});

	it("replaces send and any tray button with Stop when onCancel is set", () => {
		const onCancel = vi.fn();
		renderComposer({
			isSending: true,
			onCancel,
			submitOverride: {
				label: "Choose this option",
				disabled: false,
				onSubmit: vi.fn(async () => true),
			},
		});
		expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Choose this option" }),
		).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Stop" }));
		expect(onCancel).toHaveBeenCalledOnce();
	});

	it("renders the top slot above the textarea and reports each draft change", () => {
		const onDraftChange = vi.fn();
		const { textarea } = renderComposer({
			topSlot: createElement("p", null, "Which style?"),
			onDraftChange,
		});
		expect(screen.getByText("Which style?")).toBeTruthy();
		fireEvent.change(textarea, { target: { value: "Green" } });
		expect(onDraftChange).toHaveBeenLastCalledWith("Green");
	});

	it("answers the tray with an empty draft when the override allows it", () => {
		const onSubmit = vi.fn<ComposerSubmitOverride["onSubmit"]>(
			async () => true,
		);
		const { onSend } = renderComposer({
			submitOverride: {
				label: "Choose this option",
				disabled: false,
				onSubmit,
			},
		});
		expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Choose this option" }));
		expect(onSubmit).toHaveBeenCalledWith("");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("sends the typed draft to the override on Enter and clears it", () => {
		const onSubmit = vi.fn<ComposerSubmitOverride["onSubmit"]>(
			async () => true,
		);
		const { textarea } = renderComposer({
			submitOverride: { label: "Answer", disabled: false, onSubmit },
		});
		typeAndEnter(textarea, "  Use green  ");
		expect(onSubmit).toHaveBeenCalledWith("Use green");
		expect(textarea.value).toBe("");
	});

	it("puts the typed text and the long paste back when the API refuses the tray answer", async () => {
		const onSubmit = vi.fn<ComposerSubmitOverride["onSubmit"]>(
			async () => false,
		);
		const { textarea } = renderComposer({
			submitOverride: { label: "Answer", disabled: false, onSubmit },
		});
		const pasted = "a".repeat(2_000);
		fireEvent.paste(textarea, { clipboardData: { getData: () => pasted } });
		typeAndEnter(textarea, "Use green");
		expect(onSubmit).toHaveBeenCalledWith(`Use green\n\n${pasted}`);
		await waitFor(() => expect(textarea.value).toBe("Use green"));
		expect(screen.getByText("Text · 2K chars")).toBeTruthy();
	});

	it("locks the answer button while the override is incomplete", () => {
		const onSubmit = vi.fn<ComposerSubmitOverride["onSubmit"]>(
			async () => true,
		);
		const { textarea } = renderComposer({
			submitOverride: { label: "Choose an option", disabled: true, onSubmit },
		});
		typeAndEnter(textarea, "text");
		expect(onSubmit).not.toHaveBeenCalled();
		expect(
			screen
				.getByRole("button", { name: "Choose an option" })
				.hasAttribute("disabled"),
		).toBe(true);
	});
});
