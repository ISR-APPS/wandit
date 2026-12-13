/**
 * BuilderModelPicker asks for confirmation before it changes to the Nuclear tier.
 * The dialog uses the same cost estimate as the tier selector and the landing page button.
 */

import { LightningIcon } from "@phosphor-icons/react/Lightning";
import { RadioactiveIcon } from "@phosphor-icons/react/Radioactive";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@wandit/ui/components/dialog";

import { Spark } from "@/components/logo";
import { KeycapButton } from "@/features/landing";
import { useTranslation } from "@/lib/i18n";

/** The picker keeps the proposed model separate from the active one until confirmation. */
export type NuclearLaunchDialogProps = {
	open: boolean;
	/** True when the proposed Nuclear model also uses Fast mode. */
	isFast: boolean;
	/** Formatted ratio on the Nuclear stop. The picker omits it when the base price is unavailable. */
	costRatio?: string;
	/** The localized comparison names the lowest available tier. */
	costCaption: string;
	onConfirm: () => void;
	/** Escape and a click on the overlay also keep the previous tier. */
	onCancel: () => void;
};

/** Cancel receives focus first so an extra Enter cannot approve the higher cost. */
export function NuclearLaunchDialog({
	open,
	isFast,
	costRatio,
	costCaption,
	onConfirm,
	onCancel,
}: NuclearLaunchDialogProps) {
	const { t } = useTranslation();
	return (
		<Dialog
			open={open}
			onOpenChange={(isOpen) => {
				if (!isOpen) onCancel();
			}}
		>
			<DialogContent
				showCloseButton={false}
				overlayClassName="bg-night/50 backdrop-blur-sm"
				className="scroll-warm max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto rounded-[20px] bg-popover p-0 text-popover-foreground shadow-menu sm:max-w-sm"
			>
				<div className="relative isolate flex items-center gap-3 overflow-hidden bg-night px-5 py-5 text-paper">
					<Spark className="pointer-events-none absolute -end-6 -z-10 size-36 -rotate-12 fill-none stroke-spark/20 [stroke-width:1.5px] [&_path]:[vector-effect:non-scaling-stroke]" />
					<span className="grid size-10 shrink-0 place-items-center rounded-xl bg-spark text-night">
						<RadioactiveIcon weight="fill" className="size-6" aria-hidden />
					</span>
					<DialogTitle className="font-bold font-grotesk text-xl tracking-tight rtl:tracking-normal">
						{t("appBuilder.chat.model.nuclearDialog.title")}
					</DialogTitle>
				</div>
				<div className="flex flex-col gap-4 p-5">
					<DialogDescription asChild>
						<div className="flex flex-col gap-3 font-sans text-ink-soft text-sm leading-relaxed">
							<p>{t("appBuilder.chat.model.nuclearDialog.body")}</p>
							{/* A Fast selection adds a second cost warning before the user confirms. */}
							{isFast ? (
								<p className="flex items-start gap-2 font-medium text-[13px] text-ember-text leading-snug">
									<LightningIcon
										weight="fill"
										className="mt-px size-4 shrink-0"
										aria-hidden
									/>
									{t("appBuilder.chat.model.nuclearDialog.fastBody")}
								</p>
							) : null}
							{/* The ratio includes Fast mode when it applies to the proposed tier. */}
							{costRatio ? (
								<p className="flex items-center gap-3 rounded-xl bg-muted px-3 py-2.5 text-muted-foreground text-xs leading-snug">
									<span
										dir="ltr"
										className="shrink-0 font-bold font-grotesk text-ember-text text-lg tabular-nums"
									>
										{costRatio}
									</span>
									{costCaption}
								</p>
							) : null}
						</div>
					</DialogDescription>
					<div className="flex flex-col-reverse gap-3 pb-1 sm:flex-row sm:items-center sm:justify-end">
						<Button
							type="button"
							variant="ghost"
							onClick={onCancel}
							className="font-grotesk text-muted-foreground"
						>
							{t("appBuilder.chat.model.nuclearDialog.cancel")}
						</Button>
						<KeycapButton
							type="button"
							size="md"
							onClick={onConfirm}
							className="text-sm focus-visible:outline-night dark:focus-visible:outline-white"
						>
							{t("appBuilder.chat.model.nuclearDialog.confirm")}
						</KeycapButton>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
