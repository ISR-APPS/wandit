/**
 * The user referral program: a user invites friends, and both get promo credits.
 * UserReferralsController calls `getSummary` and `claim`. The Trigger task `user-referral-sweep` calls `runSweep`.
 * It reads and writes through UserReferralsRepository, grants and revokes through CreditsService,
 * and reads the switches and the amounts from ProductSettingsService.
 * After a revoke it calls ZeroCreditPauseDispatcher, which stops the hosting of an empty payer.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
	type ClaimUserReferralResponse,
	centiCreditsToCredits,
	isUserReferralProgramOn,
	USER_REFERRAL_ACTIVATION_CAP,
	USER_REFERRAL_PAID_CAP,
	type UserReferralSummary,
} from "@wandit/contracts";

import { CreditsService } from "../../../credits/application/services/credits.service";
import { userOwner } from "../../../credits/domain/credit-owner";
import { ZeroCreditPauseDispatcher } from "../../../credits/infrastructure/trigger/zero-credit-pause-dispatcher.service";
import { ProductSettingsService } from "../../../settings/application/services/product-settings.service";
import { UserReferralsDisabledError } from "../../domain/errors/user-referrals-disabled.error";
import {
	claimRejectionReason,
	friendDisplayName,
	generateUserReferralCode,
	isRewardDue,
	referrerRewardCentiCredits,
	USER_REFERRAL_ACTIVATION_MIN_CENTI_CREDITS,
	USER_REFERRAL_ACTIVATION_WINDOW_MS,
	USER_REFERRAL_PAID_HOLD_MS,
	USER_REFERRAL_PAID_REVOKE_WINDOW_MS,
	type UserReferralReward,
	userReferralStatus,
} from "../../domain/user-referral-rules";
import {
	type UserReferralCursor,
	type UserReferralPageRow,
	type UserReferralRow,
	UserReferralsRepository,
	type UserReferralsTransaction,
} from "../../infrastructure/persistence/user-referrals.repository";

// LIMIT: the list shows the newest 50 friends, with no pagination. Upgrade: a cursor on (created_at, id).
const FRIENDS_LIST_LIMIT = 50;

/** Rows per keyset page of the sweep. Keeps each query and each page in memory small. */
const SWEEP_PAGE_SIZE = 500;

// 32^8 codes exist, so a taken code is rare. Five new codes in a row never all conflict in practice.
const CODE_ATTEMPTS = 5;

const REWARDS = [
	"friend",
	"activation",
	"paid",
] as const satisfies readonly UserReferralReward[];

/** The repository methods. The spec passes an in-memory fake with the same methods. */
export type UserReferralsStore = Pick<
	UserReferralsRepository,
	keyof UserReferralsRepository
>;

/** What one sweep did. The Trigger task writes it to its log. */
export type UserReferralSweepResult = {
	/** Referrals that got the activation mark in this run. */
	activated: number;
	/** Rewards that this run closed, with a grant or with a zero amount. */
	delivered: number;
	/** Paid rewards that this run took back after a refund. */
	revoked: number;
};

/** The counters of a sweep in progress. `failed` counts the steps that threw. */
type SweepProgress = UserReferralSweepResult & { failed: number };

/** Pays each reward at most one time: a stamp on the referral row and a ledger key guard it. */
@Injectable()
export class UserReferralsService {
	private readonly logger = new Logger(UserReferralsService.name);

	constructor(
		@Inject(UserReferralsRepository)
		private readonly repository: UserReferralsStore,
		@Inject(CreditsService)
		private readonly credits: Pick<
			CreditsService,
			"grant" | "revoke" | "settledNetConsumedCentiCreditsByUser"
		>,
		@Inject(ProductSettingsService)
		private readonly settings: Pick<ProductSettingsService, "get">,
		@Inject(ZeroCreditPauseDispatcher)
		private readonly zeroCreditPause: Pick<
			ZeroCreditPauseDispatcher,
			"dispatchIfOutOfCredits"
		>,
	) {}

	/**
	 * The invite code, the totals, and the newest friends of the user.
	 * The first call creates the code. Throws a 403 while the admin switch or the Starter pass gate is off.
	 */
	async getSummary(userId: string): Promise<UserReferralSummary> {
		const settings = await this.settings.get();

		// Kill switch: the program is off without the admin switch or without the Starter pass gate.
		if (!isUserReferralProgramOn(settings)) {
			throw new UserReferralsDisabledError();
		}

		const code = await this.ensureCode(userId);
		const [stats, friends] = await Promise.all([
			this.repository.getReferrerStats(userId),
			this.repository.listFriends(userId, FRIENDS_LIST_LIMIT),
		]);

		// Centi-credits to decimal credits: the API carries decimal credits.
		return {
			code,
			friends: friends.map(({ email, name, referral }) => {
				const rewards = referrerRewardCentiCredits(referral);

				return {
					displayName: friendDisplayName(name, email),
					earnedCredits: centiCreditsToCredits(rewards.earned),
					id: referral.id,
					joinedAt: referral.createdAt.toISOString(),
					pendingCredits: centiCreditsToCredits(rewards.pending),
					status: userReferralStatus(referral),
				};
			}),
			stats: {
				activatedCount: stats.activatedCount,
				earnedCredits: centiCreditsToCredits(stats.earnedCentiCredits),
				joinedCount: stats.joinedCount,
				pendingCredits: centiCreditsToCredits(stats.pendingCentiCredits),
				subscribedCount: stats.subscribedCount,
			},
		};
	}

	/**
	 * Links the caller to the owner of `code` and gives the caller the friend bonus.
	 * Each answer is a 200: `claimed` with the bonus, or `rejected` with the reason.
	 * A repeat claim for the same referrer answers `claimed` again and grants nothing new.
	 */
	async claim(
		userId: string,
		code: string,
		now: Date,
	): Promise<ClaimUserReferralResponse> {
		const settings = await this.settings.get();

		// Product rule: the program needs the Starter pass gate.
		// Without it, a new account spends the friend bonus with no payment.
		if (!isUserReferralProgramOn(settings)) {
			return { outcome: "rejected", reason: "disabled" };
		}

		// LIMIT: no same-IP rule and no device fingerprint. Carrier NAT in the target market gives false positives.
		// The friend bonus has no cap: the Starter pass gate makes each account pay 1 USD before it spends.
		// A chain of accounts still earns one paid reward for each account. Upgrade: a device signal at signup.
		const [referrerUserId, callerCreatedAt, existing, hasAffiliateAttribution] =
			await Promise.all([
				this.repository.findUserIdByCode(code),
				this.repository.findUserCreatedAt(userId),
				this.repository.findReferralByReferredUserId(userId),
				this.repository.hasAffiliateAttribution(userId),
			]);

		if (callerCreatedAt === null) {
			throw new Error(`User ${userId} has a session but no user row`);
		}

		if (referrerUserId === null) {
			return { outcome: "rejected", reason: "code_not_found" };
		}

		const reason = claimRejectionReason({
			callerCreatedAt,
			callerUserId: userId,
			existingReferrerUserId: existing?.referrerUserId ?? null,
			hasAffiliateAttribution,
			now,
			referrerUserId,
		});

		if (reason !== null) {
			return { outcome: "rejected", reason };
		}

		const referral =
			existing ??
			(await this.insertFirstWins({
				// The amounts are a snapshot: a later change of the settings does not change this referral.
				activationCredits: settings.userReferralActivationCredits,
				friendCredits: settings.userReferralFriendCredits,
				paidCredits: settings.userReferralPaidCredits,
				referredUserId: userId,
				referrerUserId,
			}));

		// A claim with a different code at the same time won the insert.
		if (referral.referrerUserId !== referrerUserId) {
			return { outcome: "rejected", reason: "already_referred" };
		}

		if (referral.friendGrantedAt === null) {
			try {
				await this.deliverReward(referral.id, "friend", now);
			} catch (error) {
				// The referral row is durable. The sweep delivers the bonus in at most 5 minutes.
				this.logger.error(
					`USER_REFERRAL_FRIEND_BONUS_FAILED referralId=${referral.id} userId=${userId}`,
					error instanceof Error ? error.stack : String(error),
				);
			}
		}

		// Centi-credits to decimal credits: the API carries decimal credits.
		return {
			friendCredits: centiCreditsToCredits(referral.friendCredits),
			outcome: "claimed",
		};
	}

	/**
	 * One run of the Trigger task `user-referral-sweep`, each 5 minutes.
	 * It revokes the paid rewards of refunded payments, also while the program is off.
	 * While the program is on, it then marks first payments and activations and delivers each due reward.
	 * Throws at the end when a step failed, so the Trigger run shows red and the next run tries again.
	 */
	async runSweep(now: Date): Promise<UserReferralSweepResult> {
		const progress: SweepProgress = {
			activated: 0,
			delivered: 0,
			failed: 0,
			revoked: 0,
		};
		const settings = await this.settings.get();

		// Money rule: a refund takes the paid reward back, also while the program is off.
		// LIMIT: a refund later than 180 days after the grant keeps the reward. Upgrade: a revoke call from the billing refund hook.
		await this.forEachPage(
			(after) =>
				this.repository.listPaidRewardRevokeCandidates({
					after,
					grantedAfter: new Date(
						now.getTime() - USER_REFERRAL_PAID_REVOKE_WINDOW_MS,
					),
					limit: SWEEP_PAGE_SIZE,
				}),
			(page) => this.revokeDeadPaidRewards(page, progress),
		);

		// Kill switch: while the program is off, the sweep marks nothing and pays nothing.
		if (isUserReferralProgramOn(settings)) {
			await this.repository.markFirstPayments(now);

			// LIMIT: full candidate walk each 5 min. Upgrade: mark at settle.
			await this.forEachPage(
				(after) =>
					this.repository.listActivationCandidates({
						after,
						joinedAfter: new Date(
							now.getTime() - USER_REFERRAL_ACTIVATION_WINDOW_MS,
						),
						limit: SWEEP_PAGE_SIZE,
					}),
				(page) => this.markActivations(page, now, progress),
			);

			// This walk comes after the two marks. A reward that a mark made due then goes out in the same run.
			await this.forEachPage(
				(after) =>
					this.repository.listDueReferrals({
						after,
						limit: SWEEP_PAGE_SIZE,
						paidOnOrBefore: new Date(
							now.getTime() - USER_REFERRAL_PAID_HOLD_MS,
						),
					}),
				(page) => this.deliverDueRewards(page, now, progress),
			);
		}

		if (progress.failed > 0) {
			throw new Error(
				`User referral sweep left ${progress.failed} referral step(s) pending`,
			);
		}

		return {
			activated: progress.activated,
			delivered: progress.delivered,
			revoked: progress.revoked,
		};
	}

	/** Returns the code of the user. Creates it on the first call. */
	private async ensureCode(userId: string): Promise<string> {
		const existing = await this.repository.findCodeByUserId(userId);

		if (existing !== null) {
			return existing;
		}

		for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
			const code = await this.repository.saveCodeIfFree(
				userId,
				generateUserReferralCode(),
			);

			if (code !== null) {
				return code;
			}
		}

		throw new Error(
			`No free user referral code for user ${userId} after ${CODE_ATTEMPTS} attempts`,
		);
	}

	/** Inserts the referral row. When a claim of the same friend at the same time wins, returns that row. */
	private async insertFirstWins(
		input: Parameters<UserReferralsStore["insertReferral"]>[0],
	): Promise<UserReferralRow> {
		const inserted = await this.repository.insertReferral(input);

		if (inserted !== null) {
			return inserted;
		}

		const winner = await this.repository.findReferralByReferredUserId(
			input.referredUserId,
		);

		if (winner === null) {
			throw new Error(
				`User referral row of ${input.referredUserId} is not there after a conflict`,
			);
		}

		return winner;
	}

	/** Reads keyset pages until a page is not full, and calls `handle` for each page. */
	private async forEachPage(
		readPage: (
			after: UserReferralCursor | null,
		) => Promise<UserReferralPageRow[]>,
		handle: (page: UserReferralPageRow[]) => Promise<void>,
	): Promise<void> {
		let after: UserReferralCursor | null = null;

		// The loop stops at the first page that is not full: no row comes after it.
		for (;;) {
			const page: UserReferralPageRow[] = await readPage(after);
			const last = page.at(-1);

			if (last === undefined) {
				return;
			}

			await handle(page);

			if (page.length < SWEEP_PAGE_SIZE) {
				return;
			}

			// The cursor moves past each row, also a failed one. Without it, a bad row stops all later pages.
			after = { createdAt: last.cursorCreatedAt, id: last.referral.id };
		}
	}

	/** Gives the activation mark to each friend of the page that has enough settled consumption. */
	private async markActivations(
		page: UserReferralPageRow[],
		now: Date,
		progress: SweepProgress,
	): Promise<void> {
		// LIMIT: only consumption of the friend's personal pool activates. Upgrade: count the use of a member in a team pool.
		const consumedByUser =
			await this.credits.settledNetConsumedCentiCreditsByUser(
				page.map(({ referral }) => referral.referredUserId),
			);

		for (const { referral } of page) {
			// A friend with an in-flight hold is absent from the map. The next sweep reads that friend again.
			const consumed = consumedByUser.get(referral.referredUserId);

			if (
				consumed === undefined ||
				consumed < USER_REFERRAL_ACTIVATION_MIN_CENTI_CREDITS
			) {
				continue;
			}

			try {
				await this.markActivated(referral, now);
				progress.activated += 1;
			} catch (error) {
				this.logSweepFailure("activation mark", referral.id, error, progress);
			}
		}
	}

	/**
	 * Writes the activation mark of one referral.
	 * The reward is 0 when the friend has an affiliate attribution or the referrer is at the cap.
	 */
	private markActivated(referral: UserReferralRow, now: Date): Promise<void> {
		return this.repository.transaction(async (tx) => {
			// Lock: two sweeps must not count the cap of one referrer at the same time.
			await this.repository.lockReferrer(referral.referrerUserId, tx);

			// Product rule: the affiliate program wins, so this friend gets no reward.
			// The 0 goes in the mark, so that this friend does not use a cap slot.
			const hasAffiliateAttribution =
				await this.repository.hasAffiliateAttribution(
					referral.referredUserId,
					tx,
				);
			const payingActivations = await this.repository.countPayingActivations(
				referral.referrerUserId,
				new Date(now.getTime() - USER_REFERRAL_ACTIVATION_WINDOW_MS),
				tx,
			);

			// Product rule: at most 10 paying activations per referrer in a rolling 30 days.
			// Over the cap, the friend still shows as activated, and the reward is 0.
			await this.repository.markActivated(
				referral.id,
				hasAffiliateAttribution ||
					payingActivations >= USER_REFERRAL_ACTIVATION_CAP
					? 0
					: referral.activationCredits,
				now,
				tx,
			);
		});
	}

	/** Delivers each due reward of each referral of the page. One failure does not stop the others. */
	private async deliverDueRewards(
		page: UserReferralPageRow[],
		now: Date,
		progress: SweepProgress,
	): Promise<void> {
		for (const { referral } of page) {
			for (const reward of REWARDS) {
				if (!isRewardDue(referral, reward, now)) {
					continue;
				}

				try {
					if (await this.deliverReward(referral.id, reward, now)) {
						progress.delivered += 1;
					}
				} catch (error) {
					this.logSweepFailure(
						`${reward} reward`,
						referral.id,
						error,
						progress,
					);
				}
			}
		}
	}

	/** Revokes the paid reward of each referral of the page. One failure does not stop the others. */
	private async revokeDeadPaidRewards(
		page: UserReferralPageRow[],
		progress: SweepProgress,
	): Promise<void> {
		for (const { referral } of page) {
			try {
				if (await this.revokePaidReward(referral.id)) {
					progress.revoked += 1;
					await this.zeroCreditPause.dispatchIfOutOfCredits(
						userOwner(referral.referrerUserId),
						`user-referral-revoke:${referral.id}`,
					);
				}
			} catch (error) {
				this.logSweepFailure(
					"paid reward revoke",
					referral.id,
					error,
					progress,
				);
			}
		}
	}

	/**
	 * Takes back the granted paid reward of one referral whose friend has no live payment.
	 * The ledger revoke and the zero amount on the row are in one transaction.
	 * Returns false when nothing is to revoke, for example after a revoke at the same time.
	 */
	private revokePaidReward(referralId: string): Promise<boolean> {
		return this.repository.transaction(async (tx) => {
			// The row lock makes two revokes of one reward run one after the other.
			const referral = await this.repository.lockReferral(referralId, tx);

			if (
				referral === null ||
				referral.paidGrantedAt === null ||
				referral.paidCredits === 0 ||
				(await this.repository.hasLivePersonalPayment(
					referral.referredUserId,
					tx,
				))
			) {
				return false;
			}

			// The idempotency key makes a repeated revoke a no-op.
			// The promo balance can go below zero, the same as after a top-up refund.
			// LIMIT: a won dispute after the revoke does not pay the reward again. Upgrade: a second grant key for each cycle.
			await this.credits.revoke(
				userOwner(referral.referrerUserId),
				referral.paidCredits,
				{
					bucket: "promo",
					idempotencyKey: `user-referral:${referral.id}:paid:revoke`,
					meta: {
						reason: "user_referral_reward_revoke",
						referralId: referral.id,
					},
				},
				tx,
			);
			await this.repository.closePaidRewardAtZero(referral.id, tx);
			this.logger.log(
				`USER_REFERRAL_PAID_REWARD_REVOKED referralId=${referral.id}`,
			);

			return true;
		});
	}

	/** Counts and logs one failed step of the sweep. The row stays due, and the next run tries it again. */
	private logSweepFailure(
		step: string,
		referralId: string,
		error: unknown,
		progress: SweepProgress,
	): void {
		progress.failed += 1;
		this.logger.error(
			`USER_REFERRAL_SWEEP_STEP_FAILED step="${step}" referralId=${referralId}`,
			error instanceof Error ? error.stack : String(error),
		);
	}

	/**
	 * Closes one reward of one referral: the ledger grant and the `*_granted_at` stamp, in one transaction.
	 * A zero amount gets the stamp and no grant, because `CreditsService.grant` refuses 0.
	 * Returns false when the reward is not due, for example after a delivery at the same time.
	 * Also returns false when a paid reward lost its payment in the hold: the mark is then cleared.
	 */
	private deliverReward(
		referralId: string,
		reward: UserReferralReward,
		now: Date,
	): Promise<boolean> {
		return this.repository.transaction(async (tx) => {
			// The row lock makes two deliveries of one reward run one after the other.
			const referral = await this.repository.lockReferral(referralId, tx);

			if (referral === null || !isRewardDue(referral, reward, now)) {
				return false;
			}

			// Product rule: a refund in the hold removes the payment mark.
			// A later real payment marks the row again and starts a new hold.
			if (
				reward === "paid" &&
				!(await this.repository.hasLivePersonalPayment(
					referral.referredUserId,
					tx,
				))
			) {
				await this.repository.clearFirstPayment(referral.id, tx);
				return false;
			}

			const credits = await this.payableCentiCredits(referral, reward, now, tx);

			if (credits > 0) {
				// One credit owner per transaction: `grant` takes the lock of this one pool.
				// The idempotency key makes a repeated grant a no-op.
				await this.credits.grant(
					userOwner(
						reward === "friend"
							? referral.referredUserId
							: referral.referrerUserId,
					),
					credits,
					{
						bucket: "promo",
						idempotencyKey: `user-referral:${referral.id}:${reward}`,
						meta: {
							reason:
								reward === "friend"
									? "user_referral_friend_bonus"
									: "user_referral_reward",
							referralId: referral.id,
						},
					},
					tx,
				);
			}

			await this.repository.stampRewardGranted(
				referral.id,
				reward,
				credits,
				now,
				tx,
			);

			return true;
		});
	}

	/**
	 * The final amount of one reward, in centi-credits. 0 when a product rule removes the reward.
	 * The caller holds the row lock of the referral. A paid reward also takes the referrer lock here.
	 */
	private async payableCentiCredits(
		referral: UserReferralRow,
		reward: UserReferralReward,
		now: Date,
		tx: UserReferralsTransaction,
	): Promise<number> {
		if (reward === "friend") {
			return referral.friendCredits;
		}

		const snapshot =
			reward === "activation"
				? referral.activationCredits
				: referral.paidCredits;

		if (snapshot === 0) {
			return 0;
		}

		// Product rule: the affiliate program wins. Its lock can land after the claim,
		// so each referrer reward checks it again.
		if (
			await this.repository.hasAffiliateAttribution(referral.referredUserId, tx)
		) {
			return 0;
		}

		if (reward === "paid") {
			// Lock: two deliveries must not count the cap of one referrer at the same time.
			// The order is the referral row, then this lock. The billing financial queue runs one sweep at a time,
			// so no other transaction takes the two locks in the other order.
			await this.repository.lockReferrer(referral.referrerUserId, tx);
			const payingPaidRewards = await this.repository.countPayingPaidRewards(
				referral.referrerUserId,
				new Date(now.getTime() - USER_REFERRAL_ACTIVATION_WINDOW_MS),
				tx,
			);

			// Product rule: at most 10 paying paid rewards per referrer in a rolling 30 days.
			// A second account of the referrer must not collect 100 credits for each top-up.
			if (payingPaidRewards >= USER_REFERRAL_PAID_CAP) {
				return 0;
			}
		}

		return snapshot;
	}
}
