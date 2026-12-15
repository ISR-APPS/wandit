/**
 * Prompt box of the builder chat, a white card: the request tray slot, the
 * chips of the preview picks, the files, and the long pastes, the textarea
 * with its @-tag, then the sources menu (files, web search, deep search, and
 * clone website for a web project; "@" opens it too), the Plan chip, the
 * model menu with the thinking row inside (after the first turn, a lock chip
 * with a Fast mode row too), the credit estimate, the context ring,
 * dictation, and send. While the tray shows, send becomes the answer button
 * of the tray. Rendered by chat-pane.tsx. Calls `onSend` with the trimmed
 * draft joined to the pasted texts, the uploaded files, and the tag; a send
 * that the API refuses puts them back. Uploads and pastes go through the
 * projects feature.
 */

import { ArrowUpIcon } from "@phosphor-icons/react/ArrowUp";
import { ArticleIcon } from "@phosphor-icons/react/Article";
import { CheckIcon } from "@phosphor-icons/react/Check";
import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { FileTextIcon } from "@phosphor-icons/react/FileText";
import { MicrophoneIcon } from "@phosphor-icons/react/Microphone";
import { StopIcon } from "@phosphor-icons/react/Stop";
import { XIcon } from "@phosphor-icons/react/X";
import { builderMessageMaxLength, type PreviewTarget } from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import { Textarea } from "@wandit/ui/components/textarea";
import { cn } from "@wandit/ui/lib/utils";
import type { FileUIPart } from "ai";
import {
	type ChangeEvent,
	type ClipboardEvent,
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { Spark } from "@/components/logo";
import { KeycapButton } from "@/features/landing";
import {
	AttachmentUploadError,
	attachmentMaxBytesFor,
	BUILDER_ATTACHMENT_ACCEPT,
	describePastedText,
	joinPastedText,
	type PastedText,
	readLongPaste,
	uploadAttachment,
	useVoiceDictation,
} from "@/features/projects";
import { formatNumber, type TranslationKey, useTranslation } from "@/lib/i18n";
import type { SendBuilderMessageInput } from "../../api/app-builder.services";
import type { ContextUsage } from "../../lib/turn-parts";
import type { BuilderModelPick } from "../../lib/use-builder-model-pick";
import { BuilderModelPicker } from "../builder-model-picker";
import { PlanModeToggle } from "../plan-mode-toggle";
import { IconAction } from "../shell/top-bar";
import { ContextRing } from "./context-ring";
import { type ModelLock, ModelLockChip } from "./model-lock-chip";
import {
	canSendWithAction,
	InlineActionTag,
	PromptSourcesMenu,
	usePromptSources,
} from "./prompt-sources-menu";
import { TargetChip } from "./target-chip";

/**
 * The answer button that replaces the send button while the request tray
 * shows. lib/use-request-tray.ts builds it.
 */
export type ComposerSubmitOverride = {
	/** Button text, for example "Choose this option". */
	label: string;
	/** True while the answer is incomplete; the empty draft does not decide it. */
	disabled: boolean;
	/**
	 * Takes the current draft joined to the pasted texts. The composer clears
	 * both, and puts them back when this resolves false (the API refused the answer).
	 */
	onSubmit: (text: string) => Promise<boolean>;
};

/** Props of the chat prompt box. chat-pane.tsx passes them; most values come from the page. */
export type ComposerProps = {
	/** An AI feature request for review. Each click in More has a new id. */
	pendingDraft?: { id: number; text: string } | null;
	/** Clears the page request so a chat remount cannot insert it again. */
	onConsumePendingDraft?: () => void;
	/** Credits the next turn holds, whole credits, from the estimate route or the running turn. Null hides the text. */
	turnEstimateCredits: number | null;
	/** Elements picked in the preview for the next turn, in pick order. Each shows as a chip the user can remove. */
	targets: PreviewTarget[];
	/** Removes the target at this index of `targets`. */
	onRemoveTarget: (index: number) => void;
	/** True while a turn runs or the chat is not ready yet. Locks the textarea and the send button. */
	isSending: boolean;
	/** Sends the message. Resolves false when the API admitted no turn: the text, the files, and the pasted texts then come back. */
	onSend: (input: SendBuilderMessageInput) => Promise<boolean>;
	/** Content at the top of the card, above the textarea: the request tray. */
	topSlot?: ReactNode;
	/** Set while the request tray shows: Enter and the button answer the tray. */
	submitOverride?: ComposerSubmitOverride | null;
	/** Gets the trimmed draft joined to the pasted texts on each change; the tray reads the typed answer from it. */
	onDraftChange?: (text: string) => void;
	/** Textarea hint. chat-pane.tsx picks it from the Plan toggle and the open plan card. */
	placeholder: string;
	/** State of the Plan chip. The chip locks with the textarea while a turn runs, and hides while the tray shows. */
	isPlanMode: boolean;
	onPlanModeChange: (isPlanMode: boolean) => void;
	/** The model menu state of the project, from useBuilderModelPick on the page. The menu locks and hides like the Plan chip. */
	modelPick: BuilderModelPick;
	/** The locked model of the open conversation, from the page through the chat pane. Null before the first turn. Set, the lock chip shows in place of the menu. */
	modelLock: ModelLock | null;
	/** True for a web project, from the page through the chat pane. The sources menu then lists "Clone website". */
	canCloneSite: boolean;
	/** How full the model context is, from contextUsageOf through the chat pane. Null renders no ring: no turn wrote a count yet. The ring hides while the tray shows. */
	contextUsage: ContextUsage | null;
	/** Creates an empty conversation and opens it, from the page. The context ring offers it near the limit. */
	onCreateChat?: () => void;
};

/** The turn route takes at most 6 attachments per message (createTurnRequestSchema). */
const MAX_FILES = 6;

/** One file chip above the textarea. */
type ComposerFile = {
	/** Local id of the chip; the upload has no id before it answers. */
	id: string;
	/** Name of the file on the user's disk. */
	filename: string;
	/** Object URL of an image for the chip thumbnail; null for other files. */
	previewUrl: string | null;
	/** `uploading` until the upload answers. An `error` chip stays, so the user sees why, and is not sent. */
	status: "uploading" | "ready" | "error";
	/** The uploaded file as the turn sends it; null until `status` is `ready`. */
	part: FileUIPart | null;
	/** Why the upload failed; picks the chip text. Null unless `status` is `error`. */
	error: AttachmentUploadError["reason"] | null;
};

/** Chip text of each upload failure, shared with the dashboard prompt box. */
const UPLOAD_ERROR_KEYS: Record<
	AttachmentUploadError["reason"],
	TranslationKey
> = {
	unsupported: "projects.promptBox.attachments.unsupported",
	"too-large": "projects.promptBox.attachments.tooLarge",
	failed: "projects.promptBox.attachments.failed",
};

// The landing key loses its bottom edge while the draft cannot send.
const SEND_CLASS =
	"h-8 text-[13px] focus-visible:outline-night disabled:bg-spark/30 disabled:text-foreground/65 disabled:opacity-100 disabled:shadow-none dark:focus-visible:outline-white";

/**
 * The chat prompt box. Enter sends the trimmed draft joined to the pasted
 * texts, and the uploaded files. Shift+Enter adds a line. With `submitOverride` set, Enter and the button
 * answer the tray.
 */
export function Composer({
	pendingDraft,
	onConsumePendingDraft,
	turnEstimateCredits,
	targets,
	onRemoveTarget,
	isSending,
	onSend,
	topSlot,
	submitOverride,
	onDraftChange,
	placeholder,
	isPlanMode,
	onPlanModeChange,
	modelPick,
	modelLock,
	canCloneSite,
	contextUsage,
	onCreateChat,
}: ComposerProps) {
	const { t, locale } = useTranslation();
	const [draft, setDraftState] = useState("");
	// The answer of a send comes after its render, so the restore reads the
	// draft and the pasted texts here. Dictation can write into the draft while the send waits.
	const draftRef = useRef("");
	const [pastedTexts, setPastedTextsState] = useState<PastedText[]>([]);
	const pastedTextsRef = useRef<PastedText[]>([]);
	const setDraft = (text: string) => {
		draftRef.current = text;
		setDraftState(text);
		onDraftChange?.(joinPastedText(text, pastedTextsRef.current));
	};
	const setPastedTexts = (next: PastedText[]) => {
		pastedTextsRef.current = next;
		setPastedTextsState(next);
		onDraftChange?.(joinPastedText(draftRef.current, next));
	};
	const [files, setFiles] = useState<ComposerFile[]>([]);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const insertedId = useRef<number | null>(null);
	const insertDraft = useEffectEvent((text: string) => {
		const current = draftRef.current;
		setDraft(current.trim() ? `${current}\n\n${text}` : text);
		textareaRef.current?.focus();
		onConsumePendingDraft?.();
	});
	useEffect(() => {
		// React can repeat an effect before the page clears the request.
		if (!pendingDraft || pendingDraft.id === insertedId.current) return;
		insertedId.current = pendingDraft.id;
		insertDraft(pendingDraft.text);
	}, [pendingDraft]);

	const sources = usePromptSources({
		draft,
		setDraft,
		textareaRef,
		canCloneSite,
		filesBlockedReason:
			files.length >= MAX_FILES
				? t("appBuilder.chat.sourcesMenu.filesFull", { max: MAX_FILES })
				: null,
		onAddFiles: () => fileInputRef.current?.click(),
		// A Plan turn has no capture tool, so the clone needs a build turn.
		onPickClone: () => onPlanModeChange(false),
	});
	// The tray answer takes text only, so the tag waits, hidden, for the next message.
	const action = submitOverride ? null : sources.action;
	// The unmount cleanup reads the chips of the last render.
	const filesRef = useRef(files);
	useEffect(() => {
		filesRef.current = files;
	}, [files]);
	// The thumbnail URLs live until their chip goes; an unmount frees the rest.
	useEffect(
		() => () => {
			for (const file of filesRef.current) {
				if (file.previewUrl !== null) URL.revokeObjectURL(file.previewUrl);
			}
		},
		[],
	);

	const dictation = useVoiceDictation(
		// The hook calls the callback of the latest render, so `draft` is current.
		(text) => setDraft(draft ? `${draft.trimEnd()} ${text}` : text),
		{
			permissionDenied: t("projects.promptBox.micPermissionDenied"),
			transcribeError: t("projects.promptBox.micError"),
		},
	);

	const trimmed = draft.trim();
	const message = joinPastedText(draft, pastedTexts);
	const readyParts = files.flatMap((file) =>
		file.part === null ? [] : [file.part],
	);
	const isUploading = files.some((file) => file.status === "uploading");
	// The tray decides when its answer is complete: a picked chip answers with
	// an empty draft. A message waits for its uploads.
	const canSend = submitOverride
		? !submitOverride.disabled && !isSending
		: canSendWithAction(action, message.length > 0, readyParts.length > 0) &&
			!isUploading &&
			!isSending;
	// The tray answer button needs the room of the ring, like the room of the Plan chip.
	const showsContextRing = contextUsage !== null && !submitOverride;
	const tooLongText = t("projects.promptBox.attachments.textTooLong", {
		max: formatNumber(builderMessageMaxLength, locale),
	});

	function updateFile(id: string, patch: Partial<ComposerFile>) {
		setFiles((current) =>
			current.map((file) => (file.id === id ? { ...file, ...patch } : file)),
		);
	}

	async function upload(id: string, file: File) {
		try {
			const uploaded = await uploadAttachment(file);
			updateFile(id, {
				status: "ready",
				part: {
					type: "file",
					url: uploaded.url,
					mediaType: uploaded.mediaType,
					filename: uploaded.filename,
				},
			});
		} catch (error) {
			// The chip shows the reason; the user removes it or picks the file again.
			updateFile(id, {
				status: "error",
				error: error instanceof AttachmentUploadError ? error.reason : "failed",
			});
		}
	}

	function addFiles(event: ChangeEvent<HTMLInputElement>) {
		const picked = Array.from(event.target.files ?? []).slice(
			0,
			Math.max(0, MAX_FILES - files.length),
		);
		// The same file can be picked again after its chip was removed.
		event.target.value = "";
		const added = picked.map((file) => {
			// Same per-type size limits as the server; a large file never uploads.
			const isTooLarge = file.size > attachmentMaxBytesFor(file.type);
			const chip: ComposerFile = {
				id: crypto.randomUUID(),
				filename: file.name,
				previewUrl: file.type.startsWith("image/")
					? URL.createObjectURL(file)
					: null,
				status: isTooLarge ? "error" : "uploading",
				part: null,
				error: isTooLarge ? "too-large" : null,
			};
			return { chip, file };
		});
		setFiles((current) => [...current, ...added.map((entry) => entry.chip)]);
		for (const { chip, file } of added) {
			if (chip.status === "uploading") void upload(chip.id, file);
		}
	}

	function removeFile(id: string) {
		const removed = files.find((file) => file.id === id);
		if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
		setFiles((current) => current.filter((file) => file.id !== id));
	}

	function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
		const text = readLongPaste(event);
		if (text === null) return;
		event.preventDefault();
		const next = [...pastedTextsRef.current, { id: crypto.randomUUID(), text }];
		// The turn route refuses a message over the limit, so the paste stops here.
		if (
			joinPastedText(draftRef.current, next).length > builderMessageMaxLength
		) {
			toast.error(tooLongText);
			return;
		}
		setPastedTexts(next);
	}

	function send() {
		if (!canSend) return;
		// The textarea can grow after the chips came, so the send checks the whole message again.
		if (message.length > builderMessageMaxLength) {
			toast.error(tooLongText);
			return;
		}
		const sentPastedTexts = pastedTexts;
		// The API refused the send. The typed text and the pasted texts come
		// back in front of the ones added while it waited.
		const restoreText = () => {
			setPastedTexts([...sentPastedTexts, ...pastedTextsRef.current]);
			setDraft(
				draftRef.current === "" ? trimmed : `${trimmed}\n${draftRef.current}`,
			);
		};
		if (submitOverride) {
			// The tray answer takes text only; the files wait for the next message.
			void submitOverride.onSubmit(message).then((isAccepted) => {
				if (!isAccepted) restoreText();
			});
		} else {
			const sentFiles = files;
			const sentAction = action;
			void onSend({
				text: message,
				files: readyParts,
				...(sentAction ? { action: sentAction } : {}),
			}).then((isAccepted) => {
				if (isAccepted) {
					revokePreviews(sentFiles);
					return;
				}
				// The files come back in front of the files added while it waited.
				const restoredFiles = [...sentFiles, ...filesRef.current];
				revokePreviews(restoredFiles.slice(MAX_FILES));
				setFiles(restoredFiles.slice(0, MAX_FILES));
				// A tag picked while the send waited is newer, so it stays.
				sources.setAction((current) => current ?? sentAction);
				restoreText();
			});
			setFiles([]);
			sources.setAction(null);
		}
		setPastedTexts([]);
		setDraft("");
	}

	function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		// The open "@" menu takes Enter and the arrows; Backspace at the start removes the tag.
		if (!submitOverride && sources.handleKeyDown(event)) return;
		// Enter sends. Shift+Enter, and Enter that ends an IME composition, insert a newline.
		if (
			event.key !== "Enter" ||
			event.shiftKey ||
			event.nativeEvent.isComposing
		) {
			return;
		}
		event.preventDefault();
		send();
	}

	const dictationLabel = t(
		dictation.isRecording
			? "projects.promptBox.micStop"
			: "appBuilder.chat.dictate",
	);

	return (
		// The focus border surrounds the whole draft, including the files and selected elements.
		<div className="studio-composer flex flex-col overflow-hidden rounded-[20px] border border-input bg-card">
			{topSlot}
			{/* The padding sits here, not on the card, so the tray reaches the card edges. The tag floats in this box. */}
			<div className="relative flex flex-col px-2.5 pt-2.5 pb-3">
				{targets.length > 0 ? (
					<div className="mx-1 mb-1.5 flex flex-wrap gap-1.5">
						{targets.map((target, index) => (
							<TargetChip
								// One element can show twice with another text (a list item), so the key holds both.
								key={`${target.src}|${target.label}`}
								target={target}
								onRemove={() => onRemoveTarget(index)}
							/>
						))}
					</div>
				) : null}
				{files.length > 0 || pastedTexts.length > 0 ? (
					<div className="mx-1 mb-1.5 flex flex-wrap gap-1.5">
						{files.map((file) => (
							<FileChip
								key={file.id}
								file={file}
								onRemove={() => removeFile(file.id)}
							/>
						))}
						{pastedTexts.map((pasted) => (
							<PastedTextChip
								key={pasted.id}
								text={pasted.text}
								onRemove={() =>
									setPastedTexts(
										pastedTextsRef.current.filter(
											(entry) => entry.id !== pasted.id,
										),
									)
								}
							/>
						))}
					</div>
				) : null}
				{action ? (
					<InlineActionTag
						action={action}
						textareaRef={textareaRef}
						onRemove={() => sources.setAction(null)}
					/>
				) : null}
				{/* The kit textarea grows with its content (field-sizing), so no resize code here. */}
				<Textarea
					ref={textareaRef}
					rows={1}
					// The turn route refuses a longer message or typed answer.
					maxLength={builderMessageMaxLength}
					// With a tag, the text takes the UI side, like the tag (InlineActionTag).
					dir={action ? undefined : "auto"}
					value={draft}
					placeholder={placeholder}
					disabled={isSending}
					onChange={(event) => {
						setDraft(event.target.value);
						if (!submitOverride) {
							sources.trackDraft(
								event.target.value,
								event.target.selectionStart,
							);
						}
					}}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
					aria-label={placeholder}
					className="max-h-40 min-h-16 resize-none rounded-none border-0 bg-transparent px-1.5 py-1 font-grotesk text-base text-foreground leading-[1.55] caret-ember shadow-none placeholder:text-muted-foreground focus-visible:ring-0 disabled:opacity-60 md:text-[15px] dark:bg-transparent"
				/>
				<input
					ref={fileInputRef}
					type="file"
					multiple
					accept={BUILDER_ATTACHMENT_ACCEPT}
					onChange={addFiles}
					className="hidden"
				/>
				{/* The row width controls the Plan label and credit estimate when the user resizes the pane. */}
				<div className="@container mt-1 flex items-center gap-1 border-border/70 border-t pt-2.5">
					{/* The tray answer button needs this room. The answers keep the mode and the model; the skip X shows the chips again. */}
					{submitOverride ? null : (
						<>
							<PromptSourcesMenu sources={sources} />
							<PlanModeToggle
								isPlanMode={isPlanMode}
								onPlanModeChange={(isOn) => {
									// A Plan turn has no capture tool, so Plan Mode drops a clone tag.
									if (isOn && sources.action?.kind === "clone_site") {
										sources.setAction(null);
									}
									onPlanModeChange(isOn);
								}}
								disabled={isSending}
								// Keep the icon and its tooltip when a label would displace the model name.
								labelClassName="@max-[330px]:sr-only"
							/>
							{/* Product rule: after its first turn, a conversation keeps its model tier. */}
							{modelLock === null ? (
								<BuilderModelPicker pick={modelPick} disabled={isSending} />
							) : (
								<ModelLockChip
									pick={modelPick}
									lock={modelLock}
									onCreateChat={onCreateChat}
								/>
							)}
						</>
					)}
					{/* The auto margin pushes the estimate, the ring, dictation, and send to the end of the row. */}
					<span className="ms-auto">
						{turnEstimateCredits !== null ? (
							<span
								title={t("appBuilder.chat.estimate", {
									count: turnEstimateCredits,
								})}
								className={cn(
									"items-center gap-1 whitespace-nowrap text-muted-foreground text-xs tabular-nums",
									// A narrow row gives the interactive context gauge priority over the estimate.
									showsContextRing ? "@min-[440px]:flex hidden" : "flex",
								)}
							>
								<Spark className="size-3 text-ember dark:text-spark" />
								<span className="@max-[410px]:sr-only">
									{t("appBuilder.chat.estimate", {
										count: turnEstimateCredits,
									})}
								</span>
								<span aria-hidden className="@min-[410px]:hidden">
									{formatNumber(turnEstimateCredits, locale)}
								</span>
							</span>
						) : null}
					</span>
					{showsContextRing ? (
						<ContextRing usage={contextUsage} onCreateChat={onCreateChat} />
					) : null}
					{dictation.supported ? (
						<IconAction label={dictationLabel}>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-pressed={dictation.isRecording}
								// A running recording must stay stoppable when a turn starts.
								disabled={
									dictation.isTranscribing ||
									(isSending && !dictation.isRecording)
								}
								onClick={dictation.toggle}
								className={cn(
									"@max-[310px]:w-7 text-muted-foreground hover:bg-muted hover:text-foreground",
									dictation.isRecording &&
										"text-destructive hover:text-destructive dark:text-destructive dark:hover:text-destructive",
								)}
							>
								{dictation.isTranscribing ? (
									<CircleNotchIcon
										weight="bold"
										className="size-[18px] animate-spin motion-reduce:animate-none"
										aria-hidden
									/>
								) : dictation.isRecording ? (
									<StopIcon weight="fill" className="size-4" aria-hidden />
								) : (
									<MicrophoneIcon className="size-[18px]" aria-hidden />
								)}
							</Button>
						</IconAction>
					) : null}
					{submitOverride ? (
						<KeycapButton
							type="button"
							size="sm"
							disabled={!canSend}
							onClick={send}
							className={cn(SEND_CLASS, "min-w-0 shrink px-3")}
						>
							<CheckIcon weight="bold" className="size-3.5" aria-hidden />
							<span className="truncate">{submitOverride.label}</span>
						</KeycapButton>
					) : (
						<IconAction label={t("appBuilder.chat.send")}>
							<KeycapButton
								type="button"
								size="sm"
								disabled={!canSend}
								onClick={send}
								className={cn(SEND_CLASS, "w-8 px-0")}
							>
								<ArrowUpIcon
									weight="bold"
									className="size-[18px]"
									aria-hidden
								/>
							</KeycapButton>
						</IconAction>
					)}
				</div>
			</div>
		</div>
	);
}

/** Frees the thumbnail URLs of chips that leave the composer for good. */
function revokePreviews(chips: readonly ComposerFile[]) {
	for (const chip of chips) {
		if (chip.previewUrl !== null) URL.revokeObjectURL(chip.previewUrl);
	}
}

/** One file of the next message: a thumbnail or a file icon, the name, the upload state, and a remove button. */
function FileChip({
	file,
	onRemove,
}: {
	file: ComposerFile;
	/** Drops the chip; the file is then not sent. */
	onRemove: () => void;
}) {
	const { t } = useTranslation();
	const isError = file.status === "error";
	return (
		<span
			className={cn(
				"inline-flex h-9 max-w-full items-center gap-2 rounded-[12px] ps-1.5 pe-1 font-grotesk text-[12px]",
				isError
					? "bg-destructive/[0.08] text-destructive dark:bg-destructive/[0.14]"
					: "bg-night/[0.05] text-night dark:bg-white/[0.06] dark:text-foreground",
			)}
		>
			<span className="grid size-6 shrink-0 place-items-center overflow-hidden rounded-[8px] bg-white text-night/50 dark:bg-white/[0.08] dark:text-foreground/50">
				{file.status === "uploading" ? (
					<CircleNotchIcon
						weight="bold"
						className="size-3 animate-spin motion-reduce:animate-none"
						aria-hidden
					/>
				) : file.previewUrl !== null ? (
					<img
						src={file.previewUrl}
						alt=""
						className="size-full object-cover"
					/>
				) : (
					<FileTextIcon weight="duotone" className="size-3.5" aria-hidden />
				)}
			</span>
			<span className="min-w-0">
				<span dir="auto" className="block max-w-36 truncate font-medium">
					{file.filename}
				</span>
				{file.status === "uploading" ? (
					<span className="block text-[10px] text-night/50 dark:text-foreground/50">
						{t("projects.promptBox.attachments.uploading")}
					</span>
				) : file.error !== null ? (
					<span className="block max-w-36 truncate text-[10px]">
						{t(UPLOAD_ERROR_KEYS[file.error])}
					</span>
				) : null}
			</span>
			<IconAction label={t("projects.promptBox.attachments.remove")}>
				<button
					type="button"
					onClick={onRemove}
					className="grid size-5 shrink-0 place-items-center rounded-full text-night/50 outline-none transition-colors hover:bg-night/[0.08] hover:text-night focus-visible:ring-2 focus-visible:ring-ember/40 dark:text-foreground/50 dark:hover:bg-white/[0.1] dark:hover:text-foreground"
				>
					<XIcon weight="bold" className="size-3" aria-hidden />
				</button>
			</IconAction>
		</span>
	);
}

/** One long paste of the next message: an icon, the start of the text, its size, and a remove button. */
function PastedTextChip({
	text,
	onRemove,
}: {
	/** The full pasted text; the chip shows only its start. */
	text: string;
	/** Drops the chip; the text is then not sent. */
	onRemove: () => void;
}) {
	const { t, locale } = useTranslation();
	const { preview, size } = describePastedText(text, locale);
	return (
		<span className="inline-flex h-9 max-w-full items-center gap-2 rounded-[12px] bg-night/[0.05] ps-1.5 pe-1 font-grotesk text-[12px] text-night dark:bg-white/[0.06] dark:text-foreground">
			<span className="grid size-6 shrink-0 place-items-center rounded-[8px] bg-white text-night/50 dark:bg-white/[0.08] dark:text-foreground/50">
				<ArticleIcon weight="duotone" className="size-3.5" aria-hidden />
			</span>
			<span className="min-w-0">
				<span dir="auto" className="block max-w-36 truncate font-medium">
					{preview}
				</span>
				<span className="block text-[10px] text-night/50 dark:text-foreground/50">
					{t("projects.promptBox.attachments.pastedText", { size })}
				</span>
			</span>
			<IconAction label={t("projects.promptBox.attachments.remove")}>
				<button
					type="button"
					onClick={onRemove}
					className="grid size-5 shrink-0 place-items-center rounded-full text-night/50 outline-none transition-colors hover:bg-night/[0.08] hover:text-night focus-visible:ring-2 focus-visible:ring-ember/40 dark:text-foreground/50 dark:hover:bg-white/[0.1] dark:hover:text-foreground"
				>
					<XIcon weight="bold" className="size-3" aria-hidden />
				</button>
			</IconAction>
		</span>
	);
}
