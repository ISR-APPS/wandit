/**
 * Kill-switch gate for V2 builder routes.
 * Route controllers opt in with `@UseGuards(V2BuilderEnabledGuard)`.
 * Reads `product_settings.v2BuilderEnabled` through ProductSettingsService.
 */
import { type CanActivate, Inject, Injectable } from "@nestjs/common";

import { ProductSettingsService } from "../../../../settings";
import { V2BuilderDisabledError } from "../../../domain/errors/v2-builder-disabled.error";

/** Denies with 403 `V2_BUILDER_DISABLED` when `product_settings.v2BuilderEnabled` is false. */
@Injectable()
export class V2BuilderEnabledGuard implements CanActivate {
	constructor(
		@Inject(ProductSettingsService)
		private readonly settingsService: ProductSettingsService,
	) {}

	async canActivate(): Promise<boolean> {
		const settings = await this.settingsService.get();
		if (!settings.v2BuilderEnabled) {
			throw new V2BuilderDisabledError();
		}
		return true;
	}
}
