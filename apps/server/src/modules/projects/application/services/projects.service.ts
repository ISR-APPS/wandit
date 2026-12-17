/**
 * Project use cases: create, list, update, and soft delete. A create saves the first prompt.
 * The first AI reply comes later, from POST /chats/:chatId/ai-stream.
 * ProjectsController, AppProjectsService, and SharedProjectsController call it.
 * It calls ProjectsRepository, MeteringService, ModelPricingService, ProjectTitleService, LifecycleEventsService, and PaidOwnerRepository.
 * A delete also calls DomainsService.releaseProjectDomains and starts the V2 delete task.
 */
import { randomUUID } from "node:crypto";

import {
	BadRequestException,
	Inject,
	Injectable,
	Logger,
	NotFoundException,
	Optional,
} from "@nestjs/common";
import {
	type CreateProjectBody,
	type CreateProjectResponse,
	type FileRef,
	type ListProjectsPageResponse,
	type ListProjectsQuery,
	type ListProjectsResponse,
	type ListSharedProjectsResponse,
	modelForPool,
	type Project,
	type UpdateProjectBody,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";

import { isUserUploadUrl } from "../../../../infrastructure/storage/r2";
import {
	estimateAiChatTokenUsage,
	projectCreationMeteringKey,
	projectCreationReservationAttemptRef,
} from "../../../ai-chat/agent/chat-metering";
import {
	DELETE_APP_PROJECT_TASK_STARTER,
	type DeleteAppProjectTaskStarter,
} from "../../../app-builder/domain/ports/delete-app-project-task-starter";
import { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import { subjectPayer } from "../../../credits/domain/credit-owner";
import { DomainsService } from "../../../domains/application/services/domains.service";
import { LifecycleEventsService } from "../../../lifecycle-events/application/services/lifecycle-events.service";
import { lifecycleEventIdempotencyKey } from "../../../lifecycle-events/domain/lifecycle-event";
import { MeteringService } from "../../../metering/application/services/metering.service";
import { ModelPricingService } from "../../../metering/application/services/model-pricing.service";
import { bundledReservationPendingAttemptRef } from "../../../metering/domain/metering";
import { ModelPriceUnavailableError } from "../../../metering/domain/model-pricing";
import { operationPricing } from "../../../metering/domain/operation-registry";
import {
	PROJECT_NAME_HOOK,
	type ProjectNameHook,
} from "../../domain/ports/project-name-hook.port";
import {
	meteringSubjectFrom,
	type ProjectScope,
} from "../../domain/project-scope";
import { mapProjectRow } from "../../infrastructure/mappers/project.mapper";
import {
	type ProjectQueryRow,
	ProjectsRepository,
} from "../../infrastructure/persistence/projects.repository";
import { ProjectTitleService } from "./project-title.service";

/**
 * Creates, lists, updates, and deletes the projects of a workspace scope.
 * create holds the first chat turn with modelForPool(AI_CHAT_MODEL, isPaidOwner).
 * startBackgroundTitle holds the title call of a V2 create with modelForPool(AI_TITLE_MODEL, isPaidOwner).
 */
@Injectable()
export class ProjectsService {
	private readonly logger = new Logger(ProjectsService.name);

	constructor(
		// `@Inject(...)` means "Nest, give me this dependency."
		@Inject(ProjectsRepository)
		private readonly projectsRepository: ProjectsRepository,
		@Inject(MeteringService)
		private readonly meteringService: MeteringService,
		@Inject(ModelPricingService)
		private readonly modelPricingService: ModelPricingService,
		@Inject(ProjectTitleService)
		private readonly projectTitleService: ProjectTitleService,
		@Inject(LifecycleEventsService)
		private readonly lifecycleEvents: LifecycleEventsService,
		@Inject(PaidOwnerRepository)
		private readonly paidOwners: Pick<PaidOwnerRepository, "isPaidOwner">,
		@Inject(DomainsService)
		private readonly domains: Pick<DomainsService, "releaseProjectDomains">,
		// Absent on a V1 deploy: the module binds null when V2 is off.
		@Optional()
		@Inject(DELETE_APP_PROJECT_TASK_STARTER)
		private readonly deleteAppProjectStarter: DeleteAppProjectTaskStarter | null = null,
		// Absent on a V1 deploy: the module binds null when V2 is off.
		@Optional()
		@Inject(PROJECT_NAME_HOOK)
		private readonly projectNameHook: ProjectNameHook | null = null,
	) {}

	// List the workspace's projects for the dashboard.
	async list(scope: ProjectScope): Promise<ListProjectsResponse> {
		// Map DB rows into API response objects.
		const rows = await this.projectsRepository.listForScope(scope);

		return rows.map(mapProjectRow);
	}

	// Paginated listing behind the native drawer's infinite scroll + search.
	async listPaged(
		scope: ProjectScope,
		query: ListProjectsQuery,
	): Promise<ListProjectsPageResponse> {
		const page = await this.projectsRepository.listPageForScope(scope, query);

		return {
			items: page.items.map(mapProjectRow),
			page: page.page,
			pageSize: page.pageSize,
			total: page.total,
		};
	}

	/**
	 * `GET /api/v2/shared-projects`: projects with a direct grant for the
	 * caller, with the caller's role and the project's workspace.
	 */
	async listShared(actorUserId: string): Promise<ListSharedProjectsResponse> {
		const rows = await this.projectsRepository.listSharedWithActor(actorUserId);

		return {
			projects: rows.flatMap((row) => {
				const project = mapProjectRow(row);

				// No `access` means the owner has no personal org row. GET
				// /api/v1/workspaces of that owner creates it again.
				return project.access ? [{ ...project, access: project.access }] : [];
			}),
		};
	}

	// Load one project if it is accessible in this workspace scope.
	async get(scope: ProjectScope, projectId: string): Promise<Project> {
		const row = await this.projectsRepository.findByIdForScope(
			scope,
			projectId,
		);

		// Nest turns this exception into HTTP 404.
		if (!row) {
			throw new NotFoundException();
		}

		return mapProjectRow(row);
	}

	// Create the project, its first chat, and the first user message.
	async create(
		scope: ProjectScope,
		body: CreateProjectBody,
	): Promise<CreateProjectResponse> {
		// Attachment URLs must be Wandit-hosted assets (contract §10.4) — the
		// composer uploads through /api/v1/attachments first, so anything else
		// is a forged reference. Uploads are actor-owned even in org scope.
		assertWanditHostedAttachments(scope.actorUserId, body.attachments);

		const derivedName = deriveProjectName(body.prompt);
		const projectId = randomUUID();
		const chatId = randomUUID();
		const messageId = randomUUID();
		const usageEvent =
			env.GENERATION_BILLING_MODE === "off"
				? null
				: await this.reserveCreation({
						body,
						chatId,
						messageId,
						projectId,
						scope,
					});

		// Create project + chat + first message in one DB transaction.
		let created: Awaited<
			ReturnType<ProjectsRepository["createWithChatAndFirstMessage"]>
		>;

		try {
			created = await this.projectsRepository.createWithChatAndFirstMessage({
				attachments: body.attachments,
				chatId,
				composer: body.composer,
				messageId,
				name: derivedName,
				prompt: body.prompt,
				projectId,
				scope,
			});
		} catch (error) {
			try {
				if (usageEvent) {
					await this.meteringService.refund(
						usageEvent.id,
						"project_creation_failed",
					);
				}
			} catch (refundError) {
				const message =
					refundError instanceof Error
						? refundError.message
						: String(refundError);
				this.logger.error(
					`Project creation reservation refund failed for ${usageEvent?.id ?? "unknown"}: ${message}`,
				);
			}

			throw error;
		}

		try {
			await this.lifecycleEvents.enqueue({
				event: "first_prompt_sent",
				idempotencyKey: lifecycleEventIdempotencyKey(
					"first_prompt_sent",
					scope.actorUserId,
				),
				userId: scope.actorUserId,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.logger.error(
				`First prompt lifecycle enqueue failed for user ${scope.actorUserId}: ${message}`,
			);
		}

		// The transaction has committed. Title generation is best-effort and must
		// never add latency or failure to the create response.
		void this.startBackgroundTitle({
			attachments: body.attachments,
			derivedName,
			projectId: created.projectId,
			prompt: body.prompt,
			scope,
			usageEventId: usageEvent?.id,
		}).catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			this.logger.warn(`Background project title update failed: ${message}`);
		});

		// The frontend can now open the workspace and start AI streaming separately.
		return {
			chatId: created.chatId,
			projectId: created.projectId,
		};
	}

	private async reserveCreation(input: {
		body: CreateProjectBody;
		chatId: string;
		messageId: string;
		projectId: string;
		scope: ProjectScope;
	}) {
		const subject = meteringSubjectFrom(input.scope);
		// Product rule (founder, 2026-11-22): a pool with no top-up of 10 USD or more runs only the standard models.
		// The first chat stream adopts this hold, so AiChatService.prepareStream names the same model.
		const chatModel = modelForPool(
			env.AI_CHAT_MODEL,
			await this.paidOwners.isPaidOwner(subjectPayer(subject)),
		);
		const estimate = await this.estimateCreationCredits(
			input.body,
			input.messageId,
			chatModel,
		);

		return this.meteringService.reserve("chat", subject, {
			attemptRef: projectCreationReservationAttemptRef(input.projectId),
			chatId: input.chatId,
			credits: estimate.credits,
			estimatedCostUsdMicros: estimate.costUsdMicros,
			idempotencyKey: projectCreationMeteringKey(input.projectId),
			messageId: input.messageId,
			model: chatModel,
		});
	}

	/** `chatModel` is the gateway id of the hold: modelForPool(AI_CHAT_MODEL, isPaidOwner). */
	private async estimateCreationCredits(
		body: CreateProjectBody,
		messageId: string,
		chatModel: string,
	): Promise<{ costUsdMicros: number | null; credits: number }> {
		const modelBoundMessage = {
			id: messageId,
			parts: [
				...(body.attachments ?? []).map((attachment) => ({
					...(attachment.filename ? { filename: attachment.filename } : {}),
					mediaType: attachment.mediaType,
					type: "file",
					url: attachment.url,
				})),
				...(body.prompt.trim().length > 0
					? [{ state: "done", text: body.prompt, type: "text" }]
					: []),
			],
			role: "user",
		};

		try {
			const quote = await this.modelPricingService.quoteTokenUsage(
				chatModel,
				estimateAiChatTokenUsage([modelBoundMessage]),
			);

			return {
				costUsdMicros: quote.costUsdMicros,
				credits: Math.max(
					operationPricing("chat").reserveFloorCredits,
					quote.credits,
				),
			};
		} catch (error) {
			if (!(error instanceof ModelPriceUnavailableError)) {
				throw error;
			}

			this.logger.warn(
				`Chat pricing unavailable for project creation (${chatModel}); reserving the registry floor`,
			);

			return {
				costUsdMicros: null,
				credits: operationPricing("chat").reserveFloorCredits,
			};
		}
	}

	/**
	 * Best-effort background rename: generates a title and writes it while the
	 * row still carries `derivedName`. With no `usageEventId` and billing on, it
	 * first reserves one chat hold. A failed hold keeps `derivedName` and runs no LLM call.
	 * A title failure falls back to `derivedName`. Only the name write or the hold
	 * completion in generate rejects, so every caller attaches `.catch`.
	 * The `expectedName` guard makes a manual rename win. A written title of a
	 * V2 app also starts the sync of the code email sender name.
	 */
	async startBackgroundTitle(input: {
		attachments: CreateProjectBody["attachments"];
		derivedName: string;
		projectId: string;
		prompt: string;
		scope: ProjectScope;
		/** The creation hold of a V1 create. A V2 create sends none. */
		usageEventId?: string;
	}): Promise<void> {
		let usageEventId = input.usageEventId;

		// Product rule: a V2 create has no creation charge, so the title call gets its own chat hold.
		// The idempotency key prevents a second debit when the call repeats.
		if (usageEventId === undefined && env.GENERATION_BILLING_MODE !== "off") {
			const holdKey = `project-title:${input.projectId}`;

			try {
				const subject = meteringSubjectFrom(input.scope);
				// Product rule (founder, 2026-11-22): a pool with no top-up of 10 USD or more runs only the standard models.
				// ProjectTitleService reads the same payer, so the hold names the model that runs.
				const holdModel = modelForPool(
					env.AI_TITLE_MODEL,
					await this.paidOwners.isPaidOwner(subjectPayer(subject)),
				);
				const hold = await this.meteringService.reserve("chat", subject, {
					attemptRef: bundledReservationPendingAttemptRef(holdKey),
					credits: operationPricing("chat").reserveFloorCredits,
					estimatedCostUsdMicros: null,
					idempotencyKey: holdKey,
					model: holdModel,
					projectId: input.projectId,
				});
				usageEventId = hold.id;
			} catch (error) {
				this.logger.warn(
					`Project title hold failed for ${input.projectId}, the derived name stays: ${getErrorMessage(error)}`,
				);
				return;
			}
		}

		const generatedTitle = await this.projectTitleService.generate({
			attachments: input.attachments,
			fallbackTitle: input.derivedName,
			organizationId:
				input.scope.kind === "org" ? input.scope.organizationId : null,
			payer: subjectPayer(meteringSubjectFrom(input.scope)),
			prompt: input.prompt,
			usageEventId,
			userId: input.scope.actorUserId,
		});

		if (generatedTitle === input.derivedName) {
			return;
		}

		// expectedName makes this a single atomic guard: a manual rename that lands
		// first wins, and the background title update becomes a no-op.
		const row = await this.projectsRepository.updateByIdForScope(
			input.scope,
			input.projectId,
			{ name: generatedTitle },
			{ expectedName: input.derivedName },
		);

		// Null means that a manual rename came first. That rename started the sync.
		if (row) {
			await this.syncProjectName(row);
		}
	}

	// Update editable project fields. A new name of a V2 app also starts the
	// sync of the code email sender name.
	async update(
		scope: ProjectScope,
		projectId: string,
		body: UpdateProjectBody,
	): Promise<Project> {
		if (body.logoUrl !== undefined && body.logoUrl !== null) {
			// Logo uploads are actor-owned even in org scope.
			this.assertValidLogoUrl(scope.actorUserId, body.logoUrl);
		}

		const row = await this.projectsRepository.updateByIdForScope(
			scope,
			projectId,
			body,
		);

		// Missing or not owned both become 404.
		if (!row) {
			throw new NotFoundException();
		}

		if (body.name !== undefined) {
			await this.syncProjectName(row);
		}

		return mapProjectRow(row);
	}

	// Product rule: the sign-up code email of a V2 app shows the project name
	// as its sender. The name is already stored, so a failed start only logs.
	private async syncProjectName(row: ProjectQueryRow): Promise<void> {
		if (row.engine !== "v2_app" || this.projectNameHook === null) {
			return;
		}

		try {
			await this.projectNameHook.onProjectNameChanged(row.id);
		} catch (error) {
			// LIMIT: after a failed start, the sender name is stale until the next rename or publish. Upgrade: a sweep that compares the names.
			this.logger.error(
				`Sender name sync start failed for ${row.id}: ${getErrorMessage(error)}`,
			);
		}
	}

	private assertValidLogoUrl(userId: string, logoUrl: string): void {
		let pathname = "";

		try {
			pathname = new URL(logoUrl).pathname;
		} catch {
			// The shared HTTP schema catches malformed URLs. Keep the service guard
			// defensive for direct callers and unit-level use.
		}

		if (
			!isUserUploadUrl(logoUrl, userId) ||
			!/[.](?:jpe?g|png|webp|gif|avif)$/i.test(pathname)
		) {
			throw new BadRequestException({
				code: "INVALID_LOGO_URL",
				message:
					"Project logo must be a Wandit-uploaded JPEG, PNG, WebP, GIF, or AVIF image",
			});
		}
	}

	/**
	 * Soft-deletes the project (the row stays), releases its custom domains, and starts the V2 cleanup task.
	 * Throws NotFoundException when the scope does not see the project.
	 */
	async delete(scope: ProjectScope, projectId: string): Promise<void> {
		const deleted = await this.projectsRepository.softDeleteByIdForScope(
			scope,
			projectId,
		);

		// Controller returns 204 when this succeeds.
		if (!deleted) {
			throw new NotFoundException();
		}

		// A deleted project must not keep paid Cloudflare hostnames or a live custom host.
		// The soft delete is the user's truth, so a failed release only logs.
		try {
			await this.domains.releaseProjectDomains(projectId);
		} catch (error) {
			this.logger.error(
				`Domain release failed for ${projectId}: ${getErrorMessage(error)}`,
			);
		}

		if (deleted.engine === "v2_app" && this.deleteAppProjectStarter !== null) {
			try {
				await this.deleteAppProjectStarter.start({
					actorUserId: scope.actorUserId,
					organizationId: scope.kind === "org" ? scope.organizationId : null,
					projectId,
				});
			} catch (error) {
				// The soft delete is the user's truth; the cleanup task is
				// best-effort and idempotent on projectId.
				this.logger.error(
					`App-project cleanup start failed for ${projectId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			// LIMIT: a failed task start leaves the sandbox alive until the idle sweep stops it,
			// and the repository until the daily w4p-orphan-sweep task deletes it (7-day window).
			// The R2 objects stay. Upgrade: a sweep that replays the task for soft-deleted v2_app projects.
		}
	}
}

// Reject any attachment reference that is not one of our own R2 objects.
// The origin-and-path check lives in `isUserUploadUrl`; a prefix check
// cannot prove ownership.
export function assertWanditHostedAttachments(
	userId: string,
	attachments: FileRef[] | undefined,
): void {
	for (const attachment of attachments ?? []) {
		if (!isUserUploadUrl(attachment.url, userId)) {
			throw new BadRequestException({
				code: "INVALID_FILE_PART",
				message: "Attachments must be uploaded through Wandit",
			});
		}
	}
}

// Build the first project name from the user's prompt.
export function deriveProjectName(prompt: string): string {
	// Replace newlines/tabs/multiple spaces with one space.
	const normalized = prompt.replace(/\s+/g, " ").trim();

	if (!normalized) {
		return "Untitled project";
	}

	// Short prompts can be used directly.
	if (normalized.length <= 40) {
		return normalized;
	}

	// Prefer to stop at a word boundary.
	const words = normalized.split(" ");
	let name = "";

	for (const word of words) {
		const next = name ? `${name} ${word}` : word;

		if (next.length > 40) {
			break;
		}

		name = next;
	}

	// If the first word is too long, hard cut it.
	return name || normalized.slice(0, 40).trim();
}
