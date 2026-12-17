import { ForbiddenException } from "@nestjs/common";
import type { ProductSettings } from "@wandit/contracts";
import { describe, expect, it, vi } from "vitest";

import type { ProductSettingsService } from "../../../../settings";
import { V2_BUILDER_DISABLED_ERROR_CODE } from "../../../domain/errors/v2-builder-disabled.error";
import { V2BuilderEnabledGuard } from "./v2-builder-enabled.guard";

function settings(overrides: Partial<ProductSettings> = {}): ProductSettings {
	return {
		dzdPerUsdRate: 27_000,
		emailAuthEnabled: false,
		id: 1,
		lifecycleEmailsEnabled: false,
		manualGraceDays: 0,
		manualPaymentsEnabled: false,
		organizationsEnabled: false,
		paidSubscriptionsEnabled: false,
		signupGrantCredits: 2000,
		signupGrantEnabled: false,
		starterPassRequired: false,
		topupsEnabled: false,
		updatedAt: "2026-08-01T10:00:00.000Z",
		updatedByUserId: null,
		userReferralActivationCredits: 1000,
		userReferralFriendCredits: 1000,
		userReferralPaidCredits: 10_000,
		userReferralsEnabled: false,
		v2BuilderEnabled: false,
		v2DisabledModels: [],
		version: 1,
		...overrides,
	};
}

function settingsServiceFor(value: ProductSettings): ProductSettingsService {
	const fake: Pick<ProductSettingsService, "get"> = {
		get: vi.fn(async () => value),
	};
	// SAFETY: the guard only calls .get() on this dependency.
	return fake as ProductSettingsService;
}

describe("V2BuilderEnabledGuard", () => {
	it("passes when the product setting is on", async () => {
		const guard = new V2BuilderEnabledGuard(
			settingsServiceFor(settings({ v2BuilderEnabled: true })),
		);

		await expect(guard.canActivate()).resolves.toBe(true);
	});

	it("denies with 403 when the product setting is off", async () => {
		const guard = new V2BuilderEnabledGuard(settingsServiceFor(settings()));

		try {
			await guard.canActivate();
		} catch (error) {
			expect(error).toBeInstanceOf(ForbiddenException);
			// SAFETY: the instanceof check above proves the type.
			const thrown = error as ForbiddenException;
			expect(thrown.getStatus()).toBe(403);
			expect(thrown.getResponse()).toMatchObject({
				code: V2_BUILDER_DISABLED_ERROR_CODE,
			});
			return;
		}
		throw new Error("guard did not deny the request");
	});
});
