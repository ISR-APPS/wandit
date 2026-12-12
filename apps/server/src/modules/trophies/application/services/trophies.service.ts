/**
 * Computes the trophies of one user on each read, and stores each first unlock with its points.
 * TrophiesController calls it. TrophiesAdminController calls listStored, a read that stores nothing.
 * It reads facts through TrophiesRepository and the spend through CreditsService.
 * It sends one `trophy_unlocked` event through AnalyticsService for each unlock that it stores.
 * A trophy gives points only. This service grants no credits and moves no money.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
	type AdminUserTrophiesResponse,
	centiCreditsToCredits,
	earnedTrophyIds,
	TROPHIES,
	TROPHY_POINTS,
	type TrophiesResponse,
	type TrophyDefinition,
	type TrophyFacts,
	type TrophyId,
	trophyLevelFor,
} from "@wandit/contracts";

import { AnalyticsService } from "../../../../infrastructure/analytics/analytics.service";
import { CreditsService } from "../../../credits/application/services/credits.service";
import { buildWeekStreaks } from "../../domain/build-weeks";
import {
	TrophiesRepository,
	type TrophyUnlockRow,
} from "../../infrastructure/persistence/trophies.repository";

/** The repository methods that the service uses. The spec passes a fake with the same methods. */
export type TrophiesStore = Pick<TrophiesRepository, keyof TrophiesRepository>;

// 53 weeks: the longest streak trophy needs 26 weeks, and the strip shows 12.
const BUILD_WEEKS_LOOKBACK_MS = 371 * 86_400_000;

@Injectable()
export class TrophiesService {
	private readonly logger = new Logger(TrophiesService.name);

	constructor(
		@Inject(TrophiesRepository)
		private readonly repository: TrophiesStore,
		@Inject(CreditsService)
		private readonly credits: Pick<
			CreditsService,
			"netConsumedCentiCredits" | "settledNetConsumedCentiCreditsByUser"
		>,
		@Inject(AnalyticsService)
		private readonly analytics: Pick<AnalyticsService, "capture">,
	) {}

	/**
	 * The trophies, points, level, and build weeks of the user at `now`.
	 * It stores the trophies that the facts meet for the first time. Points are the sum of the stored points.
	 */
	async list(userId: string, now: Date): Promise<TrophiesResponse> {
		const since = new Date(now.getTime() - BUILD_WEEKS_LOOKBACK_MS);
		const [countFacts, weekStarts, spentCentiCredits, storedRows] =
			await Promise.all([
				this.repository.readFacts(userId),
				this.repository.readBuildWeekStarts(userId, since),
				this.credits.netConsumedCentiCredits(userId),
				this.repository.listUnlocks(userId),
			]);

		const buildWeeks = buildWeekStreaks(weekStarts, now);
		const facts: TrophyFacts = {
			...countFacts,
			bestBuildWeekStreak: buildWeeks.bestStreak,
			// Net spend with open holds, for the progress bar. confirmFuelUnlocks reads the settled spend before a Fuel unlock.
			spentCredits: centiCreditsToCredits(spentCentiCredits),
		};

		const unlocks = await this.storeNewUnlocks(userId, facts, storedRows);
		// Sum of the stored points, also of an id that the catalog dropped. So a catalog edit never lowers the total.
		const points = [...unlocks.values()].reduce(
			(sum, row) => sum + row.points,
			0,
		);

		return {
			buildWeeks,
			level: trophyLevelFor(points),
			points,
			// TROPHIES drives the loop, so a stored id that the catalog dropped is not in the list.
			trophies: TROPHIES.map((trophy) => {
				const unlock = unlocks.get(trophy.id);
				return {
					// A hidden trophy shows no progress until it unlocks.
					current:
						trophy.hidden && unlock === undefined
							? null
							: Math.min(facts[trophy.fact], trophy.target),
					id: trophy.id,
					isNew: unlock !== undefined && unlock.seenAt === null,
					unlockedAt: unlock?.unlockedAt.toISOString() ?? null,
				};
			}),
		};
	}

	/**
	 * The stored trophies of a user for the admin view, newest first. TrophiesAdminController calls it.
	 * It reads no fact and stores nothing, so an admin read never unlocks a trophy. An unknown user gives an empty list.
	 */
	async listStored(userId: string): Promise<AdminUserTrophiesResponse> {
		const rows = await this.repository.listUnlocks(userId);
		// Sum of the stored points, also of an id that the catalog dropped. The user page shows the same total.
		const points = rows.reduce((sum, row) => sum + row.points, 0);
		const newestFirst = [...rows].sort(
			(left, right) => right.unlockedAt.getTime() - left.unlockedAt.getTime(),
		);

		return {
			level: trophyLevelFor(points),
			points,
			trophies: newestFirst.map((row) => ({
				points: row.points,
				seenAt: row.seenAt?.toISOString() ?? null,
				trophyId: row.trophyId,
				unlockedAt: row.unlockedAt.toISOString(),
			})),
		};
	}

	/** Sets `seen_at` on the given new trophies of the user. The web calls it after it shows their toasts. */
	markSeen(userId: string, trophyIds: readonly TrophyId[]): Promise<void> {
		return this.repository.markSeen(userId, trophyIds);
	}

	/** Inserts the earned trophies that are not stored yet. Returns every stored row, keyed by trophy id. */
	private async storeNewUnlocks(
		userId: string,
		facts: TrophyFacts,
		storedRows: TrophyUnlockRow[],
	): Promise<Map<string, TrophyUnlockRow>> {
		const storedIds = new Set(storedRows.map((row) => row.trophyId));
		const earned = new Set(earnedTrophyIds(facts));
		const missing = TROPHIES.filter(
			(trophy) => earned.has(trophy.id) && !storedIds.has(trophy.id),
		);
		const confirmed = await this.confirmFuelUnlocks(userId, missing);
		if (confirmed.length === 0) {
			return new Map(storedRows.map((row) => [row.trophyId, row]));
		}

		// LIMIT: unlocked_at is the time of the first read after the action, not the action time. Upgrade: evaluate in the server at the action.
		const inserted = await this.repository.insertUnlocks(
			userId,
			confirmed.map((trophy) => ({
				points: TROPHY_POINTS[trophy.rarity],
				trophyId: trophy.id,
			})),
		);
		// One event per stored row. A parallel read gets no row back for the same trophy, so the event is sent one time.
		try {
			for (const row of inserted) {
				this.analytics.capture(userId, "trophy_unlocked", {
					points: row.points,
					trophyId: row.trophyId,
				});
			}
		} catch (error) {
			this.logger.warn(`Trophy analytics capture failed for ${userId}`, error);
		}

		// A parallel read stored some of these rows first. Read again to get their real unlock times.
		const rows =
			inserted.length < confirmed.length
				? await this.repository.listUnlocks(userId)
				: [...storedRows, ...inserted];
		return new Map(rows.map((row) => [row.trophyId, row]));
	}

	/** Product rule: a Fuel trophy unlocks on settled spend only, so a hold that is refunded later gives no trophy. */
	private async confirmFuelUnlocks(
		userId: string,
		missing: readonly TrophyDefinition[],
	): Promise<TrophyDefinition[]> {
		// A read with no new Fuel trophy makes no extra query.
		if (!missing.some((trophy) => trophy.fact === "spentCredits")) {
			return [...missing];
		}

		// LIMIT: a hold of another operation also delays the Fuel unlock until it settles. Upgrade: subtract the open holds from the net spend in one statement.
		const settledByUser =
			await this.credits.settledNetConsumedCentiCreditsByUser([userId]);
		// The map has no entry while a hold is open on the personal wallet. Then no Fuel trophy unlocks on this read.
		const settledCredits = centiCreditsToCredits(
			settledByUser.get(userId) ?? 0,
		);
		return missing.filter(
			(trophy) =>
				trophy.fact !== "spentCredits" || settledCredits >= trophy.target,
		);
	}
}
