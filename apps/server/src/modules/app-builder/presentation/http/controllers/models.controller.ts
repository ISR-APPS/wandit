/**
 * `GET /api/v2/models`: the opaque model tiers the builder dropdown offers,
 * with relative cost ratios and no provider or model identifiers. It sits
 * behind the global AuthGuard only: an invited collaborator without the V2
 * rollout flag needs it too (workspaces-sharing.md 3.3). It reads
 * `listPublicBuilderTiers`, `V2_DEFAULT_MODEL`, and `product_settings.v2DisabledModels`
 * through ProductSettingsService (30 s cache).
 */
import { Controller, Get, Inject } from "@nestjs/common";
import type { BuilderModelsResponse, ProductSettings } from "@wandit/contracts";

import { ProductSettingsService } from "../../../../settings";
import { listPublicBuilderTiers } from "../../../domain/llm-model-prices";
import { V2_ENV, type V2EnvSource } from "../../../infrastructure/env/v2-env";

/** The opaque tier list of the builder dropdown. */
@Controller("v2/models")
export class ModelsController {
	constructor(
		@Inject(V2_ENV)
		private readonly v2Env: V2EnvSource,
		@Inject(ProductSettingsService)
		private readonly settings: {
			get(): Promise<Pick<ProductSettings, "v2DisabledModels">>;
		},
	) {}

	// Every active tier that ops did not turn off is listed as an opaque tier key.
	// `resolvePickableModel` applies the same disabled and paid-owner rules at send time.
	@Get()
	async list(): Promise<BuilderModelsResponse> {
		const { v2DisabledModels } = await this.settings.get();
		return listPublicBuilderTiers(
			v2DisabledModels,
			this.v2Env.V2_DEFAULT_MODEL ?? null,
		);
	}
}
