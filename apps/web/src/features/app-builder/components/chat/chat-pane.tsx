/**
 * The chat header holds the conversation menu and a new chat shortcut for editors.
 * Local development adds a view switch. Desktop adds a collapse button.
 * A running turn shows its status and a Stop button. While another conversation holds the
 * project, the send locks and a strip above the composer opens that
 * conversation. Below sit the message list, one status line while a
 * turn runs, an alert row (`errorText`), and the composer. The list has a
 * "Load earlier messages" button while older pages exist. The alert row
 * shows a refused send or a lost stream. It has a Reconnect button when
 * `onReconnect` is set.
 * When the agent asks the user something, the request tray opens on top of
 * the composer. While the payer has no credits or needs the Starter pass, the send locks and a
 * strip shows above the composer: the upgrade strip when the payer is the
 * active workspace, else a note to ask the owner. While the host applies a
 * starter template, the send locks and a hint shows there. While GitHub has commits
 * that the project did not pull, a GitHub strip with Update shows above the
 * composer too. A project viewer gets a note instead of the composer, no
 * Stop, no Retry, no GitHub strip, and no card actions.
 * A failed last reply gets a Retry button that sends its user message
 * again, except a stop on the daily AI limit, and while the payer has no
 * credits. The plan card's
 * "Build this plan" sends a build turn, and Retry of a failed security scan
 * sends a scan. A follow-up idea under the last finished reply sends like
 * the composer. The other sends carry no mode. The
 * thread hook then uses the Plan toggle. An approval answer is always a
 * build. In the production view, the live
 * reply shows only as the status line. Under the composer, a line shows the
 * full cost of the chat after its first turn. Rendered by
 * pages/app-builder-page.tsx, which owns the thread hook, the model pick,
 * the chat cost, the GitHub pull, the conversation list, and the details
 * panel. The page gives the pane a new React key for each conversation.
 * The draft, the files, the tray, and the scroll state then start again.
 * Renders chat-switcher.tsx, chat-message.tsx, working-row.tsx, composer.tsx,
 * chat-cost-line.tsx, github-update-banner.tsx, ReplyReportDialog, and the request tray.
 */

import { ArrowsClockwiseIcon } from "@phosphor-icons/react/ArrowsClockwise";
import { ChatCircleIcon } from "@phosphor-icons/react/ChatCircle";
import { CodeIcon } from "@phosphor-icons/react/Code";
import { NotePencilIcon } from "@phosphor-icons/react/NotePencil";
import { SidebarSimpleIcon } from "@phosphor-icons/react/SidebarSimple";
import { StopIcon } from "@phosphor-icons/react/Stop";
import { WarningCircleIcon } from "@phosphor-icons/react/WarningCircle";
import {
	type BuilderTurnAction,
	type ChatCostResponse,
	DAILY_CAP_TURN_ERROR_CODE,
	MEMBER_LIMIT_TURN_ERROR_CODE,
	type PreviewTarget,
	type ProjectChat,
	TURN_LIMIT_ERROR_CODE,
	type TurnQuestionAnswer,
	type TurnSecretAnswer,
	type TurnStreamPhase,
} from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import { Skeleton } from "@wandit/ui/components/skeleton";
import { cn } from "@wandit/ui/lib/utils";
import type { FileUIPart } from "ai";
import { AnimatePresence, MotionConfig } from "motion/react";
import { useRef, useState } from "react";

import { Spark } from "@/components/logo";
import { OutOfCreditsBanner, useOutOfCredits } from "@/features/credits";
import { ReplyReportDialog, type ReplyReportTarget } from "@/features/feedback";
import { useTranslation } from "@/lib/i18n";
import type { SendBuilderMessageInput } from "../../api/app-builder.services";
import type { BuilderMessage } from "../../api/dto";
import {
	type ContextUsage,
	isActivityPart,
	liveStatusOf,
} from "../../lib/turn-parts";
import { useAutoScroll } from "../../lib/use-auto-scroll";
import type { BuilderModelPick } from "../../lib/use-builder-model-pick";
import { type TrayQuestion, useRequestTray } from "../../lib/use-request-tray";
import { SegmentedControl } from "../shell/segmented-control";
import { IconAction, TOOLBAR_ICON_BUTTON_CLASS } from "../shell/top-bar";
import { ChatCostLine } from "./chat-cost-line";
import { ChatMessageView } from "./chat-message";
import { ChatSwitcher } from "./chat-switcher";
import { Composer, type ComposerProps } from "./composer";
import { GithubUpdateBanner } from "./github-update-banner";
import { CARD_SECONDARY_BUTTON_CLASS } from "./message-card";
import type { ModelLock } from "./model-lock-chip";
import { RequestTray } from "./request-tray/request-tray";
import { SecretRequestTray } from "./request-tray/secret-request-tray";
import { TrayReveal } from "./request-tray/tray-reveal";
import { WorkingRow } from "./working-row";

/** Props from pages/app-builder-page.tsx; most values come from useBuilderThread. */
export type ChatPaneProps = Pick<
	ComposerProps,
	"pendingDraft" | "onConsumePendingDraft"
> & {
	/** V2 project id, used by the inline encrypted secret tray. Optional in isolated pane specs. */
	projectId?: string;
	/** Messages of the thread, oldest first. */
	messages: BuilderMessage[];
	/** Elements picked in the preview for the next turn. The composer shows them as chips. */
	targets: PreviewTarget[];
	/** True for a project viewer, from `project.access.role` in the page. The pane then sends nothing. */
	isReadOnly: boolean;
	/**
	 * True when the pool that pays for this project has no credits, from the
	 * `payer` field of the turn estimate. Undefined when an older API sends no
	 * payer: the pane then reads the pool of the active workspace, as before.
	 */
	payerOutOfCredits: boolean | undefined;
	/**
	 * True when the paying pool must buy the Starter pass first, from the `payer` field of the
	 * turn estimate. Undefined when an older API sends no payer: the pane then reads the active workspace pool.
	 */
	payerStarterPassRequired: boolean | undefined;
	/** True when the paying pool is the active workspace pool. Only then the upgrade strip can sell the credits that unlock the send. */
	isPayerActiveWorkspace: boolean;
	/** Removes the target at this index of `targets`. */
	onRemoveTarget: (index: number) => void;
	/** True while a turn runs. Locks the composer and shows the status line. */
	isSending: boolean;
	/** True while the host applies the starter template of the project, from the page. Locks the composer and shows a hint above it. */
	isStarterTemplateApplying: boolean;
	/** Phase of the running turn, from useBuilderThread. With `isFirstTurn` it picks the status line label before the reply has steps. */
	phase: TurnStreamPhase | null;
	/** True on the first turn of the project, null while the history loads. From useBuilderThread. Picks the preparation lines. */
	isFirstTurn: boolean | null;
	/** Id of the reply that streams now, from useBuilderThread; null while no reply streams. */
	liveMessageId: string | null;
	/** True shows every step inline with the thinking text, and the seconds counter. Only the local dev switch sets it. */
	isDeveloperView: boolean;
	/** Changes the chat view. Null outside local dev: the switch then does not render. */
	onChangeDeveloperView: ((isDeveloperView: boolean) => void) | null;
	/** Opens the details panel of one assistant reply. The summary line and the status line call it. */
	onOpenActivity: (messageId: string) => void;
	/** False until a conversation is open and its history loads or fails. Locks the composer together with `isSending`. */
	isReady: boolean;
	/** Conversations of the project, the most recent activity first. From the conversation list query of the page; empty while it loads. */
	chats: readonly ProjectChat[];
	/** Id of the open conversation, a row of `chats`. Undefined while the list loads. */
	openChatId: string | undefined;
	/** Id of the conversation that holds the project, from useBuilderThread; null when none holds it. Another id than `openChatId` locks the send. */
	busyChatId: string | null;
	/** Opens one conversation. The page writes its id to `?chat=`. */
	onOpenChat: (chatId: string) => void;
	/** Creates an empty conversation and opens it. Absent for a project viewer. */
	onCreateChat?: () => void;
	/** Sends one turn. Resolves false when the API admitted no turn; the composer then gets the draft back. */
	onSend: (input: SendBuilderMessageInput) => Promise<boolean>;
	/** Sends an approval card decision; the pane drops it while a turn runs. */
	onDecideApproval: (approvalId: string, approved: boolean) => void;
	/** Sends the answers of the request tray, with the summary for the user bubble. Resolves like `onSend`. */
	onAnswerQuestions: (input: {
		message: string;
		answers: TurnQuestionAnswer[];
		/** Files of a typed message that also answers a skipped round. */
		files?: FileUIPart[];
		/** The @-tag of that typed message. */
		action?: BuilderTurnAction;
	}) => Promise<boolean>;
	/**
	 * State of the Plan toggle, from useBuilderThread. While a turn runs, it
	 * is the mode of that turn, so it also sets the status label.
	 */
	isPlanMode: boolean;
	/** Sets the Plan toggle. The composer locks the chip while a turn runs. */
	onPlanModeChange: (isPlanMode: boolean) => void;
	/** The model menu state of the project, from useBuilderModelPick. The composer shows the menu next to the Plan chip. */
	modelPick: BuilderModelPick;
	/** The locked model of the open conversation, made by the page. Null before its first turn. Set, the composer shows a lock chip, not the menu. */
	modelLock: ModelLock | null;
	/** True for a web project, from `project.kind` in the page. The sources menu of the composer then lists "Clone website". */
	canCloneSite: boolean;
	/** The full cost of the chat, from the chat cost query of the page. Absent while it loads or after it failed: the line hides. */
	chatCost?: ChatCostResponse;
	/** How full the model context is, from useBuilderThread. The composer shows it as a ring; null shows no ring. */
	contextUsage: ContextUsage | null;
	/** Stops the running turn. The Stop button shows only while `isSending`. */
	onCancel: () => void;
	/** Sentence of the last rejected send or lost stream, or null. Shown as an alert under the list. */
	errorText: string | null;
	/** Opens the stream of the running turn again, from useBuilderThread. Null hides the Reconnect button of the alert. */
	onReconnect: (() => Promise<void>) | null;
	/** Hides the chat. Desktop stores this choice. Phones use the view switcher. */
	onCollapse: () => void;
	/** Opens the Secrets panel from a step row. Absent while the Cloud panels are off. */
	onOpenSecrets?: () => void;
	/** Resumes a paused `request_secret` call after the inline tray encrypts and saves values. */
	onAnswerSecretRequest?: (input: {
		message: string;
		secretAnswer: TurnSecretAnswer;
	}) => Promise<boolean>;
	/** Opens the Security panel from the card of a `security_scan` turn. */
	onOpenSecurityReport: () => void;
	/** True while the stored chat has an older page. Shows the "Load earlier messages" button. From useBuilderThread. */
	hasOlderMessages: boolean;
	/** True while the older page loads. Disables the button. */
	isLoadingOlderMessages: boolean;
	/** Loads the next older page. The list keeps the message the user reads in place. */
	onLoadOlderMessages: () => void;
	/**
	 * The GitHub Update strip, from the page. Absent hides it. The page sets
	 * it while the GitHub status of the project answers `updateAvailable`.
	 * A viewer never sees it: `isReadOnly` hides it.
	 */
	githubUpdate?: {
		/** True while the pull runs. The Update button stays off. */
		isUpdating: boolean;
		/** Starts the pull with the head of the last status answer. */
		onUpdate: () => void;
	};
	className?: string;
};

/**
 * The chat column: header, message list with the status line, the alert row
 * for a refused send or a lost stream (with Reconnect), and composer.
 */
export function ChatPane({
	projectId,
	pendingDraft,
	onConsumePendingDraft,
	messages,
	targets,
	isReadOnly,
	payerOutOfCredits,
	payerStarterPassRequired,
	isPayerActiveWorkspace,
	onRemoveTarget,
	isSending,
	isStarterTemplateApplying,
	phase,
	isFirstTurn,
	liveMessageId,
	isDeveloperView,
	onChangeDeveloperView,
	onOpenActivity,
	isReady,
	chats,
	openChatId,
	busyChatId,
	onOpenChat,
	onCreateChat,
	onSend,
	onDecideApproval,
	onAnswerQuestions,
	isPlanMode,
	onPlanModeChange,
	modelPick,
	modelLock,
	canCloneSite,
	chatCost,
	contextUsage,
	onCancel,
	errorText,
	onReconnect,
	onCollapse,
	onOpenSecrets,
	onAnswerSecretRequest,
	onOpenSecurityReport,
	hasOlderMessages,
	isLoadingOlderMessages,
	onLoadOlderMessages,
	githubUpdate,
	className,
}: ChatPaneProps) {
	const { t } = useTranslation();
	const listRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [draft, setDraft] = useState("");
	const [reportTarget, setReportTarget] = useState<ReplyReportTarget | null>(
		null,
	);
	// Product rule: in production the live reply shows only as the status line.
	// The developer view renders it as it streams, with every step.
	const shownMessages = isDeveloperView
		? messages
		: messages.filter((message) => message.id !== liveMessageId);
	const liveMessage =
		messages.find((message) => message.id === liveMessageId) ?? null;
	const lastMessageId = messages.at(-1)?.id;
	// The balance of the active workspace. An older API sends no payer state,
	// and then this pool counts, as before sharing.
	const activePool = useOutOfCredits();
	// A shared project can bill another pool than the active workspace (workspaces-sharing.md 4).
	const starterPassRequired =
		payerStarterPassRequired ?? activePool.starterPassRequired;
	// Product rule: a pool with no Starter pass cannot spend, so its credits do not unlock the send.
	const outOfCredits =
		(payerOutOfCredits ?? activePool.outOfCredits) || starterPassRequired;
	// Product rule: one conversation at a time uses the project. The API
	// refuses a turn of this conversation while another one holds it.
	const otherBusyChatId = busyChatId === openChatId ? null : busyChatId;
	// False for a viewer, while a turn runs, the chat is not ready, the payer
	// has no credits, another conversation holds the project, or the host
	// applies a starter template: a send then only gets a 403, a 402, or a 409.
	// The composer and the plan card button lock on it.
	const canSend =
		!isReadOnly &&
		!isSending &&
		isReady &&
		!outOfCredits &&
		otherBusyChatId === null &&
		!isStarterTemplateApplying;
	// Retry or Continue is a send too, so it locks on the same rule.
	const retryAction = canSend
		? retryActionOf(messages, t("appBuilder.chat.continueMessage"))
		: null;

	// The tray shows the open questions of the last reply. A rejected answer
	// removes its user bubble, so that reply stays the last reply and its questions stay open.
	// A plan card is no question, so it never opens the tray.
	const lastReply = messages.findLast(
		(message) => message.role === "assistant",
	);
	const openQuestions: TrayQuestion[] =
		lastReply?.parts.flatMap((part) =>
			part.type === "data-question" && part.data.isOpen ? [part.data] : [],
		) ?? [];
	const tray = useRequestTray({
		questions: openQuestions,
		draft,
		onSubmit: onAnswerQuestions,
	});
	const openSecretRequest =
		lastReply?.parts.find(
			(
				part,
			): part is Extract<
				BuilderMessage["parts"][number],
				{ type: "data-secret-request" }
			> => part.type === "data-secret-request" && part.data.isOpen,
		)?.data ?? null;
	const showSecretTray =
		openSecretRequest !== null &&
		projectId !== undefined &&
		onAnswerSecretRequest !== undefined;
	const hasOpenPlan =
		lastReply?.parts.some(
			(part) => part.type === "data-plan" && part.data.isOpen,
		) ?? false;
	// With an open plan, a Plan Mode message asks for changes to that plan.
	// While the tray shows, the text answers a question, so no plan hint.
	const placeholder = t(
		isPlanMode && tray.state === null
			? hasOpenPlan
				? "appBuilder.chat.plan.placeholderChanges"
				: "appBuilder.chat.plan.placeholder"
			: "appBuilder.chat.placeholder",
	);

	const keepPositionForOlder = useAutoScroll(
		listRef,
		contentRef,
		isSending,
		isLoadingOlderMessages,
	);

	return (
		<div
			className={cn(
				"@container/chat flex min-h-0 flex-col overflow-hidden",
				className,
			)}
		>
			<div className="ms-4 me-2 flex h-12 shrink-0 items-center gap-1.5 border-b">
				{/* Truncate long titles so the Stop button stays visible while a turn runs. */}
				<h2 className="flex min-w-0">
					<ChatSwitcher
						chats={chats}
						openChatId={openChatId}
						busyChatId={busyChatId}
						onOpenChat={onOpenChat}
						onCreateChat={onCreateChat}
					/>
				</h2>
				{isSending ? (
					// No role="status" here: the status line in the list already announces the turn.
					<span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium text-ember-text text-xs">
						<span
							aria-hidden
							className="size-1.5 animate-pulse-soft rounded-full bg-ember motion-reduce:animate-none dark:bg-spark"
						/>
						<span className="@max-[380px]/chat:sr-only">
							{t(
								isPlanMode
									? "appBuilder.chat.planning"
									: "appBuilder.chat.building",
							)}
						</span>
					</span>
				) : null}
				<span className="ms-auto flex shrink-0 items-center gap-0.5">
					{onChangeDeveloperView !== null ? (
						<SegmentedControl
							className="me-1"
							ariaLabel={t("appBuilder.chat.devView.label")}
							options={[
								{
									value: "production",
									label: t("appBuilder.chat.devView.production"),
									icon: ChatCircleIcon,
									iconOnly: true,
								},
								{
									value: "developer",
									label: t("appBuilder.chat.devView.developer"),
									icon: CodeIcon,
									iconOnly: true,
								},
							]}
							value={isDeveloperView ? "developer" : "production"}
							onChange={(next) => onChangeDeveloperView(next === "developer")}
						/>
					) : null}
					{/* A cancel needs the editor role, like a send. */}
					{isSending && !isReadOnly ? (
						<Button
							variant="outline"
							size="sm"
							onClick={onCancel}
							className="h-8 gap-1.5 bg-card text-[13px] shadow-raised dark:bg-card"
						>
							<StopIcon
								weight="fill"
								className="size-3 text-destructive"
								aria-hidden
							/>
							{t("appBuilder.chat.stop")}
						</Button>
					) : null}
					{/* Only editors get a create action. Stop takes its place during a turn. */}
					{onCreateChat && !isSending ? (
						<IconAction label={t("appBuilder.chat.conversations.new")}>
							<Button
								variant="ghost"
								size="icon-sm"
								onClick={onCreateChat}
								className={TOOLBAR_ICON_BUTTON_CLASS}
							>
								<NotePencilIcon aria-hidden />
							</Button>
						</IconAction>
					) : null}
					<IconAction label={t("appBuilder.topBar.collapseChat")}>
						<Button
							variant="ghost"
							size="icon-sm"
							onClick={onCollapse}
							className={cn(TOOLBAR_ICON_BUTTON_CLASS, "max-md:hidden")}
						>
							{/* In RTL the chat sits on the right, so the icon mirrors. */}
							<SidebarSimpleIcon className="rtl:-scale-x-100" aria-hidden />
						</Button>
					</IconAction>
				</span>
			</div>
			{/* The bottom fade separates the last message from the composer. */}
			<div
				ref={listRef}
				// The browser scroll anchor is off. It moves the list a second time
				// after the manual position fix of an older page.
				// On desktop no ancestor of the list has a position. "relative" makes the
				// list the containing block of an absolute child, like the sr-only text of
				// an answered question. Without it, the list does not clip that child. The
				// child then makes the document taller than the screen, and the document scrolls.
				// overscroll-y-contain: a wheel at the end of the list does not scroll the document.
				className="scroll-warm relative min-h-0 flex-1 overflow-y-auto overscroll-y-contain py-5 ps-5 pe-4 [mask-image:linear-gradient(to_bottom,black_calc(100%_-_12px),transparent)] [overflow-anchor:none]"
			>
				<div ref={contentRef} className="flex min-h-full flex-col gap-6">
					{messages.length === 0 &&
					!isReady &&
					!isSending &&
					!isStarterTemplateApplying &&
					errorText === null ? (
						<div
							aria-hidden
							className="flex flex-col gap-3 motion-reduce:[&>*]:animate-none"
						>
							<Skeleton className="mb-3 h-14 w-3/4 self-end rounded-[14px]" />
							<Skeleton className="h-5 w-24" />
							<Skeleton className="h-3 w-full" />
							<Skeleton className="h-3 w-2/3" />
						</div>
					) : null}
					{/* Show the keyboard hint only when the user can type. */}
					{messages.length === 0 && canSend && errorText === null ? (
						<div className="my-auto flex flex-col items-center gap-2 py-6 text-center">
							<span
								aria-hidden
								className="mb-2 grid size-11 place-items-center rounded-xl bg-night shadow-key dark:bg-muted dark:ring-1 dark:ring-white/10"
							>
								<Spark className="size-5 text-spark" />
							</span>
							<h3 className="font-bold text-xl tracking-tight rtl:tracking-normal">
								{t("workspace.chat.emptyTitle")}
							</h3>
							<p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
								<kbd className="rounded-md border bg-card px-1.5 font-mono text-xs shadow-raised">
									@
								</kbd>
								{t("appBuilder.chat.addContext")}
							</p>
						</div>
					) : null}
					{hasOlderMessages ? (
						<Button
							variant="ghost"
							size="sm"
							className="self-center text-[13px] text-muted-foreground"
							disabled={isLoadingOlderMessages}
							aria-busy={isLoadingOlderMessages}
							onClick={() => {
								keepPositionForOlder();
								onLoadOlderMessages();
							}}
						>
							{t(
								isLoadingOlderMessages
									? "appBuilder.chat.loadingEarlier"
									: "appBuilder.chat.loadEarlier",
							)}
						</Button>
					) : null}
					{shownMessages.map((message) => (
						<ChatMessageView
							key={message.id}
							message={message}
							isDeveloperView={isDeveloperView}
							onOpenActivity={onOpenActivity}
							onOpenSecrets={onOpenSecrets}
							onOpenSecurityReport={onOpenSecurityReport}
							onRetry={
								message.id === lastMessageId && retryAction !== null
									? () => onSend(retryAction.input)
									: undefined
							}
							isContinueRetry={
								message.id === lastMessageId && retryAction?.isContinue === true
							}
							// One active turn per project. The card stays clickable while a
							// turn runs, so the pane drops a second send. A viewer cannot send.
							onDecideApproval={(approvalId, approved) => {
								if (!isSending && !isReadOnly) {
									onDecideApproval(approvalId, approved);
								}
							}}
							// The approved plan builds now. The user bubble shows the sentence.
							onBuildPlan={
								canSend
									? () =>
											onSend({
												text: t("appBuilder.chat.plan.buildMessage"),
												files: [],
												mode: "build",
											})
									: null
							}
							trayQuestionKey={tray.questionKey}
							// Product rule: the ideas show only under the last reply, once it ended
							// and waits for nothing, while the user can send. Like the composer: no mode.
							onSendFollowUp={
								message.id === lastMessageId &&
								canSend &&
								isSettledReply(message)
									? (text) => void onSend({ text, files: [] })
									: undefined
							}
							onReportProblem={
								message.role === "assistant" && message.id !== liveMessageId
									? (target) =>
											setReportTarget({
												...target,
												...(openChatId !== undefined
													? { chatId: openChatId }
													: {}),
											})
									: undefined
							}
						/>
					))}
					{isSending ? (
						<WorkingRow
							status={liveStatusOf(liveMessage, { phase, isFirstTurn })}
							// The developer view shows the live reply with its own byline.
							showsByline={!isDeveloperView || liveMessage === null}
							showsElapsed={isDeveloperView}
							// The details panel needs at least one thought, step, or note to show.
							onOpen={
								!isDeveloperView &&
								liveMessage !== null &&
								liveMessage.parts.some(isActivityPart)
									? () => onOpenActivity(liveMessage.id)
									: null
							}
						/>
					) : null}
				</div>
			</div>
			{errorText !== null ? (
				<div
					role="alert"
					dir="auto"
					className="scroll-warm mx-3 mb-1 flex max-h-1/3 shrink-0 items-start gap-2 overflow-y-auto rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-[13px] text-destructive leading-snug [overflow-wrap:anywhere]"
				>
					<WarningCircleIcon
						weight="fill"
						className="mt-px size-4 shrink-0"
						aria-hidden
					/>
					<div className="min-w-0">
						<p>{errorText}</p>
						{onReconnect !== null ? (
							<Button
								variant="outline"
								size="sm"
								onClick={() => void onReconnect()}
								className={cn("mt-2", CARD_SECONDARY_BUTTON_CLASS)}
							>
								<ArrowsClockwiseIcon weight="bold" aria-hidden />
								{t("appBuilder.chat.reconnect")}
							</Button>
						) : null}
					</div>
				</div>
			) : null}
			<div className="scroll-warm max-h-[85%] min-h-0 overflow-y-auto overscroll-contain ps-3.5 pe-2 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] max-md:pe-3.5">
				{/* Product rule: a pull needs the editor role (workspaces-sharing.md 2.2). */}
				{githubUpdate && !isReadOnly ? (
					<GithubUpdateBanner
						// Update locks while a turn sends, while the chat loads, and while the pull runs.
						// A pull costs no credits, so no credit lock. A waiting turn keeps Update on,
						// and the API answers 409 BUILDER_TURN_WAITING.
						isDisabled={isSending || !isReady || githubUpdate.isUpdating}
						onUpdate={githubUpdate.onUpdate}
						className="mb-2"
					/>
				) : null}
				{/* The strip sits above the composer and does not wrap it. The banner
				changes its root element when `active` flips, so a wrapped composer
				remounts and loses its draft and files. */}
				{/* A viewer cannot send, so a viewer sees no lock strip. */}
				{/* The busy strip wins over the credit strip: credits do not unlock this send. */}
				{!isReadOnly && otherBusyChatId !== null ? (
					<div
						role="status"
						className="mb-2 flex min-h-9 items-center gap-2 rounded-xl bg-primary/10 py-1 ps-4 pe-1.5"
					>
						<p className="min-w-0 flex-1 font-medium text-xs">
							{t("appBuilder.chat.conversations.busy")}
						</p>
						<Button
							type="button"
							size="sm"
							className="h-7 shrink-0 rounded-full px-3 text-xs"
							onClick={() => onOpenChat(otherBusyChatId)}
						>
							{t("appBuilder.chat.conversations.open")}
						</Button>
					</div>
				) : !isReadOnly && outOfCredits ? (
					isPayerActiveWorkspace ? (
						<OutOfCreditsBanner
							active
							starterPassRequired={starterPassRequired}
							className="mb-2"
						>
							{null}
						</OutOfCreditsBanner>
					) : (
						// Credits bought here go to the active workspace, which does not pay for this project.
						<p
							role="status"
							className="mb-2 rounded-xl bg-primary/10 px-4 py-2 text-xs"
						>
							{t(
								starterPassRequired
									? "appBuilder.chat.payerStarterPassRequired"
									: "sharing.credits.payerEmpty",
							)}
						</p>
					)
				) : isStarterTemplateApplying ? (
					// The preview says what happens. This line says why the composer does not send.
					<p
						role="status"
						className="mb-2 rounded-xl bg-spark/[0.14] px-4 py-2 text-night text-xs dark:bg-spark/[0.12] dark:text-foreground"
					>
						{t("templates.composerHint")}
					</p>
				) : null}
				{isReadOnly ? (
					<p className="rounded-xl border border-night/[0.1] px-4 py-3 font-sans text-[13px] text-night/60 dark:border-white/[0.1] dark:text-foreground/60">
						{t("sharing.readOnly.composer")}
					</p>
				) : (
					<Composer
						pendingDraft={pendingDraft}
						onConsumePendingDraft={onConsumePendingDraft}
						targets={targets}
						onRemoveTarget={onRemoveTarget}
						// The composer also locks while the conversation and its history
						// load, while the payer has no credits, and while another
						// conversation holds the project. A send without the id drops the
						// turn; a send before the history puts the reply above it.
						isSending={!canSend}
						onSend={(input) => {
							// A plain message after the skip X also answers the skipped
							// round, so the paused agent hears it.
							const answers = tray.dismissedAnswersFor(input.text);
							return answers === null
								? onSend(input)
								: onAnswerQuestions({
										message: input.text,
										answers,
										files: input.files,
										action: input.action,
									});
						}}
						onDraftChange={setDraft}
						placeholder={placeholder}
						isPlanMode={isPlanMode}
						onPlanModeChange={onPlanModeChange}
						modelPick={modelPick}
						modelLock={modelLock}
						canCloneSite={canCloneSite}
						contextUsage={contextUsage}
						onCreateChat={onCreateChat}
						submitOverride={tray.submit}
						topSlot={
							<MotionConfig reducedMotion="user">
								<AnimatePresence initial={false}>
									{showSecretTray ? (
										<TrayReveal key={`secret-${openSecretRequest.toolCallId}`}>
											<SecretRequestTray
												projectId={projectId}
												request={openSecretRequest}
												isDisabled={!canSend}
												onOpenSecrets={onOpenSecrets}
												onAnswer={onAnswerSecretRequest}
											/>
										</TrayReveal>
									) : tray.state !== null ? (
										<TrayReveal key={tray.roundKey}>
											<RequestTray
												state={tray.state}
												onDelegate={tray.delegate}
												onDismiss={tray.dismiss}
												bodyCallbacks={tray.bodyCallbacks}
											/>
										</TrayReveal>
									) : null}
								</AnimatePresence>
							</MotionConfig>
						}
					/>
				)}
				{/* Product rule: chat cost telemetry is staging/dev only; production builds strip ChatCostLine. */}
				{!__IS_PRODUCTION_BUILD__ &&
				chatCost !== undefined &&
				chatCost.turnCount > 0 ? (
					<div className="mt-2 flex justify-center px-1">
						<ChatCostLine cost={chatCost} />
					</div>
				) : null}
			</div>
			<ReplyReportDialog
				open={reportTarget !== null}
				onOpenChange={(next) => {
					if (!next) {
						setReportTarget(null);
					}
				}}
				target={reportTarget}
			/>
		</div>
	);
}

/**
 * True for a reply that ended and waits for nothing: no error, no stop, and
 * no open question, approval, or plan card.
 */
function isSettledReply(message: BuilderMessage): boolean {
	return (
		message.role === "assistant" &&
		!message.parts.some(
			(part) =>
				part.type === "data-error" ||
				part.type === "data-stopped" ||
				((part.type === "data-question" ||
					part.type === "data-approval" ||
					part.type === "data-plan" ||
					part.type === "data-secret-request") &&
					part.data.isOpen),
		)
	);
}

/**
 * The action that the Retry or Continue button of the last reply sends, or null.
 * When the interrupted turn already saved progress or ran tool steps, returns
 * `isContinue: true` so the next turn resumes from where it stopped instead of
 * replaying the original prompt from scratch. When no progress was made, replays
 * the preceding user message as a classic Retry.
 * The daily AI limit and monthly member limit get no button. A stop on no
 * credits gets Continue after a top-up (`canSend` hides it until then).
 */
function retryActionOf(
	messages: readonly BuilderMessage[],
	continueText: string,
): { input: SendBuilderMessageInput; isContinue: boolean } | null {
	const reply = messages.at(-1);
	if (reply?.role !== "assistant") return null;
	// Every other failure can resume or retry, including a stop after a top-up
	// or cap increase: the agent then continues from the committed wip files.
	const error = reply.parts.find((part) => part.type === "data-error");
	if (
		error === undefined ||
		error.data.code === DAILY_CAP_TURN_ERROR_CODE ||
		error.data.code === MEMBER_LIMIT_TURN_ERROR_CODE
	) {
		return null;
	}
	const isContinue =
		error.data.canContinue === true ||
		error.data.code === "turn_timeout" ||
		error.data.code === TURN_LIMIT_ERROR_CODE ||
		reply.parts.some(isActivityPart);
	if (isContinue) {
		return {
			isContinue: true,
			input: {
				text: continueText,
				files: [],
				// Preserve build or scan mode so Continue does not fall into Plan mode.
				...(error.data.mode === "security_scan" || error.data.mode === "build"
					? { mode: error.data.mode }
					: {}),
			},
		};
	}
	const userMessage = messages.at(-2);
	if (userMessage?.role !== "user") return null;
	return {
		isContinue: false,
		input: {
			text: userMessage.parts
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n\n"),
			files: userMessage.parts.filter(
				(part): part is FileUIPart => part.type === "file",
			),
			// The @-tag goes again too, so a failed clone retries as a clone.
			action: userMessage.parts.find((part) => part.type === "data-action")
				?.data,
			// A failed scan retries as a scan. With no mode, the toggle makes it a
			// build turn with write tools. Other modes keep the toggle: a build approves an open plan.
			...(error.data.mode === "security_scan"
				? { mode: "security_scan" as const }
				: {}),
		},
	};
}
