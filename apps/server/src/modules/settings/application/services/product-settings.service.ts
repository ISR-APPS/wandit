/**
 * Reads and updates the one `product_settings` row, with a short in-process cache.
 * Settings routes, product guards, auth and billing services, and Trigger tasks call it.
 * It calls ProductSettingsRepository, which reads and writes the row through Drizzle.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
	centiCreditsToCredits,
	isUserReferralProgramOn,
	type PatchProductSettingsBody,
	type ProductSettings,
	type ProductSettingsUpdateResponse,
	type PublicSettings,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";

import { SettingsVersionConflictError } from "../../domain/errors/settings-version-conflict.error";
import { StarterPassSignupGrantConflictError } from "../../domain/errors/starter-pass-signup-grant-conflict.error";
import { PRODUCT_SETTINGS_CACHE_TTL_MS } from "../../domain/product-settings.constants";
import { mapProductSettingsRow } from "../../infrastructure/mappers/product-settings.mapper";
import { ProductSettingsRepository } from "../../infrastructure/persistence/product-settings.repository";

type CachedProductSettings = {
	expiresAt: number;
	settings: ProductSettings;
};

@Injectable()
export class ProductSettingsService {
	private readonly logger = new Logger(ProductSettingsService.name);
	private cached: CachedProductSettings | null = null;
	private cacheGeneration = 0;

	constructor(
		@Inject(ProductSettingsRepository)
		private readonly settingsRepository: ProductSettingsRepository,
	) {}

	async get(): Promise<ProductSettings> {
		const now = Date.now();

		if (this.cached && now < this.cached.expiresAt) {
			return this.cached.settings;
		}

		const readGeneration = this.cacheGeneration;
		const settings = mapProductSettingsRow(
			await this.settingsRepository.getOrCreate(),
		);

		if (readGeneration === this.cacheGeneration) {
			this.cached = {
				expiresAt: now + PRODUCT_SETTINGS_CACHE_TTL_MS,
				settings,
			};
		}

		return settings;
	}

	/** The switches the web reads before sign-in, at GET /api/v1/settings/public. */
	async getPublic(): Promise<PublicSettings> {
		const settings = await this.get();

		return {
			emailAuthEnabled: settings.emailAuthEnabled,
			manualGraceDays: settings.manualGraceDays,
			manualPaymentsEnabled: settings.manualPaymentsEnabled,
			organizationsEnabled: settings.organizationsEnabled,
			// Pricing v8 has no plans. The stored column stays for history only.
			paidSubscriptionsEnabled: false,
			signupGrantCredits: centiCreditsToCredits(settings.signupGrantCredits),
			signupGrantEnabled: settings.signupGrantEnabled,
			// The pricing page shows the Starter pass strip instead of "Start free" when this is on.
			starterPassRequired: settings.starterPassRequired,
			topupsEnabled: settings.topupsEnabled,
			// Centi-credits to decimal credits: the web shows the three referral amounts.
			userReferralActivationCredits: centiCreditsToCredits(
				settings.userReferralActivationCredits,
			),
			userReferralFriendCredits: centiCreditsToCredits(
				settings.userReferralFriendCredits,
			),
			userReferralPaidCredits: centiCreditsToCredits(
				settings.userReferralPaidCredits,
			),
			// The web hides each referral entry while the Starter pass gate is off.
			userReferralsEnabled: isUserReferralProgramOn(settings),
			// The web opens V2 only when this API serves it. On production, the env forces V2_BUILDER_ENABLED off.
			v2BuilderEnabled: settings.v2BuilderEnabled && env.V2_BUILDER_ENABLED,
		};
	}

	/**
	 * Applies an admin PATCH when the row still has `input.version`, else throws SettingsVersionConflictError.
	 * Throws StarterPassSignupGrantConflictError when the signup grant and the Starter pass gate are both on after the PATCH.
	 */
	async update(
		input: PatchProductSettingsBody,
		updatedByUserId: string,
	): Promise<ProductSettingsUpdateResponse> {
		const { version: expectedVersion, ...changes } = input;

		// Product rule (founder, 2026-11-22): the Starter pass gives a new pool its full free AI budget (21 credits).
		// A signup grant in addition costs more than the 1 USD payment earns. So the two switches are never on together.
		// A PATCH of another field skips this check, also when an old row has both switches on.
		if (
			changes.starterPassRequired === true ||
			changes.signupGrantEnabled === true
		) {
			// This reads a fresh row, not the 30 s cache. The version predicate of updateIfVersion makes this read exact.
			// Another write changes the version, and the update then matches no row.
			// A different version skips the check. Then updateIfVersion returns null, and the code throws the version conflict.
			const current = await this.settingsRepository.getOrCreate();

			if (
				current.version === expectedVersion &&
				(changes.starterPassRequired ?? current.starterPassRequired) &&
				(changes.signupGrantEnabled ?? current.signupGrantEnabled)
			) {
				throw new StarterPassSignupGrantConflictError();
			}
		}

		const update = await this.settingsRepository.updateIfVersion({
			changes,
			expectedVersion,
			updatedByUserId,
		});

		this.invalidate();

		if (!update) {
			throw new SettingsVersionConflictError();
		}

		this.logger.log(
			`product_settings_updated admin=${updatedByUserId} version=${update.row.version} fields=${Object.keys(changes).sort().join(",")}`,
		);

		if (update.grandfatheredPasses > 0) {
			this.logger.log(
				`starter_pass_required_enabled admin=${updatedByUserId} grandfathered_passes=${update.grandfatheredPasses}`,
			);
		}

		const settings = mapProductSettingsRow(update.row);

		// Decide-enable flow: a PATCH that turns the grant on reports the users
		// skipped while it was off. The backfill is a separate, explicit action.
		if (changes.signupGrantEnabled === true) {
			const signupGrantSkippedCount =
				await this.settingsRepository.countSkippedSignupGrants();
			this.logger.log(
				`signup_grant_enabled admin=${updatedByUserId} skipped_rows=${signupGrantSkippedCount}`,
			);

			return { ...settings, signupGrantSkippedCount };
		}

		return settings;
	}

	invalidate(): void {
		this.cached = null;
		this.cacheGeneration += 1;
	}
}
