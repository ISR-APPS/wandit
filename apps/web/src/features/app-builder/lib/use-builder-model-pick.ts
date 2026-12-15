/**
 * State of the model menu: the opaque tiers, the tier key pick and the
 * thinking pick of one project or of the next new project, and their
 * setters. The builder page and the dashboard (through the barrel) call it.
 * Reads `GET /api/v2/models` through app-builder.queries.ts, the billing
 * wallet through the billing barrel, and the stored picks through helpers.ts.
 * The builder composer and the dashboard prompt box show the thinking pick.
 */

import { useQuery } from "@tanstack/react-query";
import type {
	BuilderModelKey,
	BuilderThinking,
	BuilderTierOption,
} from "@wandit/contracts";
import { useMemo, useState } from "react";

import { useBillingWalletQuery } from "@/features/billing";

import { builderModelsQuery } from "../api/app-builder.queries";
import {
	isListedTierKey,
	readBuilderModel,
	readBuilderThinking,
	writeBuilderModel,
	writeBuilderThinking,
} from "./helpers";

/** What the model menu reads and sets. BuilderModelPicker renders it. */
export type BuilderModelPick = {
	/** Opaque tiers of `GET /api/v2/models`, in slider order. Undefined while the list loads or after it failed: the menu then hides. */
	tiers: readonly BuilderTierOption[] | undefined;
	/** Opaque tier key the next send carries. Undefined while the list loads, or when no tier fits: the server default then runs. */
	modelId: BuilderModelKey | undefined;
	/** Uses this opaque tier key from the next send, and stores it for the project. */
	setModelId: (modelId: BuilderModelKey) => void;
	/** Thinking level of the next send. The thinking row of the model card or the lock chip sets it. "balanced" when nothing valid is stored. */
	thinking: BuilderThinking;
	/** Uses this thinking level from the next send, and stores it for the project. */
	setThinking: (thinking: BuilderThinking) => void;
};

/**
 * `projectId` is the project of the pick; null is the next new project.
 * `isEnabled` false skips the list read, as for a user outside the V2
 * rollout: the route answers them 403.
 */
function useBuilderModelPickInBuild(
	projectId: string | null,
	isEnabled: boolean,
): BuilderModelPick {
	const { data: listedModels } = useQuery({
		...builderModelsQuery(),
		enabled: isEnabled,
	});
	const wallet = useBillingWalletQuery();
	const isPaidOwner = wallet.data?.isPaidOwner;
	// Product rule (founder, 2026-11-22): a wallet with no top-up of 10 USD or more runs only the standard tier.
	// LIMIT: the wallet is the active workspace, not the payer of a shared project. The API refuses a wrong pick with 403 V2_MODEL_NEEDS_TOPUP. Upgrade: a payer flag on the turn estimate answer.
	// While the wallet loads, the full list shows. The server is the guard.
	const data = useMemo(
		() =>
			listedModels !== undefined && isPaidOwner === false
				? {
						...listedModels,
						tiers: listedModels.tiers.filter((tier) => tier.isStandard),
					}
				: listedModels,
		[listedModels, isPaidOwner],
	);
	// A project switch in place keeps this hook, so a pick of another project reads as none.
	const [pick, setPick] = useState<{
		projectId: string | null;
		modelId: BuilderModelKey;
	} | null>(null);
	const storedModelId = useMemo(
		() => (data === undefined ? undefined : readBuilderModel(projectId, data)),
		[projectId, data],
	);
	// Ops can turn a model off. A pick that the list no longer holds then falls back to the stored-pick rule.
	const isPickListed =
		pick !== null &&
		pick.projectId === projectId &&
		data !== undefined &&
		isListedTierKey(data.tiers, pick.modelId);
	// The same project rule as the model pick above.
	const [thinkingPick, setThinkingPick] = useState<{
		projectId: string | null;
		thinking: BuilderThinking;
	} | null>(null);
	const storedThinking = useMemo(
		() => readBuilderThinking(projectId),
		[projectId],
	);
	return {
		tiers: data?.tiers,
		modelId: isPickListed ? pick.modelId : storedModelId,
		setModelId: (modelId) => {
			writeBuilderModel(projectId, modelId);
			setPick({ projectId, modelId });
		},
		thinking:
			thinkingPick !== null && thinkingPick.projectId === projectId
				? thinkingPick.thinking
				: storedThinking,
		setThinking: (thinking) => {
			writeBuilderThinking(projectId, thinking);
			setThinkingPick({ projectId, thinking });
		},
	};
}

// The pick of a build without V2. Callers never show it, because useV2BuilderEnabled answers false there.
const NO_MODEL_PICK: BuilderModelPick = {
	tiers: undefined,
	modelId: undefined,
	setModelId: () => undefined,
	thinking: "balanced",
	setThinking: () => undefined,
};

/**
 * The model menu state. A build without V2 (the Vercel production build)
 * gets a pick with no tiers. The bundler then removes the list query and
 * the storage code.
 */
export const useBuilderModelPick: typeof useBuilderModelPickInBuild =
	__V2_BUILDER_IN_BUILD__ ? useBuilderModelPickInBuild : () => NO_MODEL_PICK;
