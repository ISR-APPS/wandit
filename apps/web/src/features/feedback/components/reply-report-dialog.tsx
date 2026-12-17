/**
 * Per-reply "Report a problem" modal for V2 app-builder assistant messages.
 * Mounted once by `ChatPane` and opened from the bug button under each AI reply.
 * Sends a bug report with reply context and optional uploaded screenshot via `useCreateFeedback`.
 */
import { BugIcon } from "@phosphor-icons/react/Bug";
import { UploadSimpleIcon } from "@phosphor-icons/react/UploadSimple";
import { XIcon } from "@phosphor-icons/react/X";
import { captureEvent, getAnalytics } from "@wandit/analytics/browser";
import type { CreateFeedbackRequest } from "@wandit/contracts";
import { getLastCapturedError } from "@wandit/observability/browser";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@wandit/ui/components/dialog";
import { Label } from "@wandit/ui/components/label";
import { Textarea } from "@wandit/ui/components/textarea";
import { cn } from "@wandit/ui/lib/utils";
import { CircleCheck, Loader2 } from "lucide-react";
import {
	type ClipboardEvent,
	type DragEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { useSession } from "@/features/auth";
import { getApiErrorMessage } from "@/lib/api-client";
import { useTranslation } from "@/lib/i18n";
import { useCreateFeedback } from "../api/feedback.mutations";
import type { FeedbackScreenshot } from "../lib/capture-screenshot";
import {
	formatReplyTimestamp,
	readScreenshotFile,
} from "../lib/read-screenshot-file";

const MIN_MESSAGE_LENGTH = 3;
const MAX_MESSAGE_LENGTH = 4000;
// Field limits from the shared contract. Cut long values so browser metadata never fails submit.
const MAX_PAGE_URL_LENGTH = 2000;
const MAX_REPLAY_URL_LENGTH = 2000;
const MAX_USER_AGENT_LENGTH = 512;
const MAX_LOCALE_LENGTH = 20;
// Pause briefly on the confirmation state before closing the modal automatically.
const THANK_YOU_CLOSE_MS = 1400;

/** The AI reply targeted by a "Report a problem" modal open. */
export type ReplyReportTarget = {
	/** Open conversation UUID (`chats.id`), when loaded. */
	chatId?: string;
	/** Assistant message id (`messages.id` or live client id). */
	messageId: string;
	/** V2 builder turn UUID (`builder_turns.id`), when available from the live stream. */
	turnId?: string;
	/** ISO timestamp of the AI reply for the context banner, when available. */
	createdAt?: string;
};

/** Props of `ReplyReportDialog`, passed from `ChatPane`. */
export type ReplyReportDialogProps = {
	/** Controls dialog visibility. True when the user clicked the bug button on a reply. */
	open: boolean;
	/** Called when the user closes or completes the report. */
	onOpenChange: (open: boolean) => void;
	/** Reply metadata attached to the report; null when closed. */
	target: ReplyReportTarget | null;
};

// PostHog is optional and replay can be off. Guard every step.
function getReplayUrl(): string | undefined {
	try {
		const url = getAnalytics()?.get_session_replay_url?.({
			withTimestamp: true,
		});
		return typeof url === "string"
			? url.slice(0, MAX_REPLAY_URL_LENGTH)
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Focused bug-report dialog scoped to one AI reply. Supports drag-and-drop,
 * clipboard paste, and file picker screenshots, and attaches session context automatically.
 */
export function ReplyReportDialog({
	open,
	onOpenChange,
	target,
}: ReplyReportDialogProps) {
	const { t, locale } = useTranslation();
	const { data } = useSession();
	const createFeedback = useCreateFeedback();
	const messageId = useId();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const [message, setMessage] = useState("");
	const [screenshot, setScreenshot] = useState<FeedbackScreenshot | null>(null);
	const [screenshotError, setScreenshotError] = useState<string | null>(null);
	const [isDragOver, setIsDragOver] = useState(false);
	const [isSubmitted, setIsSubmitted] = useState(false);

	useEffect(
		() => () => {
			if (closeTimer.current) {
				clearTimeout(closeTimer.current);
			}
		},
		[],
	);

	if (!data?.user) {
		return null;
	}

	const canSubmit =
		target !== null &&
		message.trim().length >= MIN_MESSAGE_LENGTH &&
		!createFeedback.isPending;

	const formattedTime = formatReplyTimestamp(target?.createdAt, locale, {
		todayAt: (time) => t("common.feedback.replyReport.todayAt", { time }),
		yesterdayAt: (time) =>
			t("common.feedback.replyReport.yesterdayAt", { time }),
	});
	const contextBanner = formattedTime
		? t("common.feedback.replyReport.contextWithTime", { time: formattedTime })
		: t("common.feedback.replyReport.context");

	function resetState() {
		if (closeTimer.current) {
			clearTimeout(closeTimer.current);
			closeTimer.current = null;
		}
		setMessage("");
		setScreenshot(null);
		setScreenshotError(null);
		setIsDragOver(false);
		setIsSubmitted(false);
	}

	function handleOpenChange(next: boolean) {
		if (!next) {
			resetState();
		}
		onOpenChange(next);
	}

	async function attachFile(file: File | null | undefined) {
		if (!file) {
			return;
		}
		setScreenshotError(null);
		const parsed = await readScreenshotFile(file);
		if (parsed === null) {
			setScreenshotError(t("common.feedback.replyReport.invalidScreenshot"));
			return;
		}
		setScreenshot(parsed);
	}

	function handleDrop(event: DragEvent<HTMLButtonElement>) {
		event.preventDefault();
		setIsDragOver(false);
		const file = event.dataTransfer.files[0];
		void attachFile(file);
	}

	function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
		const imageItem = Array.from(event.clipboardData.items).find((item) =>
			item.type.startsWith("image/"),
		);
		if (!imageItem) {
			return;
		}
		const file = imageItem.getAsFile();
		if (file) {
			event.preventDefault();
			void attachFile(file);
		}
	}

	async function submit() {
		if (!canSubmit || target === null) {
			return;
		}

		const lastError = getLastCapturedError();
		const replayUrl = getReplayUrl();
		const body: CreateFeedbackRequest = {
			category: "bug",
			message: message.trim(),
			pageUrl: window.location.href.slice(0, MAX_PAGE_URL_LENGTH),
			...(target.chatId ? { chatId: target.chatId } : {}),
			messageId: target.messageId,
			...(target.turnId ? { turnId: target.turnId } : {}),
			...(replayUrl ? { replayUrl } : {}),
			...(lastError
				? {
						sentryEventId: lastError.eventId,
						sentryEventAt: new Date(lastError.at).toISOString(),
					}
				: {}),
			...(screenshot ? { screenshot } : {}),
			context: {
				userAgent: navigator.userAgent.slice(0, MAX_USER_AGENT_LENGTH),
				viewport: { width: window.innerWidth, height: window.innerHeight },
				locale: navigator.language.slice(0, MAX_LOCALE_LENGTH),
			},
		};

		try {
			await createFeedback.mutateAsync(body);
			setIsSubmitted(true);
			captureEvent("feedback_submitted", {
				hasScreenshot: screenshot !== null,
				category: "bug",
				source: "reply_report",
			});
			closeTimer.current = setTimeout(() => {
				closeTimer.current = null;
				handleOpenChange(false);
			}, THANK_YOU_CLOSE_MS);
		} catch (error) {
			toast.error(getApiErrorMessage(error));
		}
	}

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent
				data-feedback-widget=""
				className="gap-0 overflow-hidden p-0 sm:max-w-[460px]"
				closeLabel={t("common.close")}
				onPaste={handlePaste}
				onOpenAutoFocus={(event) => {
					// Put the caret in the textarea so the user can type at once.
					event.preventDefault();
					textareaRef.current?.focus();
				}}
			>
				<div className="border-border/70 border-b px-5 pt-5 pb-4">
					<DialogHeader className="gap-3 text-start">
						<DialogTitle className="flex items-center gap-2 font-semibold text-base">
							<BugIcon
								weight="bold"
								className="size-4.5 shrink-0 text-ember"
								aria-hidden
							/>
							{t("common.feedback.replyReport.title")}
						</DialogTitle>
						<DialogDescription className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
							{contextBanner}
						</DialogDescription>
					</DialogHeader>
				</div>

				{isSubmitted ? (
					<div className="flex flex-col items-center gap-3 px-5 py-10 text-center">
						<CircleCheck className="size-8 text-primary" aria-hidden />
						<p className="font-medium text-sm">
							{t("common.feedback.replyReport.success")}
						</p>
					</div>
				) : (
					<div className="flex flex-col gap-4 px-5 py-4">
						<div className="flex flex-col gap-2">
							<Label htmlFor={messageId} className="font-medium text-xs">
								{t("common.feedback.replyReport.question")}
							</Label>
							<Textarea
								id={messageId}
								ref={textareaRef}
								className="min-h-24 resize-none text-sm"
								value={message}
								maxLength={MAX_MESSAGE_LENGTH}
								placeholder={t("common.feedback.replyReport.placeholder")}
								onChange={(event) => setMessage(event.target.value)}
								onKeyDown={(event) => {
									// Cmd+Enter on macOS, Ctrl+Enter elsewhere submits the report.
									if (
										event.key === "Enter" &&
										(event.metaKey || event.ctrlKey) &&
										canSubmit
									) {
										event.preventDefault();
										void submit();
									}
								}}
							/>
						</div>

						<div className="flex flex-col gap-2">
							<input
								ref={fileInputRef}
								type="file"
								accept="image/png,image/jpeg,image/webp"
								className="sr-only"
								onChange={(event) => {
									const file = event.target.files?.[0];
									void attachFile(file);
									// Reset value so picking the same file after removal fires onChange again.
									event.target.value = "";
								}}
							/>

							{screenshot ? (
								<div className="relative overflow-hidden rounded-xl border border-border bg-muted/20 p-2">
									<img
										src={screenshot.dataUrl}
										alt={t("common.feedback.screenshotAlt")}
										className="max-h-44 w-full rounded-lg object-contain"
									/>
									<Button
										type="button"
										variant="secondary"
										size="icon-sm"
										aria-label={t(
											"common.feedback.replyReport.removeScreenshot",
										)}
										className="absolute end-3 top-3 size-7 rounded-full shadow-sm"
										onClick={() => setScreenshot(null)}
									>
										<XIcon weight="bold" className="size-3.5" aria-hidden />
									</Button>
								</div>
							) : (
								<button
									type="button"
									onClick={() => fileInputRef.current?.click()}
									onDragOver={(event) => {
										event.preventDefault();
										setIsDragOver(true);
									}}
									onDragLeave={() => setIsDragOver(false)}
									onDrop={handleDrop}
									className={cn(
										"flex flex-col items-center justify-center gap-2 rounded-xl border border-border/80 border-dashed px-4 py-6 text-center text-muted-foreground text-xs transition-colors hover:border-foreground/30 hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
										isDragOver && "border-ember bg-ember/5 text-foreground",
									)}
								>
									<UploadSimpleIcon className="size-4.5" aria-hidden />
									<span>{t("common.feedback.replyReport.uploadPrompt")}</span>
								</button>
							)}

							{screenshotError ? (
								<p role="alert" className="text-destructive text-xs">
									{screenshotError}
								</p>
							) : null}
						</div>

						<div className="flex items-center justify-end gap-2 pt-1">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={createFeedback.isPending}
								onClick={() => handleOpenChange(false)}
							>
								{t("common.feedback.replyReport.cancel")}
							</Button>
							<Button
								type="button"
								size="sm"
								className="bg-ember text-white hover:bg-ember/90"
								disabled={!canSubmit}
								onClick={() => void submit()}
							>
								{createFeedback.isPending ? (
									<Loader2 className="motion-safe:animate-spin" aria-hidden />
								) : null}
								{createFeedback.isPending
									? t("common.feedback.replyReport.submitting")
									: t("common.feedback.replyReport.submit")}
							</Button>
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
