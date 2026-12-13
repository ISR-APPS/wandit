/**
 * Composer shows this menu after the first turn locks the model tier.
 * ModelTrigger and ModelMenuHeader keep the tier visible while Fast and Thinking remain adjustable.
 * The project page supplies the lock and the action to start another conversation.
 */

import { LightningIcon } from "@phosphor-icons/react/Lightning";
import { LockSimpleIcon } from "@phosphor-icons/react/LockSimple";
import { NotePencilIcon } from "@phosphor-icons/react/NotePencil";
import { Button } from "@wandit/ui/components/button";
import {
	Popover,
	PopoverClose,
	PopoverContent,
} from "@wandit/ui/components/popover";

import { useTranslation } from "@/lib/i18n";
import {
	builderTierOf,
	fastModelOf,
	hasThinkingControl,
} from "../../lib/helpers";
import type { BuilderModelPick } from "../../lib/use-builder-model-pick";
import {
	MODEL_MENU_CLASS,
	ModelMenuHeader,
	ModelTrigger,
} from "../builder-model-picker";
import { ModeSwitchRow } from "../mode-switch-row";
import { ThinkingLevelRow } from "../thinking-level-row";

/** The locked model of the open conversation. The page makes it (lockedTurnModelOf) and passes it through the chat pane and the composer. */
export type ModelLock = {
	/** Model id the next send carries: the tier model, or its Fast row while Fast mode is on. The user never sees it. */
	modelId: string;
	/** True while a question or approval card waits. The API then refuses a Fast change, so the Fast row is off. */
	isFastBlocked: boolean;
	/** Turns Fast mode on or off for the next sends of this conversation. The tier stays. */
	onFastChange: (isFast: boolean) => void;
};

/** Props of the lock chip. composer.tsx passes them from the chat pane. */
export type ModelLockChipProps = {
	/** The model pick of the composer. The chip reads its models and its thinking pick. Nothing renders while `pick.models` is undefined. */
	pick: BuilderModelPick;
	lock: ModelLock;
	/** Creates an empty conversation and opens it, from the page. Absent for a project viewer: the note then has no button. */
	onCreateChat?: () => void;
};

/**
 * The lock replaces the gauge after the first message.
 * It stays enabled while a turn runs: a Fast or thinking change applies
 * from the next send.
 */
export function ModelLockChip({
	pick,
	lock,
	onCreateChat,
}: ModelLockChipProps) {
	const { t } = useTranslation();
	const models = pick.models;
	if (models === undefined) return null;
	const tier = builderTierOf(models, lock.modelId);
	// builderTierOf maps a Fast row to its tier, so an id other than the tier model is the Fast row.
	const isFast = tier !== undefined && lock.modelId !== tier.modelId;
	// A lock on a Fast row that the list no longer has stays switchable, so the user can turn it off.
	const canSwitchFast =
		isFast ||
		(tier !== undefined && fastModelOf(models, tier.modelId) !== undefined);
	const tierName =
		tier === undefined
			? undefined
			: t(`appBuilder.chat.model.tiers.${tier.id}.name`);
	// Product rule: users never see a model name. An id outside the tiers gets a generic label.
	const chipText = tierName ?? t("appBuilder.chat.model.lock.unknown");
	const hasThinking = hasThinkingControl(models, lock.modelId);
	// The chip marks a level other than Balanced, only where the control applies it.
	const markedThinking =
		hasThinking && pick.thinking !== "balanced" ? pick.thinking : undefined;
	const lockLabel =
		tierName === undefined
			? chipText
			: t(
					isFast
						? "appBuilder.chat.model.lock.chipFast"
						: "appBuilder.chat.model.lock.chip",
					{ tier: tierName },
				);
	const chipLabel =
		markedThinking === undefined
			? lockLabel
			: t("appBuilder.chat.model.thinking.chipLabel", {
					label: lockLabel,
					level: t(`appBuilder.chat.model.thinking.${markedThinking}.name`),
				});

	return (
		<Popover>
			<ModelTrigger
				icon={LockSimpleIcon}
				title={chipText}
				label={chipLabel}
				isFast={isFast}
				thinking={markedThinking}
			/>
			<PopoverContent
				side="top"
				collisionPadding={12}
				className={MODEL_MENU_CLASS}
				aria-label={lockLabel}
			>
				<ModelMenuHeader
					title={t("appBuilder.chat.model.chip", { tier: chipText })}
					hint={t("appBuilder.chat.model.lock.body")}
				/>
				<div className="px-3.5 pb-3.5">
					<ModeSwitchRow
						icon={LightningIcon}
						title={t("appBuilder.chat.model.fast")}
						// Fast and normal keep separate prompt caches, so the first message after a switch writes the whole conversation again.
						hint={`${t("appBuilder.chat.model.fastWarning")} ${t("appBuilder.chat.model.lock.fastSwitchHint")}`}
						unavailableHint={
							lock.isFastBlocked
								? t("appBuilder.chat.model.lock.fastAfterCard")
								: canSwitchFast
									? undefined
									: t("appBuilder.chat.model.fastUnavailable", {
											tier: chipText,
										})
						}
						checked={isFast}
						onCheckedChange={lock.onFastChange}
					/>
					<ThinkingLevelRow
						level={hasThinking ? pick.thinking : "balanced"}
						onLevelChange={pick.setThinking}
						unavailableHint={
							hasThinking
								? undefined
								: t("appBuilder.chat.model.thinking.unavailable", {
										tier: chipText,
									})
						}
					/>
					{onCreateChat ? (
						// Changing tiers needs a new conversation. The current one keeps its history.
						<PopoverClose asChild>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={onCreateChat}
								className="mt-3 h-auto min-h-9 w-full whitespace-normal border-input bg-card py-2 font-grotesk font-semibold text-[13px] text-foreground leading-snug shadow-raised hover:bg-muted dark:bg-muted"
							>
								<NotePencilIcon
									className="size-4 text-ember-text"
									aria-hidden
								/>
								{t("appBuilder.chat.model.lock.newChat")}
							</Button>
						</PopoverClose>
					) : null}
				</div>
			</PopoverContent>
		</Popover>
	);
}
