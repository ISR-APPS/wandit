/**
 * Orchestration behind the turn API: create, the pre-send estimate, cancel,
 * stream access checks, the poll answer of the builder page, and the
 * end-of-turn promotion trigger.
 * Called by `turns.controller.ts`. It orders the side effects the issue
 * fixes: scope/engine checks first (404 before any credit moves), then the
 * clone tag check, the chat model lock, the model check (price row, disabled list, the standard models of a
 * payer that is not a paid owner), the monthly cap, the per-actor
 * turn limit, then the `agent_session` metering hold, then the session row, the project
 * lock, the turn row, the user message, and the task handoff. Every
 * failure after the hold refunds it.
 * It writes the `turn.start` and `turn.cancel` audit rows through `AuditEventsService`,
 * and `turn.end` when its own `cancelling -> canceled` CAS wins.
 * A new chat message also starts a failed or missing backend again through
 * `BackendsService`, without a wait on it.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	HttpException,
	HttpStatus,
	Inject,
	Injectable,
	Logger,
	NotFoundException,
	ServiceUnavailableException,
} from "@nestjs/common";
import {
	type ActiveTurnStateResponse,
	appBuilderRoutes,
	builderTurnSpecSchema,
	type CancelTurnResponse,
	type CreateTurnRequest,
	type CreateTurnResponse,
	isActionAllowedInMode,
	isStandardModel,
	LEGACY_BUILDER_MODEL_KEY,
	type ProductSettings,
	STANDARD_MODEL_IDS,
	type TurnEstimateResponse,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import type { V2Harness } from "@wandit/env/v2-harness";
import { getErrorMessage } from "@wandit/observability/error";

import { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import { CreditsService } from "../../../credits/application/services/credits.service";
import {
	creditPayerOf,
	subjectPayer,
} from "../../../credits/domain/credit-owner";
import { ChatsRepository } from "../../../generation/infrastructure/persistence/chats.repository";
import { MeteringService } from "../../../metering/application/services/metering.service";
import {
	HARNESS_PRICE_TABLE_VERSION,
	harnessModelMultiplier,
} from "../../../metering/domain/harness-price-table";
import { usdMicrosToCentiCredits } from "../../../metering/domain/model-pricing";
import {
	AGENT_SESSION_RESERVE_CEILING_CREDITS,
	AGENT_SESSION_RESERVE_FLOOR_CREDITS,
} from "../../../metering/domain/operation-registry";
import { assertWanditHostedAttachments } from "../../../projects/application/services/projects.service";
import {
	meteringSubjectFrom,
	type ProjectScope,
	projectOwnerColumns,
} from "../../../projects/domain/project-scope";
import { ProjectsRepository } from "../../../projects/infrastructure/persistence/projects.repository";
import { ProductSettingsService } from "../../../settings";
import { BackendLimitReachedError } from "../../domain/errors/backend-limit-reached.error";
import { BuilderApprovalPendingError } from "../../domain/errors/builder-approval-pending.error";
import { BuilderOtherChatBusyError } from "../../domain/errors/builder-other-chat-busy.error";
import { BUILDER_TURN_ACTIVE_ERROR_CODE } from "../../domain/errors/builder-turn-active.error";
import {
	baseModelIdOf,
	llmModelPrice,
	resolvePublicBuilderModelId,
} from "../../domain/llm-model-prices";
import type { HarnessKind } from "../../domain/ports/builder-harness";
import {
	TURN_EVENT_READER,
	type TurnEventReader,
} from "../../domain/ports/turn-events";
import { TURN_LOCK, type TurnLock } from "../../domain/ports/turn-lock";
import {
	TURN_TASK_STARTER,
	type TurnRunHandle,
	type TurnTaskStarter,
} from "../../domain/ports/turn-task-starter";
import {
	DEFAULT_PER_TURN_CAP_CREDITS,
	monthStartUtc,
} from "../../domain/turn-caps";
import {
	CANCELLABLE_TURN_STATUSES,
	hostRunIdOf,
	isTerminalStatus,
	nextStatusForCancel,
	RESTORE_LOCK_HOLDER_PREFIX,
	WAKE_LOCK_HOLDER_PREFIX,
} from "../../domain/turn-queue";
import { V2_ENV, type V2EnvSource } from "../../infrastructure/env/v2-env";
import { AppCommitsRepository } from "../../infrastructure/persistence/app-commits.repository";
import {
	type BuilderSessionRow,
	BuilderSessionsRepository,
} from "../../infrastructure/persistence/builder-sessions.repository";
import {
	type BuilderTurnRow,
	type BuilderTurnSpec,
	BuilderTurnsRepository,
	isUniqueViolation,
} from "../../infrastructure/persistence/builder-turns.repository";
import { LlmProxyRequestsRepository } from "../../infrastructure/persistence/llm-proxy-requests.repository";
import { ProjectCostCapsRepository } from "../../infrastructure/persistence/project-cost-caps.repository";
import {
	type LlmSpendCounterStore,
	LlmSpendCounters,
} from "../../infrastructure/redis/llm-spend-counters";
import { TURN_LOCK_TTL_MS } from "../../infrastructure/redis/redis-turn-lock";
import { TEMPLATE_PROFILES } from "../../infrastructure/sandbox/template-profiles";
import { AuditEventsService, type AuditRecord } from "./audit-events.service";
import { BackendsService } from "./backends.service";
import { LLM_PROXY_TOKEN_TTL_SECONDS } from "./llm-proxy-token.service";
import { TurnPromoter } from "./turn-promotion";

/**
 * 14 credits in centi-credits: about $0.45 of provider cost, the
 * WANDIT-151 typical message. The `agent_session` hold for a project with
 * no settled turn yet. The V2 create-project route reads it as the 402
 * `requiredCredits`.
 */
export const TURN_HOLD_DEFAULT_CREDITS = 1_400;

/**
 * Reserved `agent_session` events one user may hold at once, across
 * projects. Stops a runaway client before it can drain the pool.
 */
export const MAX_ACTIVE_TURNS_PER_ACTOR = 3;

/**
 * The hold estimate of `estimateTurn`, in centi-credits. `modelId` is null
 * only when no deploy default is set and the body picks none; the
 * contract needs a model name, so the answers omit the estimate then.
 */
type TurnEstimate = {
	/** `fixed`: the default hold; `history`: the project's settled median. */
	basis: "fixed" | "history";
	/** The hold size in centi-credits (1 credit = 100 cc). */
	creditsCc: number;
	/** The model the turn runs on; null when none is configured. */
	modelId: string | null;
	/** Output-rate ratio of `modelId` over the deploy default; 1 for it. */
	multiplier: number;
};

// Cancel waits at most 30 s for the task's terminal write to land after
// runs.cancel; longer cleanup is the lock TTL's job.
const CANCEL_SETTLE_TIMEOUT_MS = 30_000;
// Row-poll cadence while cancel waits for a run that never wrote a run id.
const CANCEL_SETTLE_POLL_MS = 500;

/** Env harness name → `builder_harness` db enum. Shared with the V2 create route. */
export const HARNESS_BY_ENV: Record<V2Harness, HarnessKind> = {
	"claude-code": "claude_code",
	opencode: "opencode",
};

/**
 * The model a new turn runs on: the resolved opaque tier pick, else `defaultModel` (null when unset).
 * `create` passes the chat lock there. With no lock, it passes STANDARD_MODEL_IDS[0]
 * for a payer that is not a paid owner, else the deploy default.
 * Throws 400 `V2_MODEL_DENIED` for any pick that is not an active opaque tier key,
 * or for a pick or default in `product_settings.v2DisabledModels`.
 * Throws 403 `V2_MODEL_NEEDS_TOPUP` when `isStandardModelsOnly` and the model is not a standard model.
 * `create` and the V2 create-project route call it before any write.
 */
export function resolvePickableModel(
	pickedModel: string | undefined,
	defaultModel: string | null,
	disabledModels: readonly string[],
	/** True when the payer is not a paid owner, from `PaidOwnerRepository.isPaidOwner`. */
	isStandardModelsOnly: boolean,
): string | null {
	let resolvedPick: string | undefined;
	if (pickedModel !== undefined) {
		// Security: clients send opaque tier keys (`standard`, `nuclear-fast`, etc.), never raw provider ids.
		const mapped = resolvePublicBuilderModelId(pickedModel);
		if (mapped === null || llmModelPrice(mapped) === undefined) {
			throw modelDeniedError();
		}
		resolvedPick = mapped;
	}
	const model = resolvedPick ?? defaultModel;
	// Product rule: ops turn a model off in the admin app during a provider incident.
	// The default is checked too, so a turn on a disabled default refuses before the hold.
	if (model !== null && disabledModels.includes(model)) {
		throw modelDeniedError();
	}
	// Product rule (founder, 2026-11-22): a pool with no top-up of 10 USD or more runs only the standard models.
	if (isStandardModelsOnly && (model === null || !isStandardModel(model))) {
		throw modelNeedsTopupError();
	}
	return model;
}

function modelDeniedError(): BadRequestException {
	return new BadRequestException({
		code: "V2_MODEL_DENIED",
		message: "This model is not available",
	});
}

function modelNeedsTopupError(): ForbiddenException {
	return new ForbiddenException({
		code: "V2_MODEL_NEEDS_TOPUP",
		message: "Top up the wallet to use this model",
	});
}

@Injectable()
export class TurnsService {
	private readonly logger = new Logger(TurnsService.name);
	private readonly promoter: TurnPromoter;

	constructor(
		@Inject(BuilderTurnsRepository)
		private readonly turns: BuilderTurnsRepository,
		@Inject(BuilderSessionsRepository)
		private readonly sessions: BuilderSessionsRepository,
		@Inject(ChatsRepository)
		private readonly chats: ChatsRepository,
		@Inject(ProjectsRepository)
		private readonly projects: ProjectsRepository,
		@Inject(MeteringService)
		private readonly metering: MeteringService,
		@Inject(TURN_LOCK)
		private readonly lock: TurnLock,
		@Inject(TURN_TASK_STARTER)
		private readonly starter: TurnTaskStarter,
		@Inject(TURN_EVENT_READER)
		private readonly turnEvents: TurnEventReader,
		@Inject(V2_ENV)
		private readonly v2Env: V2EnvSource,
		@Inject(LlmSpendCounters)
		private readonly counters: LlmSpendCounterStore,
		@Inject(ProjectCostCapsRepository)
		private readonly caps: Pick<ProjectCostCapsRepository, "findByProjectId">,
		@Inject(AuditEventsService)
		private readonly audit: Pick<AuditEventsService, "record">,
		/** Starts a failed or missing backend again when a new message arrives. */
		@Inject(BackendsService)
		private readonly backends: Pick<BackendsService, "provisionBackend">,
		/** The payer pool balance of the estimate answer. */
		@Inject(CreditsService)
		private readonly credits: Pick<CreditsService, "getSettledBalance">,
		/** The `main` head of the poll answer. */
		@Inject(AppCommitsRepository)
		private readonly commits: Pick<AppCommitsRepository, "findBranch">,
		/** `v2DisabledModels` of the create check. `get` caches the row 30 s. */
		@Inject(ProductSettingsService)
		private readonly settings: {
			get(): Promise<Pick<ProductSettings, "v2DisabledModels">>;
		},
		/** The paid-owner rule of the create check: a payer that is not a paid owner runs only the standard models. */
		@Inject(PaidOwnerRepository)
		private readonly paidOwners: Pick<PaidOwnerRepository, "isPaidOwner">,
		/** Reads `llm_proxy_requests` spend on force-cancel so spent tokens settle instead of refunding. */
		@Inject(LlmProxyRequestsRepository)
		private readonly proxyRows: Pick<LlmProxyRequestsRepository, "sumByTurn">,
	) {
		this.promoter = new TurnPromoter(this.turns, this.lock, this.starter);
	}

	/**
	 * `POST /v2/projects/:id/turns`. Reserves a credit hold. Then it queues
	 * the turn behind an active one (`waiting` row, `queued: true`).
	 * Otherwise it takes the project lock and starts `builder-turn` at once. A
	 * lock held by a restore answers 409 BUILDER_TURN_ACTIVE. A project that
	 * another conversation holds answers 409 BUILDER_OTHER_CHAT_BUSY. A project
	 * whose last turn waits on an approval card answers 409
	 * BUILDER_APPROVAL_PENDING until the body carries `approval`. A clone tag
	 * outside a build turn of a web project answers 400 V2_ACTION_NOT_ALLOWED. A chat
	 * after its first turn keeps its model tier: another tier answers 409
	 * V2_MODEL_LOCKED, a locked model with no price row 409 V2_MODEL_RETIRED.
	 * The Fast row of the tier stays allowed in both directions, but not
	 * while a card waits (409 V2_MODEL_LOCKED). A payer that is not a paid
	 * owner runs only the standard models: another model answers 403
	 * V2_MODEL_NEEDS_TOPUP, and a send with no model and no lock runs
	 * STANDARD_MODEL_IDS[0]. A new
	 * message also starts an `error` or missing backend row again. With
	 * `options.requestKey`, a retry answers the first turn before these gates.
	 * A replay with another message answers 409 REQUEST_KEY_REUSED.
	 */
	async create(
		scope: ProjectScope,
		projectId: string,
		body: CreateTurnRequest,
		options: {
			/** Set by the create-project path: the first user message row already exists inside the create transaction. */
			existingMessageId?: string;
			/** Client IP of the request, from `readClientIp`, for the `turn.start` audit row. The create-project path passes none. */
			ip?: string;
			/** `Date.now()` ms when the HTTP request arrived; feeds `apiCreateMs` of the timing line. */
			requestStartedAt?: number;
			/**
			 * Dedupe key of the row, unique per chat. The MCP `send_prompt` tool passes
			 * `mcp:<clientId>:<userId>:<requestKey>`, so a retry returns the first turn before any gate.
			 * Default: the new turn id.
			 */
			requestKey?: string;
		} = {},
	): Promise<CreateTurnResponse> {
		const engine = await this.projects.findEngineByIdForScope(scope, projectId);
		// One 404 for "missing", "out of scope", and "not a V2 project".
		if (engine !== "v2_app") {
			throw new NotFoundException();
		}

		const chat = await this.chats.findAccessibleChatById(scope, body.chatId);
		if (!chat || chat.projectId !== projectId) {
			throw new NotFoundException();
		}

		// Uploads live under the uploader's namespace: the actor, not the owner.
		assertWanditHostedAttachments(scope.actorUserId, body.attachments);
		// Security check: an answer file reaches the sandbox copy, so it
		// passes the same owner check as an attachment.
		assertWanditHostedAttachments(
			scope.actorUserId,
			body.answers?.flatMap((answer) => answer.files),
		);

		// A retry of a keyed submit answers its first turn before the gates below. When the first turn
		// waits on an approval card or hits a cap, a gate refuses the retry. The agent then loses its turn id.
		// A replay takes no new credit hold. The late replay in `turns.create` covers two concurrent submits.
		if (options.requestKey !== undefined) {
			const replayed = await this.turns.findByRequestKey(
				body.chatId,
				options.requestKey,
			);
			if (replayed !== null && replayed.projectId === projectId) {
				assertSameReplayedMessage(replayed, body.message);
				return turnCreatedResponseOf(replayed, body.chatId, null);
			}
		}

		// Product rule: one conversation at a time uses the project. The refusal
		// comes before the credit hold, so no hold exists.
		const busyChatId = await this.turns.findBusyChatId(projectId);
		if (busyChatId !== null && busyChatId !== body.chatId) {
			throw new BuilderOtherChatBusyError(busyChatId);
		}

		// A paused approval card must be answered before a new turn starts;
		// a paused question is answered by `answers` or by the message text.
		const waitingTurn = await this.turns.findWaitingForUser(projectId);
		if (
			waitingTurn?.status === "waiting_for_approval" &&
			body.approval === undefined
		) {
			throw new BuilderApprovalPendingError();
		}

		// The Plan toggle of the composer; a client without it builds.
		// An approval or secret response answers a paused build call, so it always
		// stays a build turn. A plan turn would drop that call as a mode switch.
		const mode =
			body.approval === undefined && body.secretAnswer === undefined
				? (body.mode ?? "build")
				: "build";
		await this.assertActionAllowed(scope, projectId, body.action, mode);

		const turnId = randomUUID();
		// A pre-written first message (project create) keeps its id; every
		// other turn mints a fresh row id here.
		const messageId = options.existingMessageId ?? randomUUID();
		const defaultModel = this.v2Env.V2_DEFAULT_MODEL ?? null;
		const harness = HARNESS_BY_ENV[this.v2Env.V2_HARNESS];
		const subject = meteringSubjectFrom(scope);

		// Product rule: the first turn of a chat locks its model tier. A tier
		// switch loses the prompt cache and can break the thinking signatures.
		// A Fast switch stays in the tier: the gateway accepts the old thinking
		// blocks, but Fast has its own cache, so the next message pays one
		// cache write (measured). The refusal comes before the credit hold.
		// LIMIT: two first sends of one empty chat at the same instant both read
		// no lock. The second parks and runs on its own model. Upgrade: read the
		// lock again after the turn row insert, and fail and refund the loser.
		const lockedModel = await this.turns.findLockedModelByChat(body.chatId);
		// A locked chat with a retired model shows `legacy` in the UI; echoing it keeps `lockedModel`.
		const pickedTierKey =
			lockedModel !== null && body.model === LEGACY_BUILDER_MODEL_KEY
				? undefined
				: body.model;
		let pickedRawModel: string | undefined;
		if (pickedTierKey !== undefined) {
			const mapped = resolvePublicBuilderModelId(pickedTierKey);
			if (mapped === null) {
				throw modelDeniedError();
			}
			pickedRawModel = mapped;
		}
		if (lockedModel !== null) {
			if (
				pickedRawModel !== undefined &&
				baseModelIdOf(pickedRawModel) !== baseModelIdOf(lockedModel)
			) {
				throw new ConflictException({
					code: "V2_MODEL_LOCKED",
					message:
						"This conversation keeps the model of its first message. Start a new conversation to use another model",
				});
			}
			// A lock without a price row answers V2_MODEL_RETIRED, not V2_MODEL_DENIED.
			if (
				(pickedRawModel === undefined || pickedRawModel === lockedModel) &&
				llmModelPrice(lockedModel) === undefined
			) {
				throw new ConflictException({
					code: "V2_MODEL_RETIRED",
					message:
						"The model of this conversation is no longer available. Start a new conversation",
				});
			}
		}
		const isPaidOwner = await this.paidOwners.isPaidOwner(
			subjectPayer(subject),
		);
		const isStandardModelsOnly = !isPaidOwner;
		// A send with no model (the MCP `send_prompt` tool) runs on the lock.
		// With no lock, a payer that is not a paid owner never falls to a premium V2_DEFAULT_MODEL.
		const model = resolvePickableModel(
			pickedTierKey,
			lockedModel ??
				(isStandardModelsOnly ? STANDARD_MODEL_IDS[0] : defaultModel),
			(await this.settings.get()).v2DisabledModels,
			isStandardModelsOnly,
		);
		// A waiting card continues the paused process on its start model (runtime
		// `pausedModel`). A Fast change now runs and bills on the old model.
		if (
			waitingTurn !== null &&
			pickedRawModel !== undefined &&
			pickedRawModel !== (lockedModel ?? defaultModel)
		) {
			throw new ConflictException({
				code: "V2_MODEL_LOCKED",
				message:
					"Answer the waiting card first. Then you can turn Fast mode on or off",
			});
		}

		// The monthly cap refuses before the hold: the pool could pay, the
		// cap could not — buying credits is not the fix.
		const caps = await this.caps.findByProjectId(projectId);
		if (
			caps?.monthlyCapCredits != null &&
			(await this.metering.monthlySpendCredits(
				projectId,
				monthStartUtc(new Date()),
			)) >= caps.monthlyCapCredits
		) {
			throw new ForbiddenException({
				code: "PROJECT_CREDIT_CAP_REACHED",
				details: { cap: "monthly" },
				message: "This project reached its monthly credit cap",
			});
		}

		// A runaway client holding many open turns would drain the pool;
		// three reserved sessions per actor is the hard stop.
		// LIMIT: the cap counts per actor, so N editors of one pool run 3N turns. Upgrade: a cap per payer.
		if (
			(await this.metering.countReservedByActor(
				"agent_session",
				scope.actorUserId,
			)) >= MAX_ACTIVE_TURNS_PER_ACTOR
		) {
			throw new HttpException(
				{
					code: "TOO_MANY_ACTIVE_TURNS",
					message: "Too many turns are running for this user",
				},
				HttpStatus.TOO_MANY_REQUESTS,
			);
		}

		const estimate = await this.estimateTurn(
			projectId,
			model,
			caps?.perTurnCapCredits ?? null,
		);

		// The hold runs before the lock on purpose: a 402 must leave the
		// project lock and the turn tables untouched. InsufficientCreditsError
		// passes through unchanged. GENERATION_BILLING_MODE=off keeps the
		// local dev bypass: no reserve, nothing to refund later.
		const billingOff = env.GENERATION_BILLING_MODE === "off";
		const hold = billingOff
			? null
			: await this.metering.reserveWithReplay("agent_session", subject, {
					attemptRef: turnId,
					chatId: body.chatId,
					credits: estimate.creditsCc,
					idempotencyKey: `builder-turn:${turnId}`,
					messageId,
					model,
					projectId,
				});
		if (billingOff) {
			this.logger.log("billing.off", { turnId });
		}

		let lockHeld = false;
		let rowCreated = false;
		try {
			const session = await this.ensureSession(
				scope,
				projectId,
				body.chatId,
				harness,
				model,
			);
			// A fix turn can pause on an approval or question card. Carry the fix target
			// forward when the user approves or answers, never when the user denies approval.
			const inheritedSecurityFix =
				body.securityFix === undefined &&
				waitingTurn !== null &&
				body.approval?.approved !== false
					? (() => {
							const parsed = builderTurnSpecSchema
								.pick({ securityFix: true })
								.safeParse(waitingTurn.spec);
							return parsed.success ? parsed.data.securityFix : undefined;
						})()
					: undefined;
			const securityFix = body.securityFix ?? inheritedSecurityFix;
			const spec: BuilderTurnSpec = {
				action: body.action,
				answers: body.answers ?? [],
				approval: body.approval,
				attachments: body.attachments ?? [],
				composer: body.composer ?? null,
				message: body.message,
				mode,
				...(body.secretAnswer === undefined
					? {}
					: { secretAnswer: body.secretAnswer }),
				...(securityFix === undefined ? {} : { securityFix }),
				targets: body.targets ?? [],
				thinking: body.thinking ?? "balanced",
			};

			// The row check is the fast path; the lock is authoritative. The
			// unique index is the last guard for a create/promote race.
			const active = await this.turns.findActiveForProject(projectId);
			// A parked `waiting` row means an earlier promote stranded the
			// queue. A new submit must park behind it, never jump the slot.
			const oldestWaiting =
				active === null ? await this.turns.findOldestWaiting(projectId) : null;
			// Product rule: two conversations can pass the first check at the same
			// time. The loser must not park behind the other conversation. The
			// catch below refunds the hold. No row and no lock exist yet.
			// One window stays: the other conversation holds the lock and has no row yet. This turn then parks and runs later, which is safe.
			const blockingChatId = (active ?? oldestWaiting)?.chatId ?? null;
			if (blockingChatId !== null && blockingChatId !== body.chatId) {
				throw new BuilderOtherChatBusyError(blockingChatId);
			}
			const acquired =
				active === null &&
				oldestWaiting === null &&
				(await this.lock.acquire(projectId, turnId, TURN_LOCK_TTL_MS));
			lockHeld = acquired;

			if (!acquired && active === null && oldestWaiting === null) {
				// The busy lock holder is not a turn row. A `restore:` or `wake:`
				// prefix marks a running restore or sandbox wake. Neither promotes
				// a waiting turn, so a parked row would strand. Answer a 409.
				const holder = await this.lock.holder(projectId);
				if (
					holder?.startsWith(RESTORE_LOCK_HOLDER_PREFIX) ||
					holder?.startsWith(WAKE_LOCK_HOLDER_PREFIX)
				) {
					throw new ConflictException({
						code: BUILDER_TURN_ACTIVE_ERROR_CODE,
						message: "A restore or a sandbox wake is running for this project",
					});
				}
			}

			const status: "queued" | "waiting" = acquired ? "queued" : "waiting";

			const created = await this.turns.create({
				chatId: body.chatId,
				harness,
				id: turnId,
				messageId,
				model,
				organizationId: scope.kind === "org" ? scope.organizationId : null,
				projectId,
				requestKey: options.requestKey ?? turnId,
				sessionId: session.id,
				spec,
				status,
				// `builder_turns.user_id` holds the actor (workspaces-sharing.md 4).
				userId: scope.actorUserId,
			});
			// Whole ms: the task payload schema takes an integer, and Fastify
			// counts the request time with decimals.
			const apiCreateMs =
				options.requestStartedAt === undefined
					? null
					: Math.round(Date.now() - options.requestStartedAt);

			if (created.replayed) {
				// The requestKey matched an earlier row: adopt it. The fresh hold
				// is keyed on the NEW turn id, so it must go back. `refund` is
				// idempotent on an already-refunded event, so the catch path may
				// safely retry it when this call itself fails.
				if (lockHeld) {
					await this.lock.release(projectId, turnId);
				}
				if (hold !== null) {
					await this.metering.refund(
						hold.event.id,
						"builder_turn_create_replayed",
					);
				}
				// `rowCreated` stays false: this call made no row, so a refusal here marks no row failed.
				assertSameReplayedMessage(created.turn, body.message);
				return turnCreatedResponseOf(created.turn, body.chatId, estimate);
			}
			rowCreated = true;

			if (options.existingMessageId === undefined) {
				await this.chats.insertTurnUserMessage({
					action: body.action,
					attachments: body.attachments,
					chatId: body.chatId,
					composer: body.composer,
					id: messageId,
					targets: body.targets,
					text: body.message,
					turnId: created.turn.id,
				});
				// The Cloud tab "Try again" is behind a flag. So each new message also
				// starts a failed or missing backend again. No wait: the turn starts now.
				// Product rule: a free owner gets 0 backends. Skip before `BackendsService`
				// takes the payer advisory lock. `BACKEND_LIMIT_OFF` keeps the staging bypass.
				// LIMIT: a paid owner at their backend cap still runs the locked count on each message. Upgrade: skip a refused project.
				if (isPaidOwner || this.v2Env.BACKEND_LIMIT_OFF === true) {
					void this.backends
						.provisionBackend(projectId, {
							// The turn route reads no country; null picks the default region.
							countryCode: null,
							// The payer decides the backend slot: the project owner columns.
							...projectOwnerColumns(scope),
						})
						.catch((error: unknown) => {
							// A payer with no free backend slot is a product rule, not a
							// failure: `BackendsService` already logged it.
							if (!(error instanceof BackendLimitReachedError)) {
								this.logger.error(
									`Backend provisioning failed for project ${projectId}: ${getErrorMessage(error)}`,
								);
							}
						});
				}
			} else {
				// The create transaction already wrote the user message; only the
				// turn link is missing.
				await this.chats.attachTurnToMessage({
					chatId: body.chatId,
					messageId,
					turnId: created.turn.id,
				});
			}

			if (!acquired) {
				await this.recordTurnAudit(
					"turn.start",
					scope.actorUserId,
					created.turn,
					options.ip ?? null,
					{ queued: true },
				);
				if (oldestWaiting !== null) {
					// The slot is free but a row is parked ahead. Promote it now;
					// no terminal event may come.
					await this.promoter
						.promoteNext(projectId)
						.catch((promoteError: unknown) => {
							this.logger.warn(
								`Turn promotion on a stranded queue failed for ${projectId}: ${
									promoteError instanceof Error
										? promoteError.message
										: String(promoteError)
								}`,
							);
						});
				}
				return turnCreatedResponseOf(created.turn, body.chatId, estimate);
			}

			const handle = await this.starter.start({
				actorUserId: scope.actorUserId,
				apiCreateMs,
				organizationId: scope.kind === "org" ? scope.organizationId : null,
				projectId,
				turnId: created.turn.id,
			});
			await this.recordTurnAudit(
				"turn.start",
				scope.actorUserId,
				created.turn,
				options.ip ?? null,
				{ queued: false },
			);
			if (handle.runner === "host") {
				// The relay reads a host turn from Redis by its turn id.
				return turnCreatedResponseOf(
					{ ...created.turn, runner: "host" },
					body.chatId,
					estimate,
				);
			}
			await this.turns.setTriggerRunId(created.turn.id, handle.runId);

			return turnCreatedResponseOf(
				{ ...created.turn, triggerRunId: handle.runId },
				body.chatId,
				estimate,
			);
		} catch (error) {
			await this.compensateFailedCreate(
				projectId,
				turnId,
				hold?.event.id ?? null,
				{ lockHeld, rowCreated },
				error,
			);
			throw error;
		}
	}

	/**
	 * `POST /v2/projects/:id/turns/:turnId/cancel`. Idempotent: a terminal
	 * row answers its current status. A `waiting` or paused
	 * `waiting_for_*` row flips straight to `canceled`. A paused one also
	 * clears the chat resume state. An active row goes through
	 * `cancelling`, a best-effort remote cancel, and a bounded settle wait
	 * before the final CAS. `ip` is the client IP for the `turn.cancel`
	 * audit row.
	 */
	async cancel(
		scope: ProjectScope,
		projectId: string,
		turnId: string,
		ip: string,
	): Promise<CancelTurnResponse> {
		const turn = await this.requireScopedTurn(scope, projectId, turnId);
		const next = nextStatusForCancel(turn.status);

		// Idempotent: a terminal row answers current truth (like V1 stopAttempt).
		if (next === null) {
			return { status: turn.status, turnId: turn.id };
		}

		if (next === "canceled") {
			// A parked row has no run and no lock; nothing must die first.
			// A paused row is the same: the pause already ended the run.
			const moved = await this.turns.transition(
				turn.id,
				["waiting", "waiting_for_answer", "waiting_for_approval"],
				"canceled",
			);
			if (moved) {
				await this.recordTurnAudit("turn.cancel", scope.actorUserId, turn, ip, {
					fromStatus: turn.status,
				});
				if (
					turn.chatId !== null &&
					(turn.status === "waiting_for_answer" ||
						turn.status === "waiting_for_approval")
				) {
					// LIMIT: a canceled question drops the agent memory of the
					// chat; the next turn starts a cold session. Upgrade:
					// submit a cancelled tool result on the next turn.
					await this.sessions.clearResumeState(turn.chatId);
				}
				await this.closeCanceledHold(scope, turn);
				return { status: "canceled", turnId: turn.id };
			}
			// Lost a race (a promotion landed between read and CAS): answer
			// the row's current truth instead of spinning.
			const current = await this.turns.findById(turn.id);
			return {
				status: current?.status ?? "waiting",
				turnId: turn.id,
			};
		}

		// `cancelling` rows skip the CAS: a retried cancel re-runs the settle.
		const movedToCancelling =
			turn.status === "cancelling" ||
			(await this.turns.transition(
				turn.id,
				[...CANCELLABLE_TURN_STATUSES],
				"cancelling",
			));

		if (!movedToCancelling) {
			const current = await this.turns.findById(turn.id);
			return {
				status: current?.status ?? turn.status,
				turnId: turn.id,
			};
		}
		// One row per user cancel: the request that wins the `cancelling` CAS
		// writes it before the remote cancel can throw. A retry finds
		// `cancelling` and writes no second row. `turn.end` holds the outcome.
		if (turn.status !== "cancelling") {
			await this.recordTurnAudit("turn.cancel", scope.actorUserId, turn, ip, {
				fromStatus: turn.status,
			});
		}

		const handle = runHandleOf(turn);
		if (handle !== null) {
			await this.starter.cancel(turn.id, handle);
			// The run is dead or dying; its proxy token must die with it, or a
			// leftover sandbox process keeps spending the run cap.
			await this.revokeRunToken(runIdOf(turn.id, handle));
		}

		// A host turn has no Trigger run id, so the wait polls its row.
		await this.waitForCancelSettled(turn.id, turn.triggerRunId);

		// Release before the terminal flip per the issue order: the compare-
		// and-delete makes a stale holder's release a no-op.
		await this.lock.release(projectId, turn.id);

		const finalized = await this.turns.transition(
			turn.id,
			["cancelling"],
			"canceled",
		);
		if (finalized) {
			// The run lost this CAS, so it writes no `turn.end`. The actor is
			// the turn creator, as in the row that the task writes.
			await this.recordTurnAudit("turn.end", turn.userId, turn, null, {
				status: "canceled",
			});
			// Product rule: the run closes its hold before its wip commit. If the hold is
			// still reserved here, sum `llm_proxy_requests` and settle real spend; refund
			// only when zero tokens were spent and no unpriced gateway rows exist.
			await this.closeCanceledHold(scope, turn);
		}

		await this.promoter
			.promoteNext(projectId, turn.id)
			.catch((error: unknown) => {
				this.logger.warn(
					`Turn promotion after cancel failed for ${projectId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});

		const current = await this.turns.findById(turn.id);
		return {
			status: current?.status ?? "canceled",
			turnId: turn.id,
		};
	}

	/**
	 * Stream-route access check: the project must be a scoped `v2_app` and
	 * the turn must belong to it. Returns the row for the relay.
	 */
	async assertStreamAccess(
		scope: ProjectScope,
		projectId: string,
		turnId: string,
	): Promise<BuilderTurnRow> {
		return this.requireScopedTurn(scope, projectId, turnId);
	}

	/**
	 * `GET /v2/projects/:id/turns/estimate`. The hold that the next turn on
	 * the deploy default model reserves: the same `estimateTurn` that
	 * `create` runs, with no write. 404 for a project that is out of scope
	 * or not V2. `payer` names the pool the turn spends, which can be
	 * another user's pool (workspaces-sharing.md 4), so the composer locks on it.
	 */
	async estimate(
		scope: ProjectScope,
		projectId: string,
	): Promise<TurnEstimateResponse> {
		const engine = await this.projects.findEngineByIdForScope(scope, projectId);
		if (engine !== "v2_app") {
			throw new NotFoundException();
		}

		const caps = await this.caps.findByProjectId(projectId);
		const estimate = await this.estimateTurn(
			projectId,
			this.v2Env.V2_DEFAULT_MODEL ?? null,
			caps?.perTurnCapCredits ?? null,
		);
		const payer = subjectPayer(meteringSubjectFrom(scope));
		const balance = await this.credits.getSettledBalance(payer);
		return {
			estimate: wholeCreditEstimateOf(estimate),
			payer: {
				isActor: creditPayerOf(payer, scope.actorUserId).isActor,
				// The reserve admission refuses at a settled balance of 0 or less.
				outOfCredits: balance.settledBalance <= 0,
				// The reserve admission also refuses a pool with no Starter pass while the switch is on.
				starterPassRequired: balance.starterPassRequired,
			},
		};
	}

	/** The project's currently active turn (for `turns/active/stream`). */
	async findActiveTurn(
		scope: ProjectScope,
		projectId: string,
	): Promise<BuilderTurnRow | null> {
		const engine = await this.projects.findEngineByIdForScope(scope, projectId);
		if (engine !== "v2_app") {
			throw new NotFoundException();
		}

		return this.turns.findActiveForProject(projectId);
	}

	/**
	 * `GET /v2/projects/:id/turns/active`. The builder page polls it every 5 s
	 * to show a turn or a commit of another client, such as the MCP tools.
	 * `busyChatId` names the conversation that holds the project, so another
	 * conversation can lock its composer before a send.
	 * The same 404 as `findActiveTurn` comes before the head read.
	 */
	async activeTurnState(
		scope: ProjectScope,
		projectId: string,
	): Promise<ActiveTurnStateResponse> {
		const turn = await this.findActiveTurn(scope, projectId);
		const branch = await this.commits.findBranch(projectId);
		return {
			activeTurnId: turn?.id ?? null,
			busyChatId: await this.turns.findBusyChatId(projectId),
			headSha: branch?.headSha ?? null,
		};
	}

	/**
	 * Called by the relay when a `done` event arrives: revokes the run's
	 * proxy token and promotes the next waiting turn if the worker already
	 * freed the project lock. Never releases the lock itself: the worker owns
	 * lock release after sandbox cleanup finishes. The row must already read
	 * terminal — a `done` that races the row write skips.
	 */
	async handleTurnEnded(projectId: string, turnId: string): Promise<void> {
		const row = await this.turns.findById(turnId);
		if (!row || row.projectId !== projectId || !isTerminalStatus(row.status)) {
			return;
		}

		// Same rule as cancel: a terminal turn's proxy token must not
		// outlive the run that owned it.
		const handle = runHandleOf(row);
		if (handle !== null) {
			await this.revokeRunToken(runIdOf(row.id, handle));
		}

		// Lock rule: the worker releases its project lock after cleanup finishes.
		// Releasing it here lets the next turn race with sandbox cleanup.
		try {
			if ((await this.lock.holder(projectId)) === turnId) {
				return;
			}
			await this.promoter.promoteNext(projectId);
		} catch (error) {
			this.logger.warn(
				`Turn promotion after done failed for ${projectId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/**
	 * Scope + project + turn-belongs-to-project in one read path. 404 hides
	 * every failure kind on purpose: missing, out of scope, wrong engine,
	 * and cross-project turn ids are indistinguishable to the client.
	 */
	private async requireScopedTurn(
		scope: ProjectScope,
		projectId: string,
		turnId: string,
	): Promise<BuilderTurnRow> {
		const engine = await this.projects.findEngineByIdForScope(scope, projectId);
		if (engine !== "v2_app") {
			throw new NotFoundException();
		}

		const turn = await this.turns.findById(turnId);
		if (!turn || turn.projectId !== projectId) {
			throw new NotFoundException();
		}

		return turn;
	}

	/**
	 * Refuses a clone tag with 400 V2_ACTION_NOT_ALLOWED before the credit hold.
	 * `capture_site` exists only in a build turn of a `web-app` project
	 * (`BuilderHostToolRegistry.build`), so a mobile or desktop clone cannot run.
	 */
	private async assertActionAllowed(
		scope: ProjectScope,
		projectId: string,
		action: CreateTurnRequest["action"],
		mode: BuilderTurnSpec["mode"],
	): Promise<void> {
		if (action?.kind !== "clone_site") {
			return;
		}
		if (!isActionAllowedInMode(action, mode)) {
			throw new BadRequestException({
				code: "V2_ACTION_NOT_ALLOWED",
				message: "Clone website needs a build turn",
			});
		}
		const project = await this.projects.findByIdForScope(scope, projectId);
		// The same check as the `siteClone` tool set of the host tool registry.
		if (project?.framework !== TEMPLATE_PROFILES.web.framework) {
			throw new BadRequestException({
				code: "V2_ACTION_NOT_ALLOWED",
				message: "Clone website needs a web project",
			});
		}
	}

	/**
	 * Finds or creates the chat's `builder_sessions` row. A raced
	 * double-create hits `builder_sessions_chatId_uq`; the loser adopts the
	 * winner's row.
	 */
	private async ensureSession(
		scope: ProjectScope,
		projectId: string,
		chatId: string,
		harness: HarnessKind,
		model: string | null,
	): Promise<BuilderSessionRow> {
		const existing = await this.sessions.findByChatId(chatId);
		if (existing) {
			return existing;
		}

		try {
			return await this.sessions.create({
				chatId,
				harness,
				model,
				projectId,
				templateVersion: null,
				// Owner columns: the session belongs to the project, not to the sender.
				...projectOwnerColumns(scope),
			});
		} catch (error) {
			if (!isUniqueViolation(error)) {
				throw error;
			}
			const raced = await this.sessions.findByChatId(chatId);
			if (raced) {
				return raced;
			}
			throw error;
		}
	}

	/**
	 * Sizes the create hold: the median of the last settled `agent_session`
	 * events, or the fixed default when none exists. The result is clamped
	 * to the registry floor/ceiling and the per-turn cap. An outlier history
	 * cannot lock up more than the cap allows. `perTurnCapCredits` is the
	 * caps-row field `create` already read; null means the plan default. A
	 * model with no price row is a deploy error: it answers 503
	 * `V2_MODEL_UNPRICED`, the same answer the LLM proxy gives.
	 */
	private async estimateTurn(
		projectId: string,
		modelId: string | null,
		perTurnCapCredits: number | null,
	): Promise<TurnEstimate> {
		const median = await this.metering.medianSettledCredits(
			projectId,
			"agent_session",
			10,
		);
		const perTurnCap = perTurnCapCredits ?? DEFAULT_PER_TURN_CAP_CREDITS;
		// The floor wins over a sub-floor cap: the reserve needs its minimum
		// collateral, and the runtime cap check stops the turn at once.
		const upperBound = Math.max(
			Math.min(AGENT_SESSION_RESERVE_CEILING_CREDITS, perTurnCap),
			AGENT_SESSION_RESERVE_FLOOR_CREDITS,
		);
		const creditsCc = Math.min(
			Math.max(
				median ?? TURN_HOLD_DEFAULT_CREDITS,
				AGENT_SESSION_RESERVE_FLOOR_CREDITS,
			),
			upperBound,
		);
		let multiplier = 1;
		const defaultModel = this.v2Env.V2_DEFAULT_MODEL;
		if (modelId !== null && defaultModel !== undefined) {
			try {
				multiplier = harnessModelMultiplier(modelId, defaultModel);
			} catch (error) {
				// No price row is a deploy error, not a user error; the LLM
				// proxy answers 503 for the same case.
				throw new ServiceUnavailableException(
					{
						code: "V2_MODEL_UNPRICED",
						message: "The selected model is not configured",
					},
					{ cause: error },
				);
			}
		}
		return {
			basis: median === null ? "fixed" : "history",
			creditsCc,
			modelId,
			multiplier,
		};
	}

	/**
	 * Undoes a failed `create` in reverse order: mark a written row failed
	 * only while it is still `queued` or `waiting`, release the lock, refund
	 * the hold, then let a waiting turn try for the freed slot. If a worker
	 * already claimed the row (`running` or terminal), skip lock release and
	 * refund so the live run keeps its resources. No step may mask the real
	 * error. `holdEventId` is null under GENERATION_BILLING_MODE=off: no
	 * reserve exists, so the refund step is skipped.
	 */
	private async compensateFailedCreate(
		projectId: string,
		turnId: string,
		holdEventId: string | null,
		flags: {
			lockHeld: boolean;
			rowCreated: boolean;
		},
		error: unknown,
	): Promise<void> {
		if (flags.rowCreated) {
			// Narrow CAS: never kill a turn that a worker already claimed as `running`.
			let failed = false;
			try {
				failed = await this.turns.transition(
					turnId,
					["queued", "waiting"],
					"failed",
					{
						completedAt: new Date(),
						error:
							error instanceof Error ? error.message : "Turn create failed",
						failureCode: "create_failed",
						failureKind: "internal",
						failureProvider: null,
						failureProviderMessage: null,
						failureRequestId: null,
						failureSource: "api",
						sentryEventId: null,
					},
				);
			} catch (failError) {
				this.logger.warn(
					`Marking turn ${turnId} failed errored: ${
						failError instanceof Error ? failError.message : String(failError)
					}`,
				);
				return;
			}
			if (!failed) {
				this.logger.warn(
					`Turn ${turnId} already left queued/waiting; skipping create compensation`,
				);
				return;
			}
		}

		const compensations: Array<Promise<unknown>> = [];
		if (flags.lockHeld) {
			compensations.push(this.lock.release(projectId, turnId));
		}
		if (holdEventId !== null) {
			// `refund` is idempotent on an already-refunded event, so a
			// replayed create's earlier refund does not make this second
			// call throw.
			compensations.push(
				this.metering.refund(holdEventId, "builder_turn_create_failed"),
			);
		}
		const results = await Promise.allSettled(compensations);
		for (const result of results) {
			if (result.status === "rejected") {
				this.logger.error(
					`Turn create compensation failed for ${turnId}`,
					result.reason instanceof Error
						? result.reason.stack
						: String(result.reason),
				);
			}
		}

		if (flags.rowCreated && flags.lockHeld) {
			// The slot is free again; a parked turn may start. A failed promote
			// leaves the row `waiting` — the next terminal event retries.
			await this.promoter
				.promoteNext(projectId, turnId)
				.catch((promoteError: unknown) => {
					this.logger.warn(
						`Turn promotion after create failure for ${projectId}: ${
							promoteError instanceof Error
								? promoteError.message
								: String(promoteError)
						}`,
					);
				});
		}
	}

	/**
	 * Bounded settle wait after a cancel. With a run id, reads the `ui`
	 * stream until a `done` event or the deadline; without one, polls the
	 * row every 500 ms until it reads terminal or the deadline passes.
	 */
	private async waitForCancelSettled(
		turnId: string,
		triggerRunId: string | null,
	): Promise<void> {
		if (triggerRunId) {
			const controller = new AbortController();
			const timeout = setTimeout(
				() => controller.abort(),
				CANCEL_SETTLE_TIMEOUT_MS,
			);
			try {
				for await (const event of this.turnEvents.read(
					triggerRunId,
					controller.signal,
				)) {
					// Any `done` means the run ended; the CAS after this wait
					// settles the true status.
					if (event.type === "done") {
						return;
					}
				}
				return;
			} catch (error) {
				// An aborted wait is the deadline path; a real read error must
				// never block the cancel.
				if (!controller.signal.aborted) {
					this.logger.warn(
						`Cancel settle stream read failed for run ${triggerRunId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
				return;
			} finally {
				clearTimeout(timeout);
			}
		}

		const deadline = Date.now() + CANCEL_SETTLE_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const row = await this.turns.findById(turnId);
			if (!row || isTerminalStatus(row.status)) {
				return;
			}
			await delay(CANCEL_SETTLE_POLL_MS);
		}
	}

	/**
	 * Kills the run's LLM proxy token: the turn ended, so the token must
	 * die even though its 65-minute expiry has not passed. Best-effort — a
	 * Redis failure must not mask the cancel or the promotion.
	 */
	private async revokeRunToken(runId: string): Promise<void> {
		try {
			await this.counters.revokeRun(runId, LLM_PROXY_TOKEN_TTL_SECONDS);
		} catch (error) {
			this.logger.warn(
				`LLM run token revoke failed for ${runId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/**
	 * Closes the still-reserved create hold of a canceled turn; a settled hold
	 * stays paid. Settles real LLM spend from `llm_proxy_requests` when tokens
	 * were spent or unpriced gateway rows exist; refunds only on zero spend.
	 */
	private async closeCanceledHold(
		scope: ProjectScope,
		turn: Pick<BuilderTurnRow, "harness" | "id" | "model">,
	): Promise<void> {
		const event = await this.metering.findByIdempotencyKey(
			`builder-turn:${turn.id}`,
			meteringSubjectFrom(scope),
		);
		if (event?.status !== "reserved") {
			return;
		}

		try {
			const rows = await this.proxyRows.sumByTurn(turn.id);
			// Product rule: never refund tokens the provider already billed.
			if (rows.usdMicros > 0 || rows.unpricedGatewayRows > 0) {
				const usdMicrosPerCredit =
					this.metering.reconciliationUsdMicrosPerCredit(event);
				const credits =
					rows.usdMicros === 0
						? 0
						: usdMicrosToCentiCredits(rows.usdMicros, usdMicrosPerCredit);
				const modelId = turn.model ?? rows.byModel[0]?.model ?? null;
				await this.metering.settle(event.id, {
					costUsdMicros: rows.usdMicros,
					finalCredits: credits,
					model: modelId,
					pricing: "direct",
					pricingSnapshot: {
						modelId,
						source: "llm_proxy_rows",
						table: HARNESS_PRICE_TABLE_VERSION,
						usdMicrosPerCredit,
					},
					provider:
						modelId === null
							? null
							: (llmModelPrice(modelId)?.provider ?? null),
					rawUsage: rows.byModel,
					usage: {
						cacheReadTokens: rows.cacheReadTokens,
						cacheWriteTokens: rows.cacheWriteTokens,
						inputTokens: rows.inputTokens,
						outputTokens: rows.outputTokens,
					},
				});
				if (turn.harness !== null) {
					await this.turns
						.recordUsage(turn.id, {
							cacheReadTokens: rows.cacheReadTokens,
							cacheWriteTokens: rows.cacheWriteTokens,
							credits,
							harness: turn.harness,
							inputTokens: rows.inputTokens,
							model: modelId,
							outputTokens: rows.outputTokens,
						})
						.catch((usageError: unknown) => {
							this.logger.warn(
								`Recording canceled turn usage failed for ${turn.id}: ${
									usageError instanceof Error
										? usageError.message
										: String(usageError)
								}`,
							);
						});
				}
				return;
			}
			await this.metering.refund(event.id, "builder_turn_canceled");
		} catch (error) {
			// The task may have settled the hold between the read and this
			// close: the turn did real work, so the charge stands.
			this.logger.warn(
				`Turn hold close failed for ${turn.id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/**
	 * Writes one audit row about a turn. `record` logs a failed write and
	 * never throws, so the action itself never fails here. The API writes
	 * `turn.end` only when its `cancelling -> canceled` CAS wins. A parked
	 * turn has no run, so its cancel writes no `turn.end`.
	 */
	private recordTurnAudit(
		action: "turn.start" | "turn.cancel" | "turn.end",
		/** The requester for a start or a cancel; the turn creator for an end. */
		actorUserId: string,
		turn: Pick<BuilderTurnRow, "id" | "organizationId" | "projectId">,
		ip: string | null,
		metadata: AuditRecord["metadata"],
	): Promise<void> {
		return this.audit.record({
			action,
			actorUserId,
			ip,
			metadata,
			organizationId: turn.organizationId,
			projectId: turn.projectId,
			targetId: turn.id,
			targetType: "builder_turn",
		});
	}
}

/**
 * Throws 409 REQUEST_KEY_REUSED when a replayed row holds another prompt than `message`.
 * An MCP agent writes its own `requestKey` and can reuse one by mistake. The new prompt then must not drop silently.
 * `create` and the MCP `create_project` replay call it.
 */
export function assertSameReplayedMessage(
	replayed: BuilderTurnRow,
	message: string,
): void {
	// jsonb returns unknown. A spec that does not parse cannot prove the same prompt, so it also refuses.
	const spec = builderTurnSpecSchema
		.pick({ message: true })
		.safeParse(replayed.spec);
	assertSameReplayedPrompt(spec.success ? spec.data.message : null, message);
}

/**
 * The rule of `assertSameReplayedMessage` for a stored prompt text. Null (no stored prompt) also refuses.
 * The MCP `create_project` replay calls it with the first chat message when no turn row exists.
 */
export function assertSameReplayedPrompt(
	storedPrompt: string | null,
	message: string,
): void {
	if (storedPrompt !== message) {
		throw new ConflictException({
			code: "REQUEST_KEY_REUSED",
			message:
				"This requestKey belongs to another prompt. Send the new prompt with a new requestKey",
		});
	}
}

/**
 * The `data-turn-created` payload of a turn. The create route sends it with
 * the hold estimate. The resume route sends it with a null estimate: the
 * browser then knows the turn id after a reload, so Stop can cancel. `mode`
 * comes from the row spec, so a replayed create reports the stored turn.
 */
export function turnCreatedResponseOf(
	turn: BuilderTurnRow,
	chatId: string,
	estimate: TurnEstimate | null,
): CreateTurnResponse {
	const wholeCredits =
		estimate === null ? null : wholeCreditEstimateOf(estimate);
	// jsonb returns unknown, so the spec schema is the boundary. A row from
	// before Plan Mode parses as a build; a bad value leaves the field out.
	const spec = builderTurnSpecSchema.pick({ mode: true }).safeParse(turn.spec);
	return {
		chatId,
		...(wholeCredits === null ? {} : { estimate: wholeCredits }),
		...(spec.success ? { mode: spec.data.mode } : {}),
		runId: turn.triggerRunId,
		status: turn.status,
		// The reconnect route: the create response rides the create
		// route's own stream, so `streamUrl` exists for a reload resume.
		streamUrl: appBuilderRoutes.activeTurnStream(turn.projectId),
		turnId: turn.id,
		...(turn.status === "waiting" ? { queued: true } : {}),
	};
}

/**
 * The contract shape of a hold estimate, in whole credits. Null when no
 * model is configured. Never exposes the raw model id over the API.
 */
function wholeCreditEstimateOf(
	estimate: TurnEstimate,
): TurnEstimateResponse["estimate"] {
	if (estimate.modelId === null) {
		return null;
	}
	return {
		basis: estimate.basis,
		// The hold is in centi-credits (1 credit = 100 cc); the UI shows
		// whole credits.
		credits: Math.ceil(estimate.creditsCc / 100),
		multiplier: estimate.multiplier,
	};
}

/**
 * The run of a row, or null when no run started: a Trigger turn without a
 * run id yet. A host turn always names the host.
 */
function runHandleOf(
	turn: Pick<BuilderTurnRow, "runner" | "triggerRunId">,
): TurnRunHandle | null {
	if (turn.runner === "host") {
		return { runner: "host" };
	}
	return turn.triggerRunId === null
		? null
		: { runId: turn.triggerRunId, runner: "trigger" };
}

/** The run id the turn's proxy token carries; see `hostRunIdOf`. */
function runIdOf(turnId: string, handle: TurnRunHandle): string {
	return handle.runner === "host" ? hostRunIdOf(turnId) : handle.runId;
}
