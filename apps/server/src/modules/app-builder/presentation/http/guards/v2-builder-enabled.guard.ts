/**
 * Rollout gate for V2 builder routes.
 * Route controllers opt in with `@UseGuards(V2BuilderEnabledGuard)`; the
 * guard reads `product_settings` through ProductSettingsService and asks
 * PostHog for the per-user flag `v2-builder` through AnalyticsService.
 * It runs after the global ProjectAccessGuard and reads the access it resolved.
 */
import {
	type CanActivate,
	type ExecutionContext,
	Inject,
	Injectable,
	Logger,
} from "@nestjs/common";

import { AnalyticsService } from "../../../../../infrastructure/analytics/analytics.service";
import type { MaybeProjectAccessRequest } from "../../../../projects";
import { ProductSettingsService } from "../../../../settings";
import { V2BuilderDisabledError } from "../../../domain/errors/v2-builder-disabled.error";

/** PostHog flag every V2 route checks per user. */
const V2_BUILDER_FLAG = "v2-builder";

// Product rule: the flag answer is per user and changes rarely. One request
// burst per user costs one PostHog call, not one call per route hit.
const FLAG_CACHE_TTL_MS = 60_000;
// Upper bound on cached per-user flag answers in one API process.
const MAX_CACHE_ENTRIES = 10_000;

type FlagCacheEntry = {
	/** Resolved flag answer; `undefined` means analytics has no key. */
	enabled: boolean | undefined;
	/** `Date.now()` timestamp after which the entry is stale. */
	expiresAt: number;
};

/**
 * Denies with 403 `V2_BUILDER_DISABLED` unless the setting passes, and then
 * the flag or a resolved project access passes.
 */
@Injectable()
export class V2BuilderEnabledGuard implements CanActivate {
	private readonly logger = new Logger(V2BuilderEnabledGuard.name);
	private readonly flagCache = new Map<string, FlagCacheEntry>();
	// Coalesces concurrent PostHog flag lookups for the same user into one request.
	private readonly inFlight = new Map<string, Promise<boolean | undefined>>();
	private analyticsUnavailableLogged = false;

	constructor(
		@Inject(ProductSettingsService)
		private readonly settingsService: ProductSettingsService,
		@Inject(AnalyticsService)
		private readonly analytics: AnalyticsService,
	) {}

	async canActivate(context: ExecutionContext): Promise<boolean> {
		const settings = await this.settingsService.get();
		if (!settings.v2BuilderEnabled) {
			throw new V2BuilderDisabledError();
		}

		const request = context
			.switchToHttp()
			.getRequest<MaybeProjectAccessRequest>();

		// An invited collaborator opens a shared project without the rollout
		// flag (design 3.3). The product setting above still closes V2 for all.
		if (request.projectAccess) {
			return true;
		}

		// The global AuthGuard runs first on these routes. A missing user here
		// means a wiring bug. The safe answer is closed.
		const userId = request.user?.id;
		if (!userId) {
			throw new V2BuilderDisabledError();
		}

		const flagEnabled = await this.resolveFlag(userId);
		if (flagEnabled === false) {
			throw new V2BuilderDisabledError();
		}

		return true;
	}

	/**
	 * Resolves the `v2-builder` flag for one user with a 60 s cache and in-flight
	 * coalescing. Returns `undefined` when analytics is disabled — the product
	 * setting alone decides then. Serves a stale cached answer on a transient
	 * PostHog error, or returns `false` when no cached answer exists.
	 */
	private async resolveFlag(userId: string): Promise<boolean | undefined> {
		const now = Date.now();
		const cached = this.flagCache.get(userId);
		if (cached && cached.expiresAt > now) {
			return cached.enabled;
		}

		// Coalesce concurrent requests for the same user into one PostHog lookup.
		const pending = this.inFlight.get(userId);
		if (pending) {
			return pending;
		}

		const lookup = this.fetchFlag(userId, cached).finally(() => {
			this.inFlight.delete(userId);
		});
		this.inFlight.set(userId, lookup);
		return lookup;
	}

	private async fetchFlag(
		userId: string,
		stale: FlagCacheEntry | undefined,
	): Promise<boolean | undefined> {
		try {
			const enabled = await this.analytics.isFeatureEnabled(
				V2_BUILDER_FLAG,
				userId,
			);
			if (enabled === undefined) {
				this.warnOnceAnalyticsMissing();
			}
			this.cacheFlag(userId, enabled, Date.now());
			return enabled;
		} catch (error) {
			if (stale !== undefined) {
				// Transient PostHog error: serve the stale cached answer instead of kicking an active user out.
				this.logger.warn(
					`v2-builder flag check failed for user ${userId}; serving stale cache`,
					error,
				);
				return stale.enabled;
			}
			// Product rule: PostHog down with no cached answer means closed.
			this.logger.warn(
				`v2-builder flag check failed for user ${userId}; denying access`,
				error,
			);
			return false;
		}
	}

	private warnOnceAnalyticsMissing(): void {
		if (this.analyticsUnavailableLogged) {
			return;
		}
		this.analyticsUnavailableLogged = true;
		this.logger.warn(
			"PostHog is not configured; the v2-builder flag resolves to the product setting alone",
		);
	}

	private cacheFlag(
		userId: string,
		enabled: boolean | undefined,
		now: number,
	): void {
		// Re-setting an existing key keeps its insertion slot; delete first so
		// a refresh moves it to the end as the newest entry.
		this.flagCache.delete(userId);

		// LIMIT: 10,000 cached flag answers per API process (about 10k distinct
		// users inside one 60 s window). Upgrade: a shared Redis flag cache.
		if (this.flagCache.size >= MAX_CACHE_ENTRIES) {
			const oldest = this.flagCache.keys().next();
			if (!oldest.done) {
				this.flagCache.delete(oldest.value);
			}
		}

		this.flagCache.set(userId, {
			enabled,
			expiresAt: now + FLAG_CACHE_TTL_MS,
		});
	}
}
