/**
 * One message of the builder thread. A user message is a soft ink bubble at
 * the end side; a long one folds, with a Show more button. Its @-tag starts
 * the bubble. Its files sit above it, and the chips of its preview picks sit
 * above the files. An assistant message starts with the Wandit byline.
 * In the production view, one summary line opens the details panel. A strip
 * of thumbnails follows it: the image files the agent read, for example its
 * screenshots, and the images it made. A click on a thumbnail also opens the
 * details panel. Then only the parts the user reads or acts on follow: the final answer, a
 * missing secret, the question lines, the approval card, the plan card,
 * the security report card, the compaction line, the starter template note,
 * the error with Retry, the stopped line, and the receipt. The receipt shows
 * the cache counts only outside production. The developer view (local dev
 * only) renders every part in stream order, with the thinking text. A footer
 * ends a reply: the Copy action when it has a final answer, the web sources
 * button, the receipt, and the trailing Report a problem button. In the answer, a link to a source site shows as
 * a chip (message-sources.tsx). The last finished reply can end with its
 * follow-up ideas (follow-up-list.tsx). An applied starter template note
 * gets fixed ideas from the templates dictionary. Rendered by
 * chat-pane.tsx; working-row.tsx reuses the byline.
 */

import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/ArrowCounterClockwise";
import { CaretRightIcon } from "@phosphor-icons/react/CaretRight";
import { CheckCircleIcon } from "@phosphor-icons/react/CheckCircle";
import { KeyIcon } from "@phosphor-icons/react/Key";
import { LightningIcon } from "@phosphor-icons/react/Lightning";
import { PaperclipIcon } from "@phosphor-icons/react/Paperclip";
import { TimerIcon } from "@phosphor-icons/react/Timer";
import { WarningCircleIcon } from "@phosphor-icons/react/WarningCircle";
import {
	type BuilderTurnAction,
	builderTurnStatusSchema,
	DAILY_CAP_TURN_ERROR_CODE,
	MEMBER_LIMIT_TURN_ERROR_CODE,
	TURN_LIMIT_ERROR_CODE,
	type TurnErrorData,
} from "@wandit/contracts";
import { findStarterTemplate } from "@wandit/contracts/v2/starter-template-catalog";
import { env } from "@wandit/env/web";
import { Button } from "@wandit/ui/components/button";
import { cn } from "@wandit/ui/lib/utils";
import type { FileUIPart } from "ai";
import { useState } from "react";
import { Streamdown } from "streamdown";

import { Spark } from "@/components/logo";
import { formatNumber, useTranslation } from "@/lib/i18n";
import type {
	BuilderDataParts,
	BuilderMessage,
	BuilderMessagePart,
	BuilderSource,
} from "../../api/dto";
import { isActivityPart } from "../../lib/turn-parts";
import { ChangedFiles, summaryOf, WorkSummaryLabel } from "./activity-panel";
import { ApprovalCard } from "./approval-card";
import { FollowUpList } from "./follow-up-list";
import { MessageActions, ReportProblemAction } from "./message-actions";
import { CARD_SECONDARY_BUTTON_CLASS } from "./message-card";
import {
	MessageSourcesContext,
	SOURCE_LINK_COMPONENTS,
	SourcesButton,
} from "./message-sources";
import { PlanCard } from "./plan-card";
import { ActionTag } from "./prompt-sources-menu";
import { QuestionReceipt } from "./question-receipt";
import { TrayPointerChip } from "./request-tray/tray-signals";
import { SecurityReportCard } from "./security-report-card";
import { StepRow } from "./step-row";
import { TargetChip } from "./target-chip";
import { ThoughtRow } from "./thought-row";

// The cache counts are for the team, so production users never see them.
// Production builds strip this branch at compile time.
const showsCacheTokens =
	!__IS_PRODUCTION_BUILD__ &&
	(env.VITE_SENTRY_ENVIRONMENT === "preview" ||
		env.VITE_SENTRY_ENVIRONMENT === "development" ||
		(env.VITE_SENTRY_ENVIRONMENT === undefined && import.meta.env.DEV));

// About 24 lines in the bubble. A shorter message shows in full, as before.
const USER_TEXT_FOLD_MIN_LENGTH = 1_200;

// The small corner points to the sender side in either reading direction.
const USER_BUBBLE_CLASS =
	"max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-ee-[5px] bg-bubble px-3.5 py-2.5 text-sm text-foreground leading-[1.55] [overflow-wrap:anywhere]";

/** The text bubble of a user message. A text over `USER_TEXT_FOLD_MIN_LENGTH` chars folds to 12 lines. */
function UserTextBubble({
	text,
	action,
}: {
	text: string;
	/** The @-tag of the message, from its `data-action` part. It starts the first line. */
	action: BuilderTurnAction | null;
}) {
	const { t } = useTranslation();
	const [isExpanded, setIsExpanded] = useState(false);
	// The space keeps the tag apart from the first word, like the gap in the composer.
	const tag = action ? (
		<>
			<ActionTag action={action} />{" "}
		</>
	) : null;
	if (text.length <= USER_TEXT_FOLD_MIN_LENGTH) {
		return (
			<div dir="auto" className={USER_BUBBLE_CLASS}>
				{tag}
				{text}
			</div>
		);
	}
	return (
		<div dir="auto" className={USER_BUBBLE_CLASS}>
			<div className={cn(!isExpanded && "line-clamp-12")}>
				{tag}
				{text}
			</div>
			<button
				type="button"
				aria-expanded={isExpanded}
				onClick={() => setIsExpanded((current) => !current)}
				className="mt-1 rounded-sm font-grotesk font-medium text-[13px] text-night/60 underline-offset-2 outline-none transition-colors hover:text-night hover:underline focus-visible:ring-2 focus-visible:ring-ember/40 dark:text-foreground/60 dark:hover:text-foreground"
			>
				{t(
					isExpanded ? "appBuilder.chat.showLess" : "appBuilder.chat.showMore",
				)}
			</button>
		</div>
	);
}

/** Props of one message, as chat-pane.tsx passes them. */
export type ChatMessageViewProps = {
	message: BuilderMessage;
	/** True renders every part inline, with the thinking text. Only the local dev switch sets it. */
	isDeveloperView: boolean;
	/** Opens the details panel of this message. The production summary line and the image strip call it with `message.id`. */
	onOpenActivity: (messageId: string) => void;
	/** Sends an approval card decision as the next turn's approval answer. */
	onDecideApproval: (approvalId: string, approved: boolean) => void;
	/** Sends the build turn of an open plan card. Null while a send is in flight: the button is disabled. */
	onBuildPlan: (() => void) | null;
	/** Opens the Security panel from the card of a `security_scan` turn. */
	onOpenSecurityReport: () => void;
	/** Id of the `data-question` part the tray shows now, or null while the tray hides. */
	trayQuestionKey: string | null;
	/** Sends the user message of this failed reply again, or continues saved work. Set only on the last reply when it holds an error. */
	onRetry?: () => void;
	/** True when `onRetry` resumes saved progress instead of replaying the original prompt. */
	isContinueRetry?: boolean;
	/** Opens the Secrets panel from a step row. Absent while the Cloud panels are off. */
	onOpenSecrets?: () => void;
	/**
	 * Sends one follow-up idea as the next user message. Set only on the last
	 * reply when it ended and the user can send; absent hides the ideas.
	 */
	onSendFollowUp?: (text: string) => void;
	/**
	 * Opens the per-reply "Report a problem" modal for this assistant reply.
	 * Absent on user messages and on a live streaming reply.
	 */
	onReportProblem?: (target: {
		messageId: string;
		turnId?: string;
		createdAt?: string;
	}) => void;
};

/** One thread message: the user bubble, or the byline and the parts of a reply, in the production or the developer view. */
export function ChatMessageView({
	message,
	isDeveloperView,
	onOpenActivity,
	onDecideApproval,
	onBuildPlan,
	onOpenSecurityReport,
	trayQuestionKey,
	onRetry,
	isContinueRetry,
	onOpenSecrets,
	onSendFollowUp,
	onReportProblem,
}: ChatMessageViewProps) {
	const { t } = useTranslation();
	if (message.role === "user") {
		const text = textOf(message.parts);
		const files = message.parts.filter(
			(part): part is FileUIPart => part.type === "file",
		);
		const targets = message.parts.flatMap((part) =>
			part.type === "data-targets" ? part.data.targets : [],
		);
		const action =
			message.parts.find((part) => part.type === "data-action")?.data ?? null;
		return (
			<div className="flex flex-col items-end gap-1.5">
				{targets.length > 0 ? (
					<div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
						{targets.map((target) => (
							<TargetChip
								key={`${target.src}|${target.label}`}
								target={target}
							/>
						))}
					</div>
				) : null}
				{files.length > 0 ? (
					<div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
						{files.map((file) => (
							<SentFile key={file.url} file={file} />
						))}
					</div>
				) : null}
				{/* A message with files only has no text bubble. A clone tag alone has one. */}
				{text !== "" || action !== null ? (
					<UserTextBubble text={text} action={action} />
				) : null}
			</div>
		);
	}

	const finalText = textOf(message.parts);
	// The receipt leaves the stream order: it closes the reply in the footer, next to Copy.
	const receipt = message.parts.find((part) => part.type === "data-receipt");
	const sources =
		message.parts.find((part) => part.type === "data-sources")?.data.sources ??
		[];
	const followUps =
		message.parts.find((part) => part.type === "data-follow-ups")?.data
			.followUps ?? starterTemplateFollowUpsOf(message.parts, t);
	const partView = (part: BuilderMessagePart, key: string) => (
		<MessagePartView
			key={key}
			part={part}
			onDecideApproval={onDecideApproval}
			onBuildPlan={onBuildPlan}
			onOpenSecrets={onOpenSecrets}
			onOpenSecurityReport={onOpenSecurityReport}
			trayQuestionKey={trayQuestionKey}
			onRetry={onRetry}
			isContinueRetry={isContinueRetry}
			sources={sources}
		/>
	);

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<AssistantByline />
				{isDeveloperView ? null : (
					<SummaryLine message={message} onOpenActivity={onOpenActivity} />
				)}
			</div>
			{isDeveloperView ? (
				blocksOf(message.parts).map((block) => {
					// Parts carry no stable id. The index is stable inside one message.
					const key = `${message.id}-${block.index}`;
					if (block.kind === "part") return partView(block.part, key);
					return (
						// Each feed row is at least 28 px high with its own padding. The
						// negative margin keeps the gap to the prose near the message gap.
						<div key={key} className="-my-1 flex flex-col">
							{block.rows.map(({ part: row, index }) =>
								row.type === "data-thought" ? (
									<ThoughtRow
										key={`${message.id}-${index}`}
										text={row.data.text}
										seconds={row.data.seconds}
										isStreaming={row.data.isStreaming}
									/>
								) : (
									<StepRow
										key={`${message.id}-${index}`}
										{...row.data}
										onOpenSecrets={onOpenSecrets}
									/>
								),
							)}
						</div>
					);
				})
			) : (
				<>
					<ImageStrip message={message} onOpenActivity={onOpenActivity} />
					{/* The steps, the notes, and the summary show in the details panel only. */}
					{message.parts.map((part, index) => {
						const key = `${message.id}-${index}`;
						// The user must add a missing secret, so that one step row stays in the chat.
						if (
							part.type === "data-step" &&
							part.data.isSecretMissing === true &&
							onOpenSecrets !== undefined
						) {
							return (
								<StepRow
									key={key}
									{...part.data}
									onOpenSecrets={onOpenSecrets}
								/>
							);
						}
						return isActivityPart(part) || part.type === "data-summary"
							? null
							: partView(part, key);
					})}
				</>
			)}
			{finalText.trim() !== "" ||
			sources.length > 0 ||
			receipt !== undefined ||
			onReportProblem !== undefined ? (
				// min-h-7 is the height of the Copy button, so a footer with only the receipt keeps the same line.
				<div className="-mt-1 flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
					{finalText.trim() !== "" ? <MessageActions text={finalText} /> : null}
					{sources.length > 0 ? <SourcesButton sources={sources} /> : null}
					{receipt !== undefined ? (
						<ReceiptLine receipt={receipt.data} />
					) : null}
					{onReportProblem !== undefined ? (
						<ReportProblemAction
							onReport={() =>
								onReportProblem({
									messageId: message.id,
									...(message.metadata?.turnId !== undefined
										? { turnId: message.metadata.turnId }
										: {}),
									...(message.metadata?.createdAt !== undefined
										? { createdAt: message.metadata.createdAt }
										: {}),
								})
							}
						/>
					) : null}
				</div>
			) : null}
			{followUps !== undefined && onSendFollowUp !== undefined ? (
				<FollowUpList followUps={followUps} onSend={onSendFollowUp} />
			) : null}
		</div>
	);
}

/** The byline links to the activity panel only if the reply has details to show. */
function SummaryLine({
	message,
	onOpenActivity,
}: Pick<ChatMessageViewProps, "message" | "onOpenActivity">) {
	const summary = summaryOf(message);
	if (summary === null && !message.parts.some(isActivityPart)) return null;
	return (
		<button
			type="button"
			onClick={() => onOpenActivity(message.id)}
			className="group flex min-h-7 min-w-0 max-w-full items-center gap-1.5 rounded-xl px-1.5 text-start text-muted-foreground text-xs tabular-nums outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
		>
			<TimerIcon aria-hidden className="size-3.5 shrink-0" />
			<span className="min-w-0 truncate">
				<WorkSummaryLabel summary={summary} />
			</span>
			<CaretRightIcon
				weight="bold"
				className="size-3 shrink-0 transition-transform motion-safe:group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:motion-safe:group-hover:-translate-x-0.5"
				aria-hidden
			/>
		</button>
	);
}

/**
 * The production thumbnails of the step images, in stream order. turn-parts.ts
 * lets only https: and raster data: URLs into `imageUrl`. A click opens the
 * details panel, which shows the full image. Null when no step has an image.
 */
function ImageStrip({
	message,
	onOpenActivity,
}: Pick<ChatMessageViewProps, "message" | "onOpenActivity">) {
	const { t } = useTranslation();
	const images = message.parts.flatMap((part, index) =>
		part.type === "data-step" && part.data.imageUrl !== null
			? [{ url: part.data.imageUrl, index }]
			: [],
	);
	if (images.length === 0) return null;
	return (
		<div className="flex flex-wrap gap-2">
			{images.map(({ url, index }, position) => (
				<button
					key={`${message.id}-${index}`}
					type="button"
					aria-label={t("appBuilder.chat.showImage", { number: position + 1 })}
					onClick={() => onOpenActivity(message.id)}
					// 128 x 80 px (width x height): a 16:10 box, the ratio of a 1280 x 800 desktop screenshot. Other ratios crop.
					className="h-20 w-32 shrink-0 overflow-hidden rounded-[12px] border border-night/[0.08] bg-night/[0.03] outline-none transition-colors duration-150 hover:border-night/25 focus-visible:ring-2 focus-visible:ring-ember/30 dark:border-white/[0.08] dark:bg-white/[0.04] dark:hover:border-white/25"
				>
					{/* The button label names the image, so the image itself is decorative. */}
					<img
						src={url}
						alt=""
						loading="lazy"
						decoding="async"
						className="size-full object-cover object-top"
					/>
				</button>
			))}
		</div>
	);
}

/**
 * One part of an assistant message outside the feed rows. Both views use
 * it; the production view never passes a note or a summary. The receipt
 * and the sources show in the reply footer, and the follow-ups under it, so
 * they render nothing here. A part type this switch does not know also
 * renders nothing. A link to a source site in a text renders as a chip.
 */
function MessagePartView({
	part,
	onDecideApproval,
	onBuildPlan,
	onOpenSecrets,
	onOpenSecurityReport,
	trayQuestionKey,
	onRetry,
	isContinueRetry,
	sources,
}: Pick<
	ChatMessageViewProps,
	| "onDecideApproval"
	| "onBuildPlan"
	| "onOpenSecrets"
	| "onOpenSecurityReport"
	| "trayQuestionKey"
	| "onRetry"
	| "isContinueRetry"
> & {
	part: BuilderMessagePart;
	/** The `data-sources` pages of the reply; empty when it made no web search. */
	sources: BuilderSource[];
}) {
	const { t, locale } = useTranslation();
	switch (part.type) {
		case "text":
		case "data-note":
			return (
				<MessageSourcesContext.Provider value={sources}>
					<Streamdown
						dir="auto"
						className={PROSE_CLASS}
						// Without sources, Streamdown keeps its own link. With sources, the override
						// adds the chips and keeps the open-link confirm on every link.
						components={sources.length > 0 ? SOURCE_LINK_COMPONENTS : undefined}
					>
						{part.type === "text" ? part.text : part.data.text}
					</Streamdown>
				</MessageSourcesContext.Provider>
			);
		case "data-summary":
			return (
				<div className="flex flex-col gap-1">
					<p className="font-grotesk text-[13px] text-night/70 dark:text-foreground/70">
						<WorkSummaryLabel summary={part.data} />
					</p>
					{part.data.files.length > 0 ? (
						<ChangedFiles files={part.data.files} />
					) : null}
				</div>
			);
		case "data-question":
			return (
				<QuestionReceipt
					question={part.data.question}
					isAnswered={part.data.isAnswered}
					isInTray={part.id === trayQuestionKey}
				/>
			);
		case "data-approval":
			return (
				<ApprovalCard
					toolName={part.data.toolName}
					input={part.data.input}
					decision={part.data.decision}
					isOpen={part.data.isOpen}
					onDecide={(approved) =>
						onDecideApproval(part.data.approvalId, approved)
					}
				/>
			);
		case "data-plan":
			return (
				<PlanCard
					plan={part.data}
					isOpen={part.data.isOpen}
					onBuild={onBuildPlan}
				/>
			);
		case "data-secret-request":
			return (
				<div className="flex flex-wrap items-center gap-2 font-grotesk text-[13px] text-night/70 dark:text-foreground/70">
					{part.data.isAnswered ? (
						<CheckCircleIcon
							weight="fill"
							className="size-4 shrink-0 text-success"
							aria-hidden
						/>
					) : (
						<KeyIcon
							weight="duotone"
							className="size-4 shrink-0 text-ember-text"
							aria-hidden
						/>
					)}
					<span>
						{t(
							part.data.secrets.length > 1
								? "appBuilder.chat.secretTray.receiptPlural"
								: "appBuilder.chat.secretTray.receipt",
						)}
					</span>
					{part.data.secrets.map((secret) => (
						<span
							key={secret.name}
							dir="ltr"
							className="rounded-md bg-night/[0.06] px-1.5 py-0.5 font-mono text-[12px] text-night dark:bg-white/[0.08] dark:text-foreground"
						>
							{secret.name}
						</span>
					))}
					{part.data.isOpen ? (
						<TrayPointerChip
							label={t("appBuilder.chat.secretTray.enterBelow")}
						/>
					) : onOpenSecrets ? (
						<button
							type="button"
							onClick={onOpenSecrets}
							className="rounded-md font-grotesk font-medium text-[12px] text-ember-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ember/30"
						>
							{t("appBuilder.chat.secretTray.viewSecrets")}
						</button>
					) : null}
				</div>
			);
		case "data-security-report":
			return (
				<SecurityReportCard
					report={part.data}
					onOpenReport={onOpenSecurityReport}
				/>
			);
		case "data-error":
			return (
				<div
					role="alert"
					dir="auto"
					className="flex items-start gap-2.5 rounded-[14px] bg-destructive/[0.07] px-3 py-2.5 font-sans text-[13.5px] text-destructive leading-snug dark:bg-destructive/[0.12]"
				>
					<WarningCircleIcon
						weight="fill"
						className="mt-px size-4 shrink-0"
						aria-hidden
					/>
					<div className="min-w-0">
						<p>{turnErrorText(part.data, t)}</p>
						{onRetry ? (
							<Button
								variant="outline"
								size="sm"
								onClick={onRetry}
								className={cn("mt-2", CARD_SECONDARY_BUTTON_CLASS)}
							>
								{isContinueRetry ? (
									<CaretRightIcon
										weight="bold"
										className="rtl:-scale-x-100"
										aria-hidden
									/>
								) : (
									/* The arrow turns back against the reading direction, so it mirrors in RTL. */
									<ArrowCounterClockwiseIcon
										weight="bold"
										className="rtl:-scale-x-100"
										aria-hidden
									/>
								)}
								{t(
									isContinueRetry
										? "appBuilder.chat.continue"
										: "appBuilder.chat.retry",
								)}
							</Button>
						) : null}
					</div>
				</div>
			);
		case "data-starter-template": {
			if (part.data.status === "failed") {
				// The project is empty then, so the line asks for a prompt. No Retry: a new project starts the template again.
				return (
					<div
						role="alert"
						className="flex items-start gap-2.5 rounded-[14px] bg-destructive/[0.07] px-3 py-2.5 font-sans text-[13.5px] text-destructive leading-snug dark:bg-destructive/[0.12]"
					>
						<WarningCircleIcon
							weight="fill"
							className="mt-px size-4 shrink-0"
							aria-hidden
						/>
						<p>{t("templates.note.failed")}</p>
					</div>
				);
			}
			// An id that left the catalog gives undefined. The note then shows without the name and the app line.
			const starterTemplate = findStarterTemplate(part.data.starterTemplateId);
			return (
				<div className="flex flex-col gap-1 font-sans text-[15px] text-night/85 leading-[1.65] dark:text-foreground/85">
					{starterTemplate ? (
						<p className="font-grotesk font-semibold text-night dark:text-foreground">
							{starterTemplate.name}
						</p>
					) : null}
					<p>{t("templates.note.applied")}</p>
					{/* Product rule: the pages of an app are behind sign-in, so the user needs an account in the preview. */}
					{starterTemplate?.kind === "app" ? (
						<p>{t("templates.note.appSignUp")}</p>
					) : null}
				</div>
			);
		}
		case "data-stopped":
			return (
				<p className="font-grotesk text-[13px] text-night/50 dark:text-foreground/50">
					{t("appBuilder.chat.stopped")}
				</p>
			);
		case "data-compaction": {
			const { tokensBefore, tokensAfter } = part.data;
			return (
				<div className="flex items-center gap-3 font-grotesk text-[12px] text-night/50 dark:text-foreground/50">
					<span
						aria-hidden
						className="h-px flex-1 bg-night/[0.08] dark:bg-white/[0.08]"
					/>
					<p className="flex flex-col items-center text-center tabular-nums">
						<span className="font-medium text-night/65 dark:text-foreground/65">
							{t("appBuilder.chat.compaction.title")}
						</span>
						<span>
							{t("appBuilder.chat.compaction.detail")}
							{/* Product rule: hide raw token counts in production builds. */}
							{!__IS_PRODUCTION_BUILD__ &&
							tokensBefore !== undefined &&
							tokensAfter !== undefined
								? ` · ${t("appBuilder.chat.compaction.tokens", {
										before: formatNumber(tokensBefore, locale),
										after: formatNumber(tokensAfter, locale),
									})}`
								: null}
						</span>
					</p>
					<span
						aria-hidden
						className="h-px flex-1 bg-night/[0.08] dark:bg-white/[0.08]"
					/>
				</div>
			);
		}
		default:
			return null;
	}
}

type Translate = ReturnType<typeof useTranslation>["t"];

/**
 * The sentence of a turn error card, in the user's language. The server text
 * is English, so the card shows it only when no local sentence fits.
 */
function turnErrorText(error: TurnErrorData, t: Translate): string {
	// A limit stop has its own sentence. The daily cap names its reset time.
	if (error.code === DAILY_CAP_TURN_ERROR_CODE) {
		return t("appBuilder.chat.errors.dailyCap");
	}
	// Only an admin can raise the monthly member limit, so the sentence names an admin.
	if (error.code === MEMBER_LIMIT_TURN_ERROR_CODE) {
		return t("appBuilder.chat.errors.memberLimit");
	}
	if (error.code === builderTurnStatusSchema.enum.stopped_no_credits) {
		return t("appBuilder.chat.errors.noCredits");
	}
	if (error.code === builderTurnStatusSchema.enum.stopped_project_cap) {
		return t("appBuilder.chat.errors.projectCap");
	}
	// The run deadline of the server (55 min). The work stays, so the sentence asks for Continue.
	if (error.code === "turn_timeout") {
		return t("appBuilder.chat.errors.turnTimeout");
	}
	// The harness step cap. The work stays in a wip commit, so the sentence asks for Continue.
	if (error.code === TURN_LIMIT_ERROR_CODE) {
		return t("appBuilder.chat.errors.turnLimit");
	}
	// A stall is our watchdog, not the provider: `errors.ai.timeout` blames the provider.
	if (error.code === builderTurnStatusSchema.enum.stalled) {
		return t("errors.ai.timeout_budget");
	}
	// `billing` has no `errors.ai` sentence. The connector sentences need a
	// connector name, and a builder turn calls no connector.
	if (
		error.kind === undefined ||
		error.kind === "billing" ||
		error.kind === "connector_unreachable" ||
		error.kind === "connector_account" ||
		error.kind === "connector_rejected"
	) {
		return t("appBuilder.chat.turnError", { message: error.message });
	}
	// Security: always use the generic provider label so vendor names never appear in UI copy.
	return t(`errors.ai.${error.kind}`, {
		provider: t("appBuilder.chat.errors.providerFallback"),
	});
}

/**
 * The cost of one turn in the reply footer: the credits and the tokens.
 * Outside production it also shows the cache counts.
 */
function ReceiptLine({
	receipt,
}: {
	/** Usage of the turn, from its `data-receipt` part: whole credits and token counts. */
	receipt: BuilderDataParts["receipt"];
}) {
	const { t, locale } = useTranslation();
	return (
		<p className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs tabular-nums">
			<LightningIcon
				weight="fill"
				className="size-3 shrink-0 text-ember dark:text-spark"
				aria-hidden
			/>
			{t("appBuilder.chat.receipt", {
				credits: t("appBuilder.chat.estimate", {
					count: receipt.credits,
				}),
				tokens: formatNumber(
					receipt.inputTokens + receipt.outputTokens,
					locale,
				),
			})}
			{/* The input count leaves out the cached prompt tokens, so they show on their own. */}
			{showsCacheTokens &&
			receipt.cacheReadTokens + receipt.cacheWriteTokens > 0
				? ` · ${t("appBuilder.chat.receiptCache", {
						read: formatNumber(receipt.cacheReadTokens, locale),
						write: formatNumber(receipt.cacheWriteTokens, locale),
					})}`
				: null}
			{/* Product rule: the receipt shows no model name, so a screen recording of the chat keeps the model private. */}
		</p>
	);
}

/** The working row and the finished reply use the same mark to keep the author in place. */
export function AssistantByline() {
	return (
		<div className="flex items-center gap-2">
			<span className="grid size-[22px] shrink-0 place-items-center rounded-[7px] bg-night shadow-key dark:bg-muted dark:shadow-none dark:ring-1 dark:ring-white/10">
				<Spark className="size-3.5 text-spark" />
			</span>
			<span className="font-bold font-grotesk text-foreground text-sm">
				Wandit
			</span>
		</div>
	);
}

// Streamdown wraps each markdown block in a `display: contents` div, so a
// space-y margin never reaches the paragraphs. A flex column gap spaces them.
// Streamdown styles its own tags with Tailwind classes. An attribute selector
// below is more specific than one class, so these rules win.
const PROSE_CLASS = cn(
	"flex min-w-0 flex-col gap-2.5 font-sans text-foreground/90 text-sm leading-[1.6] [overflow-wrap:anywhere]",
	// Bold text and headings in the ink color; headings in the grotesk face.
	"[&_[data-streamdown=strong]]:font-semibold [&_[data-streamdown=strong]]:text-night dark:[&_[data-streamdown=strong]]:text-foreground",
	"[&_[data-streamdown^=heading]]:my-0 [&_[data-streamdown^=heading]]:pt-1 [&_[data-streamdown^=heading]]:font-grotesk [&_[data-streamdown^=heading]]:font-semibold [&_[data-streamdown^=heading]]:text-[15px] [&_[data-streamdown^=heading]]:text-night [&_[data-streamdown^=heading]]:leading-snug dark:[&_[data-streamdown^=heading]]:text-foreground",
	// Larger headings give a long reply a visible outline.
	// The tag name makes these selectors more specific than the shared heading rule above, so they win in every CSS order.
	"[&_h1[data-streamdown=heading-1]]:pt-2 [&_h1[data-streamdown=heading-1]]:font-bold [&_h1[data-streamdown=heading-1]]:text-[20px] [&_h2[data-streamdown=heading-2]]:pt-1.5 [&_h2[data-streamdown=heading-2]]:text-[17px]",
	// Lists: the markers hang outside the text, so a wrapped line aligns with the first one.
	// pe-0 cancels the physical pl-6 that Streamdown puts on a nested list, which lands on the end side in RTL.
	"[&_[data-streamdown$=-list]]:list-outside [&_[data-streamdown$=-list]]:space-y-1 [&_[data-streamdown$=-list]]:ps-5 [&_[data-streamdown$=-list]]:pe-0",
	"[&_[data-streamdown=list-item]>[data-streamdown$=-list]]:mt-1 [&_[data-streamdown=list-item]]:py-0 [&_[data-streamdown=list-item]]:ps-1",
	"[&_[data-streamdown=unordered-list]>li]:marker:text-ember dark:[&_[data-streamdown=unordered-list]>li]:marker:text-spark",
	"[&_[data-streamdown=ordered-list]>li]:marker:font-grotesk [&_[data-streamdown=ordered-list]>li]:marker:font-medium [&_[data-streamdown=ordered-list]>li]:marker:text-night/45 dark:[&_[data-streamdown=ordered-list]>li]:marker:text-foreground/45",
	// Inline code is a chip. The clone keeps the chip ends on each line of a wrapped value.
	"[&_[data-streamdown=inline-code]]:rounded-md [&_[data-streamdown=inline-code]]:bg-night/[0.06] [&_[data-streamdown=inline-code]]:box-decoration-clone [&_[data-streamdown=inline-code]]:px-1.5 [&_[data-streamdown=inline-code]]:py-0.5 [&_[data-streamdown=inline-code]]:font-mono [&_[data-streamdown=inline-code]]:text-[0.85em] [&_[data-streamdown=inline-code]]:text-night [&_[data-streamdown=inline-code]]:[overflow-wrap:anywhere] dark:[&_[data-streamdown=inline-code]]:bg-white/[0.08] dark:[&_[data-streamdown=inline-code]]:text-foreground",
	"[&_[data-streamdown=link]:hover]:decoration-ember [&_[data-streamdown=link]]:font-medium [&_[data-streamdown=link]]:text-ember-text [&_[data-streamdown=link]]:decoration-ember/30 [&_[data-streamdown=link]]:underline-offset-2",
	// Code blocks and tables share the border and corners of the message cards.
	"[&_[data-streamdown=code-block]]:my-0 [&_[data-streamdown=code-block]]:rounded-xl [&_[data-streamdown=code-block]]:border-night/[0.08] [&_[data-streamdown=code-block]]:bg-white dark:[&_[data-streamdown=code-block]]:border-white/[0.08] dark:[&_[data-streamdown=code-block]]:bg-white/[0.04]",
	"[&_[data-streamdown=table-wrapper]]:my-0 [&_[data-streamdown=table-wrapper]]:rounded-xl [&_[data-streamdown=table-wrapper]]:border-night/[0.08] [&_[data-streamdown=table-wrapper]]:bg-white dark:[&_[data-streamdown=table-wrapper]]:border-white/[0.08] dark:[&_[data-streamdown=table-wrapper]]:bg-white/[0.04]",
	// The outer card is the one frame: the code body, the table box, and the table lose their own border and fill.
	"[&_[data-streamdown=code-block-body]]:border-0 [&_[data-streamdown=code-block-body]]:bg-transparent [&_[data-streamdown=code-block-body]]:px-2 [&_[data-streamdown=code-block-body]]:py-1 [&_[data-streamdown=code-block-body]]:text-[12.5px] [&_[data-streamdown=code-block-header]]:px-2 [&_[data-streamdown=code-block-header]]:font-mono",
	"[&_[data-streamdown=table-wrapper]>div:last-child]:rounded-none [&_[data-streamdown=table-wrapper]>div:last-child]:border-0 [&_[data-streamdown=table-wrapper]>div:last-child]:bg-transparent [&_[data-streamdown=table]]:border-0",
	"[&_[data-streamdown=table-cell]]:text-[14px] [&_[data-streamdown=table-header-cell]]:text-start [&_[data-streamdown=table-header-cell]]:font-grotesk [&_[data-streamdown=table-header-cell]]:font-medium [&_[data-streamdown=table-header-cell]]:text-[12.5px] [&_[data-streamdown=table-header-cell]]:text-night/60 dark:[&_[data-streamdown=table-header-cell]]:text-foreground/60 [&_[data-streamdown=table-header]]:bg-night/[0.03] dark:[&_[data-streamdown=table-header]]:bg-white/[0.04] [&_[data-streamdown^=table]]:border-night/[0.08] dark:[&_[data-streamdown^=table]]:border-white/[0.08]",
	"[&_[data-streamdown=blockquote]]:my-0 [&_[data-streamdown=blockquote]]:border-0 [&_[data-streamdown=blockquote]]:border-spark [&_[data-streamdown=blockquote]]:border-s-2 [&_[data-streamdown=blockquote]]:ps-3 [&_[data-streamdown=blockquote]]:text-night/70 [&_[data-streamdown=blockquote]]:not-italic dark:[&_[data-streamdown=blockquote]]:text-foreground/70",
	"[&_[data-streamdown=horizontal-rule]]:my-1 [&_[data-streamdown=horizontal-rule]]:border-night/[0.08] dark:[&_[data-streamdown=horizontal-rule]]:border-white/[0.08]",
);

/** One file of a user message: an image thumbnail, or a link with the file name. */
function SentFile({ file }: { file: FileUIPart }) {
	const name = file.filename ?? file.url.split("/").at(-1) ?? file.url;
	if (file.mediaType.startsWith("image/")) {
		return (
			<a href={file.url} target="_blank" rel="noopener noreferrer">
				<img
					src={file.url}
					alt={name}
					className="size-16 rounded-[12px] border border-night/[0.08] object-cover dark:border-white/[0.08]"
				/>
			</a>
		);
	}
	return (
		<a
			href={file.url}
			target="_blank"
			rel="noopener noreferrer"
			className="flex h-9 max-w-56 items-center gap-1.5 rounded-[12px] bg-night/[0.05] px-2.5 font-grotesk text-[12px] text-night outline-none transition-colors hover:text-ember-text focus-visible:ring-2 focus-visible:ring-ember/30 dark:bg-white/[0.06] dark:text-foreground"
		>
			<PaperclipIcon
				weight="bold"
				className="size-3.5 shrink-0 text-night/50 dark:text-foreground/50"
				aria-hidden
			/>
			<span dir="auto" className="truncate">
				{name}
			</span>
		</a>
	);
}

/** A row of the activity feed: one thought or one step. */
type FeedRow = Extract<
	BuilderMessagePart,
	{ type: "data-thought" } | { type: "data-step" }
>;

/**
 * One render block: a run of feed rows, or any other part alone. Each
 * `index` is a position in `message.parts`; it keys the rendered element.
 */
type MessageBlock =
	| { kind: "feed"; index: number; rows: { part: FeedRow; index: number }[] }
	| { kind: "part"; index: number; part: BuilderMessagePart };

/**
 * Groups the parts for the developer view. Thought and step rows that
 * follow each other form one block: they sit close together like one
 * activity list, while every other part keeps the message gap.
 */
function blocksOf(parts: BuilderMessagePart[]): MessageBlock[] {
	const blocks: MessageBlock[] = [];
	parts.forEach((part, index) => {
		if (part.type !== "data-thought" && part.type !== "data-step") {
			blocks.push({ kind: "part", index, part });
			return;
		}
		const last = blocks.at(-1);
		if (last?.kind === "feed") {
			last.rows.push({ part, index });
		} else {
			blocks.push({ kind: "feed", index, rows: [{ part, index }] });
		}
	});
	return blocks;
}

/** The text parts of a message joined with a blank line. Other parts are skipped. */
function textOf(parts: BuilderMessagePart[]): string {
	return parts
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n\n");
}

/**
 * The ideas under an applied starter template note, or undefined for every other reply.
 * The apply step writes the note with no turn, so no `suggest_follow_ups` call makes ideas for it.
 * Two ideas fit every template; the third fits its kind. An id that left the catalog gets the two.
 */
function starterTemplateFollowUpsOf(
	parts: BuilderMessagePart[],
	t: Translate,
): string[] | undefined {
	const starterPart = parts.find(
		(part) => part.type === "data-starter-template",
	);
	if (starterPart?.data.status !== "applied") return undefined;
	const kind = findStarterTemplate(starterPart.data.starterTemplateId)?.kind;
	return [
		t("templates.followUps.details"),
		t("templates.followUps.brand"),
		...(kind === undefined ? [] : [t(`templates.followUps.${kind}`)]),
	];
}
