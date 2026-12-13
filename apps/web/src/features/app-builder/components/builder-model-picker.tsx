/**
 * The dashboard and the project composer use this menu to select a model tier.
 * The slider and the tier buttons use the same price ratios from helpers.ts.
 * ModelLockChip reuses the trigger, header and mode controls after the first message.
 */

import type { Icon } from "@phosphor-icons/react";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/ArrowCounterClockwise";
import { CaretDownIcon } from "@phosphor-icons/react/CaretDown";
import { GaugeIcon } from "@phosphor-icons/react/Gauge";
import { LightningIcon } from "@phosphor-icons/react/Lightning";
import type { BuilderThinking } from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
	PopoverTrigger,
} from "@wandit/ui/components/popover";
import { Slider } from "@wandit/ui/components/slider";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";
import {
	type AnimationPlaybackControls,
	animate as animateValue,
	useReducedMotion,
} from "motion/react";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";

import { Spark } from "@/components/logo";
import { formatNumber, useTranslation } from "@/lib/i18n";
import { getModelLabel } from "@/lib/model-labels";
import {
	type BuilderTier,
	type BuilderTierId,
	builderTierOf,
	fastModelOf,
	hasThinkingControl,
	typicalTurnCostRatio,
	visibleBuilderTiers,
} from "../lib/helpers";
import type { BuilderModelPick } from "../lib/use-builder-model-pick";
import { ModeSwitchRow } from "./mode-switch-row";
import { NuclearLaunchDialog } from "./nuclear-launch-dialog";
import { ThinkingLevelRow, ThinkingMark } from "./thinking-level-row";

/** Props of the model menu. The caller wraps it in a TooltipProvider. */
export type BuilderModelPickerProps = {
	/** The menu state from useBuilderModelPick. Nothing renders while `pick.models` is undefined, or when no tier model is listed. */
	pick: BuilderModelPick;
	/** True while the prompt box cannot send, for example during a send. */
	disabled?: boolean;
	/** `md` is 36 px high, for the dashboard hero box. `sm` is 32 px, for the builder composer. */
	size?: "sm" | "md";
};

/** Both menus stay inside the viewport when a phone keyboard reduces the available height. */
export const MODEL_MENU_CLASS =
	"scroll-warm max-h-(--radix-popover-content-available-height) w-[min(24rem,var(--radix-popover-trigger-width))] max-w-[calc(100vw-24px)] overflow-x-hidden overflow-y-auto overscroll-contain rounded-[18px] p-0";

/** Both states open a menu. A lock replaces the gauge when the user can only change modes. */
export function ModelTrigger({
	icon: TierIcon,
	title,
	label,
	isFast,
	thinking,
	disabled,
	size = "sm",
}: {
	icon: Icon;
	/** The localized tier name. The provider model id stays private. */
	title: string;
	/** The accessible name includes active modes and the lock state. */
	label: string;
	isFast: boolean;
	/** Only a non-default level needs a mark next to the tier. */
	thinking?: Exclude<BuilderThinking, "balanced">;
	disabled?: boolean;
	/** The dashboard uses the taller trigger. */
	size?: BuilderModelPickerProps["size"];
}) {
	return (
		<>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={disabled}
					aria-label={label}
					className={cn(
						"group/trigger min-w-0 shrink gap-1.5 rounded-full border-transparent bg-night font-grotesk font-semibold text-paper shadow-key hover:bg-night/90 hover:text-paper aria-expanded:ring-2 aria-expanded:ring-spark/70 dark:border-white/10 dark:bg-white/10 dark:hover:bg-white/15",
						size === "md"
							? "h-9 text-[13.5px] has-[>svg]:px-3"
							: "h-8 @max-[310px]:gap-0.5 gap-1 @max-[310px]:text-xs text-[13px] @max-[310px]:has-[>svg]:px-1.5 has-[>svg]:px-2",
					)}
				>
					<TierIcon
						weight="duotone"
						className="@max-[310px]:size-3.5 size-4 text-spark"
						aria-hidden
					/>
					<span className="min-w-0 truncate" title={title}>
						{title}
					</span>
					{isFast ? (
						<LightningIcon
							weight="fill"
							className="size-3.5 text-spark"
							aria-hidden
						/>
					) : null}
					{thinking ? <ThinkingMark level={thinking} /> : null}
					<CaretDownIcon
						weight="bold"
						className="@max-[352px]:hidden size-3 text-paper/75 transition-transform group-aria-expanded/trigger:rotate-180 motion-reduce:transition-none"
						aria-hidden
					/>
				</Button>
			</PopoverTrigger>
			{/* Radix registers the last anchor. Place this after the trigger to keep the draft visible. */}
			{size === "sm" ? (
				<PopoverAnchor
					aria-hidden
					className="pointer-events-none absolute inset-0"
				/>
			) : null}
		</>
	);
}

/** The header shows the tier explanation without a hover. The reset action only applies to an unlocked tier. */
export function ModelMenuHeader({
	title,
	hint,
	children,
}: {
	title: string;
	/** The selected tier description or the reason for a lock. */
	hint: string;
	/** Optional reset control. */
	children?: ReactNode;
}) {
	return (
		<div className="relative isolate overflow-hidden bg-night px-4 py-3.5 text-paper">
			<Spark className="pointer-events-none absolute -end-8 -top-10 -z-10 size-40 -rotate-12 fill-none stroke-spark/15 [stroke-width:1.5px] [&_path]:[vector-effect:non-scaling-stroke]" />
			<div className="flex min-h-7 items-center gap-2">
				<Spark className="size-4.5 text-spark" />
				<h3 className="flex-1 font-bold font-grotesk text-lg leading-tight tracking-tight rtl:tracking-normal">
					{title}
				</h3>
				{children}
			</div>
			<p className="mt-1.5 min-h-[2lh] text-pretty font-sans text-[13px] text-paper/80 leading-snug">
				{hint}
			</p>
		</div>
	);
}

// Radix keeps the entire thumb inside the track. Offset the endpoints by half the thumb width.
const THUMB_SIZE_PX = 20;

// Slider steps between two tiers while the user drags, so the thumb glides. A release snaps to the nearest tier.
const DRAG_STEPS_PER_TIER = 100;

// The snap after a release or a stop click. A stiff spring with high damping lands without a bounce.
const SNAP_SPRING = { type: "spring", stiffness: 420, damping: 36 } as const;

// The marks behind the slider align with the tier names. Radix supplies the thumb and the drag target.
const SLIDER_CLASS =
	"h-8 [&_[data-slot=slider-range]]:bg-transparent [&_[data-slot=slider-thumb]]:size-5 [&_[data-slot=slider-thumb]]:border-[3px] [&_[data-slot=slider-thumb]]:border-night [&_[data-slot=slider-thumb]]:bg-spark [&_[data-slot=slider-thumb]]:shadow-raised [&_[data-slot=slider-track]]:bg-transparent dark:[&_[data-slot=slider-thumb]]:border-paper";

// The keys that move the slider by one tier. Radix would move it by one drag step.
const TIER_KEY_DELTA: Partial<Record<string, number>> = {
	ArrowLeft: -1,
	ArrowDown: -1,
	PageDown: -1,
	ArrowRight: 1,
	ArrowUp: 1,
	PageUp: 1,
};

/**
 * A chip that opens the tier card. The slider picks the tier model. The
 * Fast switch picks its Fast row when the server lists one. A pick
 * applies from the next send.
 */
export function BuilderModelPicker({
	pick,
	disabled = false,
	size = "sm",
}: BuilderModelPickerProps) {
	const { t, locale } = useTranslation();
	const cardRef = useRef<HTMLDivElement>(null);
	const isReducedMotion = useReducedMotion() === true;
	// Thumb position in tier units (1.5 is halfway from High to Max) while it glides or snaps. Null rests on the picked tier.
	const [glideValue, setGlideValue] = useState<number | null>(null);
	const snapRef = useRef<AnimationPlaybackControls | null>(null);
	// A conversation change can unmount the picker during a snap.
	useEffect(() => () => snapRef.current?.stop(), []);
	// Model id of a Nuclear pick that waits for the dialog answer. Null when no dialog is open.
	const [pendingNuclearModelId, setPendingNuclearModelId] = useState<
		string | null
	>(null);
	const models = pick.models;
	if (models === undefined) return null;
	const tiers = visibleBuilderTiers(models);
	const tier =
		pick.modelId === undefined
			? undefined
			: builderTierOf(models, pick.modelId);
	if (tier === undefined) return null;
	const baseTier = tiers[0] ?? tier;
	const tierIndex = tiers.indexOf(tier);
	// One listed tier still needs a track of length 1: Radix divides by max - min.
	const lastIndex = Math.max(tiers.length - 1, 1);
	const nuclearIndex = tiers.findIndex((stop) => stop.id === "nuclear");
	const nuclearModelId = tiers[nuclearIndex]?.modelId ?? tier.modelId;
	// While the dialog is open, the thumb rests on Nuclear, the stop the user picked.
	const restingIndex =
		pendingNuclearModelId === null ? tierIndex : nuclearIndex;
	const position = glideValue ?? restingIndex;
	const fraction = position / lastIndex;
	// Show the nearest tier while the user drags. Only a release selects it.
	const shownTier = tiers[Math.round(position)] ?? tier;
	const shownIndex = tiers.indexOf(shownTier);
	const fastModel = fastModelOf(models, tier.modelId);
	const isFast = fastModel !== undefined && pick.modelId === fastModel.modelId;
	const tierName = (id: BuilderTierId) =>
		t(`appBuilder.chat.model.tiers.${id}.name`);
	const tierHint = t(`appBuilder.chat.model.tiers.${shownTier.id}.hint`);
	const hasThinking = hasThinkingControl(models, pick.modelId);
	// The chip marks a level other than Balanced, only where the control applies it.
	const markedThinking =
		hasThinking && pick.thinking !== "balanced" ? pick.thinking : undefined;
	// Product rule: users never see a model name. The label says the tier and, for a screen reader, Fast mode and the thinking level.
	const tierChipLabel = t(
		isFast ? "appBuilder.chat.model.chipFast" : "appBuilder.chat.model.chip",
		{ tier: tierName(tier.id) },
	);
	const chipLabel =
		markedThinking === undefined
			? tierChipLabel
			: t("appBuilder.chat.model.thinking.chipLabel", {
					label: tierChipLabel,
					level: t(`appBuilder.chat.model.thinking.${markedThinking}.name`),
				});
	const resetLabel = t("appBuilder.chat.model.reset", {
		tier: tierName(baseTier.id),
	});
	// Each label owns one equal column. The first and last column centers define the track.
	const halfColumn = `${50 / tiers.length}%`;
	const railInset = `calc(${halfColumn} - ${THUMB_SIZE_PX / 2}px)`;
	// Product rule: each stop shows its cost against the base tier. With Fast on, a stop with a Fast row shows the Fast cost.
	const costRatioTexts = tiers.map((stop) => {
		const stopModelId = isFast
			? (fastModelOf(models, stop.modelId)?.modelId ?? stop.modelId)
			: stop.modelId;
		const ratio = typicalTurnCostRatio(models, stopModelId, baseTier.modelId);
		return ratio === undefined
			? undefined
			: t("appBuilder.chat.model.costRatio", {
					ratio: formatNumber(ratio, locale),
				});
	});
	const shownCostRatioText = costRatioTexts[shownIndex];
	const costCaption = t("appBuilder.chat.model.costRatioCaption", {
		tier: tierName(baseTier.id),
	});

	// Glides the thumb from `from` to the tier `toIndex`. Reduced motion jumps at once.
	const snapTo = (from: number, toIndex: number) => {
		snapRef.current?.stop();
		if (isReducedMotion || from === toIndex) {
			setGlideValue(null);
			return;
		}
		snapRef.current = animateValue(from, toIndex, {
			...SNAP_SPRING,
			onUpdate: setGlideValue,
			onComplete: () => setGlideValue(null),
		});
	};

	const pickTier = (next: BuilderTier) => {
		if (next === tier) return;
		// Product rule: Fast mode stays on across a tier switch when the new tier has a Fast row.
		const nextFastModel = isFast
			? fastModelOf(models, next.modelId)
			: undefined;
		const nextModelId = nextFastModel?.modelId ?? next.modelId;
		// Product rule: Nuclear uses limits the fastest, so a switch to it waits for the dialog answer.
		if (next.id === "nuclear") {
			setPendingNuclearModelId(nextModelId);
			return;
		}
		pick.setModelId(nextModelId);
	};

	const confirmNuclear = () => {
		if (pendingNuclearModelId !== null) pick.setModelId(pendingNuclearModelId);
		setPendingNuclearModelId(null);
	};

	// The thumb glides back from Nuclear to the tier the user keeps.
	const cancelNuclear = () => {
		setPendingNuclearModelId(null);
		snapTo(nuclearIndex, tierIndex);
	};

	// Picks the tier `index` and glides the thumb there from `from`, in tier units.
	const moveToTier = (index: number, from: number) => {
		const next = tiers[index];
		if (next === undefined) return;
		pickTier(next);
		snapTo(from, index);
	};

	const moveByKey = (event: KeyboardEvent<HTMLSpanElement>) => {
		const delta = TIER_KEY_DELTA[event.key];
		if (delta === undefined) return;
		// preventDefault skips the Radix key handler, which moves one drag step, not one tier.
		event.preventDefault();
		const index = Math.min(Math.max(tierIndex + delta, 0), tiers.length - 1);
		moveToTier(index, position);
	};

	return (
		<Popover>
			<ModelTrigger
				icon={GaugeIcon}
				title={tierName(tier.id)}
				label={chipLabel}
				isFast={isFast}
				thinking={markedThinking}
				disabled={disabled}
				size={size}
			/>
			<PopoverContent
				ref={cardRef}
				side={size === "sm" ? "top" : "bottom"}
				collisionPadding={12}
				className={cn(MODEL_MENU_CLASS, size === "md" && "w-[360px]")}
				aria-label={tierChipLabel}
				onOpenAutoFocus={(event) => {
					// A single tier disables the slider. Let Radix find the next available control.
					const slider = cardRef.current?.querySelector<HTMLElement>(
						'[role="slider"]:not([data-disabled])',
					);
					if (!slider) return;
					event.preventDefault();
					slider.focus();
				}}
			>
				<ModelMenuHeader
					title={t("appBuilder.chat.model.chip", {
						tier: tierName(shownTier.id),
					})}
					hint={tierHint}
				>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={resetLabel}
								disabled={tier === baseTier && !isFast}
								onClick={() => {
									pick.setModelId(baseTier.modelId);
									snapTo(position, 0);
								}}
								className="size-7 rounded-xl bg-white/10 text-paper hover:bg-white/20 hover:text-paper focus-visible:ring-spark dark:hover:bg-white/20"
							>
								<ArrowCounterClockwiseIcon
									weight="bold"
									className="size-4"
									aria-hidden
								/>
							</Button>
						</TooltipTrigger>
						<TooltipContent side="top">{resetLabel}</TooltipContent>
					</Tooltip>
				</ModelMenuHeader>
				<div className="px-3.5 pb-3.5">
					{/* Product rule: only a local developer can see the model id. */}
					{import.meta.env.DEV ? (
						<p className="mt-2 truncate text-center font-mono text-muted-foreground text-xs">
							{getModelLabel(shownTier.modelId)}
						</p>
					) : null}
					{/* The slider and its labels keep the same left-to-right order in every locale. */}
					<div dir="ltr" className="relative pt-2">
						<div
							aria-hidden
							className="pointer-events-none absolute top-6 h-1 -translate-y-1/2 rounded-full bg-input"
							style={{ insetInline: halfColumn }}
						>
							<div
								className="size-full origin-left rounded-full bg-ember dark:bg-spark"
								style={{ transform: `scaleX(${fraction})` }}
							/>
						</div>
						<div
							aria-hidden
							className="pointer-events-none absolute inset-x-0 top-2 flex h-8 items-center"
						>
							{tiers.map((stop, index) => (
								<div key={stop.id} className="flex flex-1 justify-center">
									<span
										className={cn(
											"size-2.5 rounded-full border-2 border-popover",
											index < shownIndex
												? "bg-ember dark:bg-spark"
												: "bg-muted-foreground",
										)}
									/>
								</div>
							))}
						</div>
						<div style={{ marginInline: railInset }}>
							<Slider
								dir="ltr"
								min={0}
								max={lastIndex * DRAG_STEPS_PER_TIER}
								step={1}
								value={[Math.round(position * DRAG_STEPS_PER_TIER)]}
								disabled={tiers.length < 2}
								onValueChange={([step]) => {
									if (step === undefined) return;
									snapRef.current?.stop();
									setGlideValue(step / DRAG_STEPS_PER_TIER);
								}}
								onValueCommit={([step]) => {
									if (step === undefined) return;
									const from = step / DRAG_STEPS_PER_TIER;
									moveToTier(Math.round(from), from);
								}}
								onKeyDown={moveByKey}
								aria-label={tierChipLabel}
								aria-valuetext={
									shownCostRatioText === undefined
										? tierName(shownTier.id)
										: `${tierName(shownTier.id)}, ${shownCostRatioText}`
								}
								className={SLIDER_CLASS}
							/>
						</div>
						<div className="flex">
							{tiers.map((stop, index) => (
								// The slider owns the keyboard. Each label gives touch users a larger target.
								<button
									key={stop.id}
									type="button"
									tabIndex={-1}
									aria-pressed={stop === tier}
									onClick={() => moveToTier(index, position)}
									className={cn(
										"flex min-w-0 flex-1 flex-col items-center rounded-xl py-1.5 font-grotesk font-semibold text-[13px] leading-tight transition-colors",
										stop === shownTier
											? "bg-spark/20 text-popover-foreground dark:bg-spark/15 dark:text-spark"
											: "text-muted-foreground hover:bg-muted hover:text-popover-foreground",
									)}
								>
									<span>{tierName(stop.id)}</span>
									{costRatioTexts[index] === undefined ? null : (
										<span className="mt-0.5 font-medium text-[11px] tabular-nums">
											{costRatioTexts[index]}
										</span>
									)}
								</button>
							))}
						</div>
					</div>
					{costRatioTexts.some((text) => text !== undefined) ? (
						<p className="mt-2 text-center text-muted-foreground text-xs leading-snug">
							{costCaption}
						</p>
					) : null}
					<ModeSwitchRow
						icon={LightningIcon}
						title={t("appBuilder.chat.model.fast")}
						hint={t("appBuilder.chat.model.fastWarning")}
						checked={isFast}
						unavailableHint={
							fastModel === undefined
								? t("appBuilder.chat.model.fastUnavailable", {
										tier: tierName(tier.id),
									})
								: undefined
						}
						onCheckedChange={(nextFast) => {
							// Only listed Fast rows can accept a message.
							if (!fastModel) return;
							pick.setModelId(nextFast ? fastModel.modelId : tier.modelId);
						}}
					/>
					<ThinkingLevelRow
						level={hasThinking ? pick.thinking : "balanced"}
						onLevelChange={pick.setThinking}
						unavailableHint={
							hasThinking
								? undefined
								: t("appBuilder.chat.model.thinking.unavailable", {
										tier: tierName(tier.id),
									})
						}
					/>
				</div>
				{/* Inside the card, so the popover counts the dialog as its own layer and stays open. */}
				<NuclearLaunchDialog
					open={pendingNuclearModelId !== null}
					// The pending id is the Nuclear model or its Fast row, so any other id means Fast.
					isFast={
						pendingNuclearModelId !== null &&
						pendingNuclearModelId !== nuclearModelId
					}
					costRatio={costRatioTexts[nuclearIndex]}
					costCaption={costCaption}
					onConfirm={confirmNuclear}
					onCancel={cancelNuclear}
				/>
			</PopoverContent>
		</Popover>
	);
}
