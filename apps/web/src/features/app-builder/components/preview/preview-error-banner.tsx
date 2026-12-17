/**
 * The "Try to fix" error banner under the bar of both previews. WebPreview and
 * PhonePreview render it with the errors of usePreviewRuntimeErrors, after the
 * turn ends. Its button sends one chat message that tryToFixMessage builds.
 */

import { WarningIcon } from "@phosphor-icons/react/Warning";
import { Button } from "@wandit/ui/components/button";

import { useTranslation } from "@/lib/i18n";
import {
	type PreviewRuntimeError,
	tryToFixMessage,
} from "../../lib/use-preview-runtime-errors";

/** Props of the error banner. Both previews pass the state of usePreviewRuntimeErrors. */
export type PreviewErrorBannerProps = {
	/** The kept errors, oldest first, from usePreviewRuntimeErrors. The first one shows. An empty list renders nothing. */
	errors: PreviewRuntimeError[];
	/** New errors since the last clear. Above 1, the banner shows the count. */
	count: number;
	/** False while a turn runs or the chat loads. Then "Try to fix" is disabled. */
	canStartTurn: boolean;
	/** Sends the "Try to fix" text as one chat message. */
	onTryToFix: (message: string) => void;
};

/** A narrow preview keeps the message width and places the action below it. */
export function PreviewErrorBanner({
	errors,
	count,
	canStartTurn,
	onTryToFix,
}: PreviewErrorBannerProps) {
	const { t } = useTranslation();
	const firstError = errors[0];
	if (firstError === undefined) {
		return null;
	}
	return (
		<div
			role="alert"
			className="grid shrink-0 @min-[480px]:grid-cols-[auto_minmax(0,1fr)_auto] grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-destructive/15 border-b bg-destructive/5 px-4 py-2.5"
		>
			<WarningIcon
				aria-hidden
				weight="duotone"
				className="size-4.5 text-destructive"
			/>
			<div>
				<p className="flex flex-wrap items-baseline gap-x-2 font-medium text-[13px] text-foreground">
					{t("appBuilder.preview.errors.title")}
					{count > 1 ? (
						<span className="text-destructive text-xs">
							{t("appBuilder.preview.errors.count", { count })}
						</span>
					) : null}
				</p>
				<p
					dir="auto"
					className="truncate text-muted-foreground text-xs"
					title={firstError.message}
				>
					{firstError.message}
				</p>
			</div>
			<Button
				size="sm"
				className="@max-[480px]:col-start-2 justify-self-start bg-foreground text-[13px] text-background shadow-key hover:bg-foreground/90"
				disabled={!canStartTurn}
				onClick={() =>
					onTryToFix(
						tryToFixMessage(t("appBuilder.preview.errors.fixPrompt"), errors),
					)
				}
			>
				{t("appBuilder.preview.errors.tryToFix")}
			</Button>
		</div>
	);
}
