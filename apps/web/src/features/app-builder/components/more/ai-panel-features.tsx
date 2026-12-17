/**
 * AiPanel shows these feature requests in Overview and Features.
 * Each button adds a draft to chat. The model dialog reads the gateway catalog.
 */
import { ChatCircleDotsIcon } from "@phosphor-icons/react/ChatCircleDots";
import { EyeIcon } from "@phosphor-icons/react/Eye";
import { FilmSlateIcon } from "@phosphor-icons/react/FilmSlate";
import { ImageIcon } from "@phosphor-icons/react/Image";
import { MicrophoneIcon } from "@phosphor-icons/react/Microphone";
import { PlusIcon } from "@phosphor-icons/react/Plus";
import { SpeakerHighIcon } from "@phosphor-icons/react/SpeakerHigh";
import { type AppAiStatus, isStandardModel } from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@wandit/ui/components/dialog";
import { Input } from "@wandit/ui/components/input";
import { cn } from "@wandit/ui/lib/utils";
import { useState } from "react";
import { useTranslation } from "@/lib/i18n";
import { AI_MODELS, modelGroups } from "./ai-panel-catalog";
import {
	PANEL_CARD_CLASS,
	PANEL_CARD_ROW_CLASS,
	PANEL_CARD_TITLE_CLASS,
	PANEL_HINT_CLASS,
	PANEL_INPUT_CLASS,
	PANEL_SECONDARY_BUTTON_CLASS,
	PanelChip,
} from "./panel-shell";

const FEATURES = [
	{
		kind: "assistant",
		icon: ChatCircleDotsIcon,
		unit: "usage",
		suggested: true,
	},
	{ kind: "images", icon: ImageIcon, unit: "image", suggested: true },
	{ kind: "photos", icon: EyeIcon, unit: "usage", suggested: false },
	{ kind: "videos", icon: FilmSlateIcon, unit: "video", suggested: true },
	{ kind: "speech", icon: SpeakerHighIcon, unit: "text", suggested: false },
	{ kind: "audio", icon: MicrophoneIcon, unit: "audio", suggested: false },
] as const;

/** Overview uses three compact rows. Features shows the full grid with billing units. */
export function AiFeatures({
	onInsertDraft,
	onBrowse,
}: {
	/** Opens the chat for review without sending a turn. */
	onInsertDraft: (text: string) => void;
	/** Only Overview has a shortcut to the full list. */
	onBrowse?: () => void;
}) {
	const { t } = useTranslation();
	const cards = FEATURES.map(({ kind, icon: Icon, unit, suggested }) => {
		if (onBrowse && !suggested) return null;
		const title = t(`appBuilder.ai.features.${kind}.title`);
		const add = (
			<Button
				size="sm"
				variant="outline"
				className={PANEL_SECONDARY_BUTTON_CLASS}
				aria-label={t("appBuilder.ai.addNamed", { feature: title })}
				onClick={() =>
					onInsertDraft(t(`appBuilder.ai.features.${kind}.prompt`))
				}
			>
				<PlusIcon aria-hidden weight="bold" />
				{t("appBuilder.ai.add")}
			</Button>
		);
		return (
			<article
				key={kind}
				className={cn(
					"flex gap-4",
					onBrowse
						? cn(PANEL_CARD_ROW_CLASS, "flex-wrap items-center pt-4")
						: cn(PANEL_CARD_CLASS, "flex-col justify-between p-5"),
				)}
			>
				<div
					className={cn(
						"flex min-w-0 items-start gap-3",
						onBrowse && "flex-[1_1_13rem]",
					)}
				>
					<span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-ember-text">
						<Icon aria-hidden className="size-5" weight="duotone" />
					</span>
					<div className="min-w-0 [overflow-wrap:anywhere]">
						<h3 className={PANEL_CARD_TITLE_CLASS}>{title}</h3>
						<p className={cn(PANEL_HINT_CLASS, "mt-1 leading-relaxed")}>
							{t(`appBuilder.ai.features.${kind}.description`)}
						</p>
					</div>
				</div>
				{onBrowse ? (
					add
				) : (
					<div className="flex flex-wrap items-center justify-between gap-3">
						<span className={cn(PANEL_HINT_CLASS, "text-xs")}>
							{t(`appBuilder.ai.billing.${unit}`)}
						</span>
						{add}
					</div>
				)}
			</article>
		);
	});
	if (!onBrowse)
		return (
			<div className="grid @min-[580px]/more:grid-cols-2 grid-cols-1 gap-4">
				{cards}
			</div>
		);
	return (
		<section className={cn(PANEL_CARD_CLASS, "flex flex-col gap-4 p-5")}>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h2 className={PANEL_CARD_TITLE_CLASS}>
					{t("appBuilder.ai.suggested")}
				</h2>
				<Button
					size="sm"
					variant="outline"
					className={PANEL_SECONDARY_BUTTON_CLASS}
					onClick={onBrowse}
				>
					{t("appBuilder.ai.browseAll")}
				</Button>
			</div>
			{cards}
		</section>
	);
}

/** The catalog is read-only. The builder picks the model for each feature. */
export function AiModelBrowser({ status }: { status: AppAiStatus }) {
	const { t, dir } = useTranslation();
	const [search, setSearch] = useState("");
	const [category, setCategory] = useState("all");
	const groups = modelGroups(status);
	const query = search.trim().toLowerCase();
	const results = groups.flatMap(({ kind, models, defaultModel }) => {
		if (category !== "all" && category !== kind) return [];
		const matches = models.filter((id) => {
			const { label, provider } = AI_MODELS[id];
			return `${label} ${provider}`.toLowerCase().includes(query);
		});
		if (!matches.length) return [];
		return (
			<section key={kind}>
				<h3 className={cn(PANEL_CARD_TITLE_CLASS, "mb-1")}>
					{t(`appBuilder.ai.modelGroups.${kind}`)}
				</h3>
				<ul className="divide-y">
					{matches.map((id) => {
						const { label, provider, summaryKey } = AI_MODELS[id];
						// The project payer must unlock models outside the standard list.
						const locked = !status.isPaidOwner && !isStandardModel(id);
						return (
							<li key={id} className="space-y-1 py-3">
								<div className="flex flex-wrap items-center gap-2">
									<span dir="ltr" className="font-grotesk font-medium text-sm">
										{label}
									</span>
									<PanelChip>
										<span dir="ltr">{provider}</span>
									</PanelChip>
									{id === defaultModel ? (
										<PanelChip tone="ember">
											{t("appBuilder.ai.defaultModel")}
										</PanelChip>
									) : null}
									{locked ? (
										<PanelChip tone="warning">
											{t("appBuilder.ai.topUp")}
										</PanelChip>
									) : null}
								</div>
								<p className={PANEL_HINT_CLASS}>{t(summaryKey)}</p>
							</li>
						);
					})}
				</ul>
			</section>
		);
	});
	return (
		<section
			className={cn(
				PANEL_CARD_CLASS,
				"flex flex-wrap items-center justify-between gap-3 p-5",
			)}
		>
			<div>
				<h2 className={PANEL_CARD_TITLE_CLASS}>{t("appBuilder.ai.models")}</h2>
				<p className={PANEL_HINT_CLASS}>{t("appBuilder.ai.modelsHint")}</p>
			</div>
			<Dialog
				onOpenChange={(open) => {
					if (open) {
						setSearch("");
						setCategory("all");
					}
				}}
			>
				<DialogTrigger asChild>
					<Button variant="outline" className={PANEL_SECONDARY_BUTTON_CLASS}>
						{t("appBuilder.ai.browseModels")}
					</Button>
				</DialogTrigger>
				<DialogContent
					dir={dir}
					closeLabel={t("common.close")}
					className="flex max-h-[90dvh] flex-col overflow-y-auto rounded-xl p-5 sm:max-w-xl"
				>
					<DialogHeader className="pe-6 text-start">
						<DialogTitle>{t("appBuilder.ai.models")}</DialogTitle>
						<DialogDescription>
							{t("appBuilder.ai.modelsHint")}
						</DialogDescription>
					</DialogHeader>
					{!status.isPaidOwner ? (
						<p className="rounded-lg bg-spark/15 px-3 py-2 text-sm">
							{t("appBuilder.ai.standard")}
						</p>
					) : null}
					<Input
						type="search"
						className={cn(PANEL_INPUT_CLASS, "shrink-0")}
						placeholder={t("appBuilder.ai.search")}
						aria-label={t("appBuilder.ai.search")}
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
					<div className="flex flex-wrap gap-1.5">
						{(["all", ...groups.map((group) => group.kind)] as const).map(
							(kind) => (
								<button
									type="button"
									key={kind}
									onClick={() => setCategory(kind)}
									aria-pressed={category === kind}
									className="rounded-full border px-3 py-1 font-grotesk text-[13px] hover:bg-muted aria-pressed:bg-foreground aria-pressed:text-background"
								>
									{t(`appBuilder.ai.modelGroups.${kind}`)}
								</button>
							),
						)}
					</div>
					<div className="scroll-warm min-h-28 space-y-4 overflow-y-auto pe-2">
						{results.length ? (
							results
						) : (
							<p
								role="status"
								className={cn(PANEL_HINT_CLASS, "py-8 text-center")}
							>
								{t("appBuilder.ai.noMatches")}
							</p>
						)}
					</div>
				</DialogContent>
			</Dialog>
		</section>
	);
}
