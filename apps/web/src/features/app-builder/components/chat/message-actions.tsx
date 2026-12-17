/**
 * Footer icon actions under an assistant message: Copy and Report a problem.
 * Rendered by chat-message.tsx in the reply footer. Copy writes to the clipboard
 * through lib/helpers.ts and confirms with a toast; Report opens the reply bug modal.
 * Each button gets its tooltip and accessible name from IconAction of the top bar.
 */

import { BugIcon } from "@phosphor-icons/react/Bug";
import { CopyIcon } from "@phosphor-icons/react/Copy";
import { Button } from "@wandit/ui/components/button";
import { cn } from "@wandit/ui/lib/utils";
import { toast } from "sonner";

import { useTranslation } from "@/lib/i18n";
import { copyToClipboard } from "../../lib/helpers";
import { IconAction } from "../shell/top-bar";

/** Props of the Copy action, as chat-message.tsx passes them. */
export type MessageActionsProps = {
	/** Text the copy action writes to the clipboard: the text parts of the message. */
	text: string;
};

// Quieter and smaller than the bar buttons: the button sits under the prose and must not compete with it.
const BASE_ACTION_BUTTON_CLASS =
	"size-7 text-night/40 hover:bg-night/[0.05] hover:text-night dark:text-foreground/40 dark:hover:bg-white/[0.06] dark:hover:text-foreground [&_svg:not([class*='size-'])]:size-[15px]";

// The negative start margin puts the Copy icon, not the 28 px button box, on the text edge of the reply.
const COPY_ACTION_BUTTON_CLASS = cn("-ms-1.5", BASE_ACTION_BUTTON_CLASS);

/** One quiet ghost Copy button with its tooltip. The label is also the accessible name. */
export function MessageActions({ text }: MessageActionsProps) {
	const { t } = useTranslation();

	async function copyText() {
		if (await copyToClipboard(text)) toast(t("appBuilder.chat.copied"));
	}

	return (
		<IconAction label={t("appBuilder.chat.copy")}>
			<Button
				variant="ghost"
				size="icon-sm"
				className={COPY_ACTION_BUTTON_CLASS}
				onClick={() => void copyText()}
			>
				<CopyIcon weight="bold" aria-hidden />
			</Button>
		</IconAction>
	);
}

/** Props of the per-reply Report a problem icon button. */
export type ReportProblemActionProps = {
	/** Opens the report dialog scoped to this assistant message. */
	onReport: () => void;
};

/** Quiet trailing ghost bug button under an assistant reply to report a problem. */
export function ReportProblemAction({ onReport }: ReportProblemActionProps) {
	const { t } = useTranslation();

	return (
		<span className="ms-auto">
			<IconAction label={t("common.feedback.replyReport.open")}>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					className={cn("-me-1.5", BASE_ACTION_BUTTON_CLASS)}
					onClick={onReport}
				>
					<BugIcon weight="bold" aria-hidden />
				</Button>
			</IconAction>
		</span>
	);
}
