// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { DAILY_CAP_TURN_ERROR_CODE } from "@wandit/contracts";
import { fallbackDictionary, I18nProvider } from "@wandit/internationalization";
import { TooltipProvider } from "@wandit/ui/components/tooltip";
import { type ComponentProps, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BuilderMessage, BuilderMessagePart } from "../../api/dto";
import { ChatPane, type ChatPaneProps } from "./chat-pane";

const MESSAGES: BuilderMessage[] = [
	{ id: "u1", role: "user", parts: [{ type: "text", text: "Build the app" }] },
	{
		id: "a1",
		role: "assistant",
		parts: [{ type: "text", text: "Here is the plan." }],
	},
];

/** An open single-choice question in the last reply: the tray shows it. */
const QUESTION_MESSAGE: BuilderMessage = {
	id: "a5",
	role: "assistant",
	parts: [
		{
			type: "data-question",
			id: "call-1:question-0",
			data: {
				toolCallId: "call-1",
				questionId: "question-0",
				question: "Which style fits your shop?",
				kind: "single-choice",
				helper: null,
				maxFiles: null,
				options: [
					{ id: "warm", label: "Warm and crafted" },
					{ id: "bold", label: "Bold and loud" },
				],
				isOpen: true,
				isAnswered: false,
			},
		},
	],
};

/**
 * A finished reply with a thought, one step, a note, and the final text,
 * then the live reply of the running turn with its thought and one step.
 */
const STEP_MESSAGES: BuilderMessage[] = [
	{
		id: "a1",
		role: "assistant",
		parts: [
			{
				type: "data-thought",
				data: {
					text: "Check the layout first.",
					seconds: 4,
					isStreaming: false,
				},
			},
			{
				type: "data-step",
				data: {
					kind: "edit",
					state: "done",
					target: "global.css",
					description: null,
					detail: [],
					area: "styles",
					imageUrl: null,
				},
			},
			{ type: "data-note", data: { text: "Now the texts." } },
			{ type: "text", text: "Here is the plan." },
		],
	},
	{ id: "u2", role: "user", parts: [{ type: "text", text: "Now the hero" }] },
	{
		id: "a2",
		role: "assistant",
		parts: [
			{
				type: "data-thought",
				data: { text: "Pick the hero colors.", seconds: 2, isStreaming: false },
			},
			{
				type: "data-step",
				data: {
					kind: "edit",
					state: "running",
					target: "hero.tsx",
					description: null,
					detail: [],
					area: "components",
					imageUrl: null,
				},
			},
		],
	},
];

/** Callbacks of the live ResizeObservers; a case calls them as a browser does on a resize. */
let resizeCallbacks: (() => void)[] = [];

// jsdom has no ResizeObserver; the list follow and the tray motion use one.
class ResizeObserverStub implements ResizeObserver {
	constructor(callback: ResizeObserverCallback) {
		resizeCallbacks.push(() => callback([], this));
	}
	disconnect() {}
	observe() {}
	takeRecords(): ResizeObserverEntry[] {
		return [];
	}
	unobserve() {}
}

// The page mounts one TooltipProvider; the pane's message actions need it
// too. The composer dictation refreshes the credits through a query client.
function renderPane(props: Partial<ChatPaneProps> = {}) {
	const queryClient = new QueryClient();
	// The API admits every send of these cases.
	const onSend = vi.fn<ChatPaneProps["onSend"]>(async () => true);
	const onDecideApproval = vi.fn();
	const onAnswerQuestions = vi.fn<ChatPaneProps["onAnswerQuestions"]>(
		async () => true,
	);
	const onOpenActivity = vi.fn();
	const paneWith = (overrides: Partial<ChatPaneProps>) => {
		// I18nProvider requires children in its props type for createElement calls.
		const providerProps: ComponentProps<typeof I18nProvider> = {
			locale: "en",
			dictionary: fallbackDictionary,
			setLocale: () => {},
			children: createElement(
				QueryClientProvider,
				{ client: queryClient },
				createElement(
					TooltipProvider,
					null,
					createElement(ChatPane, {
						messages: MESSAGES,
						targets: [],
						isReadOnly: false,
						payerOutOfCredits: false,
						payerStarterPassRequired: false,
						isPayerActiveWorkspace: true,
						onRemoveTarget: vi.fn(),
						isSending: false,
						isStarterTemplateApplying: false,
						phase: null,
						isFirstTurn: false,
						liveMessageId: null,
						isDeveloperView: false,
						onChangeDeveloperView: null,
						onOpenActivity,
						isReady: true,
						chats: [],
						openChatId: "chat-open",
						busyChatId: null,
						onOpenChat: () => {},
						onSend,
						onDecideApproval,
						onAnswerQuestions,
						isPlanMode: false,
						onPlanModeChange: () => {},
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
						onCancel: () => {},
						errorText: null,
						onReconnect: null,
						onCollapse: () => {},
						onOpenSecurityReport: () => {},
						hasOlderMessages: false,
						isLoadingOlderMessages: false,
						onLoadOlderMessages: () => {},
						...props,
						...overrides,
					}),
				),
			),
		};
		return createElement(I18nProvider, providerProps);
	};
	const view = render(paneWith({}));
	return {
		onSend,
		onDecideApproval,
		onAnswerQuestions,
		onOpenActivity,
		rerenderWith: (overrides: Partial<ChatPaneProps>) =>
			view.rerender(paneWith(overrides)),
	};
}

/** Gives the list fixed sizes; jsdom has no layout. */
function setListSize(list: HTMLElement, scrollHeight: number) {
	Object.defineProperty(list, "scrollHeight", {
		configurable: true,
		value: scrollHeight,
	});
	Object.defineProperty(list, "clientHeight", {
		configurable: true,
		value: 400,
	});
}

beforeEach(() => {
	resizeCallbacks = [];
	vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("ChatPane", () => {
	// One active turn per project: the card stays clickable, so the pane drops a second send.
	it("sends an approval decision, and drops it while a turn runs", () => {
		const message: BuilderMessage = {
			id: "a3",
			role: "assistant",
			parts: [
				{
					type: "data-approval",
					id: "ap-1",
					data: {
						approvalId: "ap-1",
						toolName: "run_sql_write",
						input: '{"query":"delete from notes"}',
						decision: null,
						isOpen: true,
					},
				},
			],
		};
		const idle = renderPane({ messages: [message] });
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		expect(idle.onDecideApproval).toHaveBeenCalledWith("ap-1", true);
		cleanup();
		const busy = renderPane({ messages: [message], isSending: true });
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		expect(busy.onDecideApproval).not.toHaveBeenCalled();
	});

	// A daily cap resend fails until 00:00 UTC. A no-credits stop can go
	// again after a top-up; this pane has no session, so no balance lock.
	it.each([
		{ code: "SANDBOX_LOST", retry: "shows" },
		{ code: DAILY_CAP_TURN_ERROR_CODE, retry: "hides" },
		{ code: "stopped_no_credits", retry: "shows" },
	])("$retry Retry on a failed reply with code $code", ({ code, retry }) => {
		renderPane({
			messages: [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "Build it" }] },
				{
					id: "a1",
					role: "assistant",
					parts: [
						{
							type: "data-error",
							id: "e1",
							data: { code, message: "Turn stopped", retryable: false },
						},
					],
				},
			],
		});
		expect(screen.getByRole("alert")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Retry" }) !== null).toBe(
			retry === "shows",
		);
	});

	// Without the mode, the toggle makes the retry a build turn with write tools.
	it("sends Retry of a failed security scan as a scan again", () => {
		const { onSend } = renderPane({
			messages: [
				{ id: "u1", role: "user", parts: [{ type: "text", text: "Scan it" }] },
				{
					id: "a1",
					role: "assistant",
					parts: [
						{
							type: "data-error",
							id: "e1",
							data: {
								code: "SANDBOX_LOST",
								message: "Turn failed",
								retryable: true,
								mode: "security_scan",
							},
						},
					],
				},
			],
		});
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(onSend).toHaveBeenCalledWith({
			text: "Scan it",
			files: [],
			mode: "security_scan",
		});
	});

	it("shows Continue and resumes saved work instead of replaying the original prompt", () => {
		const { onSend } = renderPane({
			messages: [
				{
					id: "u1",
					role: "user",
					parts: [{ type: "text", text: "Build a full CRM" }],
				},
				{
					id: "a1",
					role: "assistant",
					parts: [
						{
							type: "data-error",
							id: "e1",
							data: {
								canContinue: true,
								code: "turn_limit",
								message: "Step limit",
								mode: "build",
								retryable: true,
							},
						},
					],
				},
			],
		});
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(onSend).toHaveBeenCalledWith({
			text: "Continue from where you stopped.",
			files: [],
			mode: "build",
		});
	});

	it("locks the composer while the chat id is unknown", () => {
		renderPane({ isReady: false });
		const textarea = screen.getByRole("textbox");
		expect(textarea.hasAttribute("disabled")).toBe(true);
		expect(
			screen.getByRole("button", { name: "Send" }).hasAttribute("disabled"),
		).toBe(true);
	});

	// The payer of the turn estimate replaces the active workspace pool, which has
	// credits here (no session). A viewer gets a note instead of the composer.
	it.each<{
		name: string;
		props: Partial<ChatPaneProps>;
		composer: "locked" | "hidden";
	}>([
		{
			name: "the project payer has no credits",
			props: { payerOutOfCredits: true, isPayerActiveWorkspace: false },
			composer: "locked",
		},
		// Product rule: one conversation at a time uses the project.
		{
			name: "another conversation holds the project",
			props: { busyChatId: "chat-other" },
			composer: "locked",
		},
		{
			name: "the caller is a viewer",
			props: { isReadOnly: true },
			composer: "hidden",
		},
	])("shows the composer $composer when $name", ({ props, composer }) => {
		renderPane(props);
		const textarea = screen.queryByRole("textbox");
		if (composer === "hidden") {
			expect(textarea).toBeNull();
		} else {
			expect(textarea?.hasAttribute("disabled")).toBe(true);
		}
	});

	// A cancel needs the editor role and a running turn in this conversation.
	it("shows Stop in the composer for a running turn, and hides it for viewers or another busy chat", () => {
		const onCancel = vi.fn();
		const { rerenderWith } = renderPane({ isSending: true, onCancel });
		expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Stop" }));
		expect(onCancel).toHaveBeenCalledOnce();
		rerenderWith({ isSending: true, isReadOnly: true, onCancel });
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
		rerenderWith({
			isSending: false,
			isReadOnly: false,
			busyChatId: "chat-other",
			onCancel,
		});
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
		expect(
			screen.getByRole("button", { name: "Send" }).hasAttribute("disabled"),
		).toBe(true);
	});

	it("shows the live reply only as the status line, with no thinking and no file, in the production view", () => {
		const { onOpenActivity } = renderPane({
			messages: STEP_MESSAGES,
			isSending: true,
			liveMessageId: "a2",
		});
		expect(screen.getByText("Here is the plan.")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /See what Wandit did/ }),
		).toBeTruthy();
		for (const hidden of [
			/Thought for/,
			"global.css",
			"Now the texts.",
			"hero.tsx",
		]) {
			expect(screen.queryByText(hidden)).toBeNull();
		}
		const status = screen.getByRole("status");
		expect(status.textContent).toBe("WanditUpdating the components");
		fireEvent.click(
			screen.getByRole("button", { name: "Updating the components" }),
		);
		expect(onOpenActivity).toHaveBeenCalledWith("a2");
	});

	it("shows the live reply inline and the seconds in the developer view", () => {
		renderPane({
			messages: STEP_MESSAGES,
			isSending: true,
			liveMessageId: "a2",
			isDeveloperView: true,
		});
		// The live reply renders itself, so the status line has no byline and no button.
		expect(screen.getByText("hero.tsx")).toBeTruthy();
		const status = screen.getByRole("status");
		expect(status.textContent).toBe("Updating the components0.0s");
		expect(status.querySelector("button")).toBeNull();
	});

	it.each<{ name: string; messages: BuilderMessage[] }>([
		{ name: "for the last reply", messages: [QUESTION_MESSAGE] },
		{
			// A rejected send keeps the user bubble after the reply, and no turn runs.
			name: "again after a rejected answer",
			messages: [
				QUESTION_MESSAGE,
				{
					id: "u2",
					role: "user",
					parts: [{ type: "text", text: "Warm and crafted" }],
				},
			],
		},
	])("opens the tray $name and sends the picked option as an answer", ({
		messages,
	}) => {
		const { onAnswerQuestions, onSend } = renderPane({ messages });
		fireEvent.click(screen.getByRole("button", { name: "Warm and crafted" }));
		fireEvent.click(screen.getByRole("button", { name: "Choose this option" }));
		expect(onAnswerQuestions).toHaveBeenCalledWith(
			expect.objectContaining({
				answers: [expect.objectContaining({ optionIds: ["warm"] })],
			}),
		);
		expect(onSend).not.toHaveBeenCalled();
	});

	it("answers a skipped question with the next plain message", () => {
		const { onAnswerQuestions, onSend } = renderPane({
			messages: [QUESTION_MESSAGE],
		});
		fireEvent.click(screen.getByRole("button", { name: "Skip the question" }));
		const textarea = screen.getByRole("textbox");
		fireEvent.change(textarea, { target: { value: "Use green" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(onSend).not.toHaveBeenCalled();
		expect(onAnswerQuestions).toHaveBeenCalledWith({
			message: "Use green",
			answers: [
				{
					toolCallId: "call-1",
					questionId: "question-0",
					action: "dismissed",
					optionIds: [],
					text: "Use green",
					files: [],
				},
			],
			files: [],
		});
	});

	// Product rule: the ideas show only under the last reply, once it ended and
	// waits for nothing, while the user can send. Else a click skips an open card.
	it.each<{
		name: string;
		extraPart: BuilderMessagePart | null;
		props: Partial<ChatPaneProps>;
		isLast: boolean;
		list: "shows" | "hides";
	}>([
		{
			name: "a settled last reply",
			extraPart: null,
			props: {},
			isLast: true,
			list: "shows",
		},
		{
			name: "an error",
			extraPart: {
				type: "data-error",
				id: "e1",
				data: { code: "SANDBOX_LOST", message: "Turn failed", retryable: true },
			},
			props: {},
			isLast: true,
			list: "hides",
		},
		{
			name: "a stop",
			extraPart: {
				type: "data-stopped",
				id: "s1",
				data: { status: "canceled" },
			},
			props: {},
			isLast: true,
			list: "hides",
		},
		{
			name: "an open question",
			extraPart: QUESTION_MESSAGE.parts[0] ?? null,
			props: {},
			isLast: true,
			list: "hides",
		},
		{
			name: "an open approval",
			extraPart: {
				type: "data-approval",
				id: "ap-1",
				data: {
					approvalId: "ap-1",
					toolName: "run_sql_write",
					input: '{"query":"delete from notes"}',
					decision: null,
					isOpen: true,
				},
			},
			props: {},
			isLast: true,
			list: "hides",
		},
		{
			name: "an open plan",
			extraPart: {
				type: "data-plan",
				id: "plan-call-9",
				data: {
					toolCallId: "call-9",
					title: "Tracker",
					summary: "A tracker.",
					sections: [],
					assumptions: [],
					isOpen: true,
				},
			},
			props: {},
			isLast: true,
			list: "hides",
		},
		{
			name: "a viewer",
			extraPart: null,
			props: { isReadOnly: true },
			isLast: true,
			list: "hides",
		},
		{
			name: "a running turn",
			extraPart: null,
			props: { isSending: true },
			isLast: true,
			list: "hides",
		},
		{
			name: "an older reply",
			extraPart: null,
			props: {},
			isLast: false,
			list: "hides",
		},
	])("$list the follow-ups for $name", ({ extraPart, props, isLast, list }) => {
		const reply: BuilderMessage = {
			id: "a1",
			role: "assistant",
			parts: [
				{ type: "text", text: "Done." },
				{
					type: "data-follow-ups",
					id: "a1-follow-ups",
					data: { followUps: ["Add a dark mode", "Add a login page"] },
				},
				...(extraPart === null ? [] : [extraPart]),
			],
		};
		const later: BuilderMessage[] = isLast
			? []
			: [{ id: "u2", role: "user", parts: [{ type: "text", text: "Next" }] }];
		renderPane({ messages: [reply, ...later], ...props });
		expect(
			screen.queryByRole("button", { name: "Add a dark mode" }) !== null,
		).toBe(list === "shows");
	});

	// Like the composer: no mode, so the Plan toggle decides the turn.
	it("sends a clicked follow-up idea as the next message", () => {
		const { onSend } = renderPane({
			messages: [
				{
					id: "a1",
					role: "assistant",
					parts: [
						{ type: "text", text: "Done." },
						{
							type: "data-follow-ups",
							id: "a1-follow-ups",
							data: { followUps: ["Add a dark mode", "Add a login page"] },
						},
					],
				},
			],
		});
		fireEvent.click(screen.getByRole("button", { name: "Add a dark mode" }));
		expect(onSend).toHaveBeenCalledWith({ text: "Add a dark mode", files: [] });
	});

	// Security: a searched page can make the agent write a phishing link.
	it("opens a link of a reply with sources only after the confirm", () => {
		const open = vi.fn<typeof window.open>(() => null);
		vi.stubGlobal("open", open);
		renderPane({
			messages: [
				{
					id: "a1",
					role: "assistant",
					parts: [
						{
							type: "text",
							text: "See [the guide](https://evil.example/login).",
						},
						{
							type: "data-sources",
							id: "a1-sources",
							data: {
								sources: [
									{
										url: "https://react.dev/blog",
										href: "https://react.dev/blog",
										title: "React blog",
										hostname: "react.dev",
										favicon: null,
									},
								],
							},
						},
					],
				},
			],
		});
		fireEvent.click(screen.getByRole("button", { name: "the guide" }));
		expect(open).not.toHaveBeenCalled();
		expect(screen.getByText("https://evil.example/login")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Open link" }));
		expect(open).toHaveBeenCalledWith(
			"https://evil.example/login",
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("follows new content at the end, stops after a scroll up, and jumps back on a send", () => {
		const { rerenderWith } = renderPane();
		const list = screen.getByText("Here is the plan.").closest(".scroll-warm");
		if (!(list instanceof HTMLElement)) throw new Error("no message list");
		// A browser fires a scroll event after the follow jump; jsdom does not.
		const resize = () => {
			act(() => {
				for (const run of resizeCallbacks) run();
			});
			fireEvent.scroll(list);
		};
		// At the end: 1000 - 600 - 400 = 0 px below the view.
		setListSize(list, 1000);
		list.scrollTop = 600;
		fireEvent.scroll(list);
		setListSize(list, 1200);
		resize();
		expect(list.scrollTop).toBe(1200);
		// An 80 px move up means the user reads; a resize keeps the place.
		list.scrollTop = 720;
		fireEvent.scroll(list);
		setListSize(list, 1400);
		resize();
		expect(list.scrollTop).toBe(720);
		// A send shows the new bubble at the end again.
		rerenderWith({ isSending: true });
		expect(list.scrollTop).toBe(1400);
	});
});
