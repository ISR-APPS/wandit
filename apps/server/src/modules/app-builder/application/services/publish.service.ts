/**
 * Application service behind the V2 web app publish routes (WANDIT-178).
 * `publish.controller.ts` and the MCP tools in `mcp-tools.ts` call it.
 * `publish`, `rollback`, and the owner "Publish anyway" write a `queued` `app_builds` row
 * and start the `publish-app` Trigger task. `unpublish` takes the app down at once.
 * It refuses a suspended project, a phishing slug (WANDIT-181), and a non-paid owner.
 * It calls the publish and V1 deployments repositories, the KV pointer writer, and the W4P client.
 * It also calls the commits repository, the credits balance, paid owners, the task starter, and the audit trail.
 */
import {
	ConflictException,
	ForbiddenException,
	Inject,
	Injectable,
	Logger,
	NotFoundException,
	ServiceUnavailableException,
	UnprocessableEntityException,
} from "@nestjs/common";
import {
	APP_PUBLISH_HISTORY_LIMIT,
	type AppBuild,
	type AppBuildErrorCode,
	type AppDeployment,
	type AppLive,
	type AppPublishStatus,
	type AppSlugAvailabilityResponse,
	appHostPointer,
	appWorkerName,
	isGateFindingOverridable,
	type OverridePublishGateBody,
	type PublishAppBody,
	type PublishGateFinding,
	publishGateFindingSchema,
	type RollbackAppBody,
	type UpdateAppSlugBody,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";

import { isR2Configured } from "../../../../infrastructure/storage/r2";
import { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import { CreditsService } from "../../../credits/application/services/credits.service";
import {
	creditPayerOf,
	subjectPayer,
} from "../../../credits/domain/credit-owner";
import { InsufficientCreditsError } from "../../../credits/domain/errors/insufficient-credits.error";
import type { ProjectDomainHook } from "../../../domains/domain/ports/project-domain-hook.port";
import { DomainRoutingService } from "../../../domains/infrastructure/cloudflare/domain-routing.service";
import { isProjectOwner } from "../../../projects";
import {
	meteringSubjectFrom,
	type ProjectScope,
	projectOwnerColumns,
} from "../../../projects/domain/project-scope";
import {
	SlugReservedError,
	SlugTakenError,
} from "../../../sites/domain/errors/site.errors";
import {
	resolveUsableRequestSlug,
	slugForRequest,
	slugifyProjectName,
} from "../../../sites/domain/slugify";
import { DeploymentsRepository } from "../../../sites/infrastructure/persistence/deployments.repository";
import {
	PUBLISH_APP_TASK_STARTER,
	type PublishAppTaskStarter,
} from "../../domain/ports/publish-app-task-starter";
import { findPhishingTerm } from "../../domain/publish-gate/phishing-rules";
import {
	WORKERS_FOR_PLATFORMS_CLIENT,
	type WorkersForPlatformsApi,
} from "../../infrastructure/cloudflare/workers-for-platforms.client";
import { AppCommitsRepository } from "../../infrastructure/persistence/app-commits.repository";
import {
	type AppBuildRow,
	type AppDeploymentRow,
	AppPublishRepository,
	type PublishProjectRow,
} from "../../infrastructure/persistence/app-publish.repository";
import { TEMPLATE_PROFILES } from "../../infrastructure/sandbox/template-profiles";
import { TriggerSyncBackendAuthUrlsTaskStarter } from "../../infrastructure/trigger/trigger-sync-backend-auth-urls-task-starter";
import { AuditEventsService } from "./audit-events.service";

// 30 min without a row change. A run changes the row at the claim and
// before the upload, both within its 900 s `maxDuration`, so a running
// publish never looks stale.
const STALE_LIVE_BUILD_MS = 30 * 60_000;

/** Publish, roll back, unpublish, and read the publish state of one web app. */
@Injectable()
export class PublishService {
	private readonly logger = new Logger(PublishService.name);

	constructor(
		// The Pick types keep each seam at the methods the service needs.
		// A spec passes a plain fake. Nest still injects by the class token.
		@Inject(AppPublishRepository)
		private readonly publish: Pick<
			AppPublishRepository,
			| "findById"
			| "findByRequestKey"
			| "findDeployment"
			| "findLatest"
			| "findLive"
			| "failStaleLive"
			| "findLiveDeployment"
			| "findProject"
			| "insertQueued"
			| "listDeployments"
			| "setTriggerRunId"
			| "transition"
			| "updateActiveDeploymentSlug"
		>,
		@Inject(DeploymentsRepository)
		private readonly deployments: Pick<
			DeploymentsRepository,
			"healStalePending" | "isSlugTakenByOther" | "unpublishActive"
		>,
		@Inject(AppCommitsRepository)
		private readonly appCommits: Pick<
			AppCommitsRepository,
			"findBranch" | "findScopedProject"
		>,
		@Inject(CreditsService)
		private readonly credits: Pick<CreditsService, "getSettledBalance">,
		@Inject(DomainRoutingService)
		private readonly routing: Pick<
			DomainRoutingService,
			"deleteHostPointer" | "isKvConfigured" | "putHostPointer"
		>,
		@Inject(PUBLISH_APP_TASK_STARTER)
		private readonly starter: PublishAppTaskStarter,
		@Inject(AuditEventsService)
		private readonly audit: Pick<AuditEventsService, "record">,
		@Inject(TriggerSyncBackendAuthUrlsTaskStarter)
		private readonly authUrlSync: ProjectDomainHook,
		/** Null when a Cloudflare W4P env value is unset: publish answers 503. */
		@Inject(WORKERS_FOR_PLATFORMS_CLIENT)
		private readonly workers: Pick<
			WorkersForPlatformsApi,
			"deleteScript"
		> | null,
		/** Checks whether the payer topped up enough to publish an app live. */
		@Inject(PaidOwnerRepository)
		private readonly paidOwners: Pick<PaidOwnerRepository, "isPaidOwner">,
	) {}

	/** `GET .../publish`: the live app, the newest attempt, and the history. */
	async status(
		scope: ProjectScope,
		projectId: string,
	): Promise<AppPublishStatus> {
		await this.requireWebApp(scope, projectId);
		await this.healStale(projectId);
		return this.readStatus(scope, projectId);
	}

	/** `GET .../publish/slug-availability`: reports whether this project can use the requested subdomain prefix. */
	async slugAvailability(
		scope: ProjectScope,
		projectId: string,
		slug: string,
	): Promise<AppSlugAvailabilityResponse> {
		await this.requireWebApp(scope, projectId);
		// Check the slug that a publish uses; staging adds "-stg" and rejects reserved bases.
		const publishSlug = resolveUsableRequestSlug(slug, env.SITES_SLUG_SUFFIX);
		if (publishSlug === null) {
			return { available: false, reason: "reserved", slug };
		}
		// Security: block names that look like a login, bank, or wallet page.
		if (findPhishingTerm(publishSlug)) {
			return { available: false, reason: "blocked", slug };
		}
		const taken = await this.deployments.isSlugTakenByOther(
			publishSlug,
			projectId,
		);
		return { available: !taken, reason: taken ? "taken" : null, slug };
	}

	/**
	 * `POST .../publish` and the MCP `publish_app` tool. Writes a `queued` row for the saved head
	 * of `main` and starts the task. A retried request key answers its first build. A key whose
	 * build has another commit or slug answers 409 REQUEST_KEY_REUSED. The web sends a uuid.
	 * The MCP tool sends `mcp:<clientId>:<userId>:<requestKey>`.
	 */
	async publishHead(
		scope: ProjectScope,
		projectId: string,
		body: PublishAppBody,
	): Promise<AppBuild> {
		await this.requireWebApp(scope, projectId);
		const existing = await this.publish.findByRequestKey(
			projectId,
			body.requestKey,
		);
		if (existing) {
			// An MCP agent or web retry must not reuse a key for a different commit or subdomain.
			const headSha = (await this.appCommits.findBranch(projectId))?.headSha;
			const replaySlug =
				body.slug === undefined
					? null
					: (slugForRequest(body.slug, env.SITES_SLUG_SUFFIX) ?? body.slug);
			if (
				existing.commitSha !== headSha ||
				existing.requestedSlug !== replaySlug
			) {
				throw requestKeyReusedError();
			}
			return toApiBuild(existing);
		}
		const requestedSlug = await this.assertPublishable(
			projectId,
			body.slug ?? null,
		);
		this.assertConfigured();
		await this.assertPaidOwner(scope);
		await this.assertBalanceNotNegative(scope);
		// The task builds the saved head of `main`. An app with no saved
		// version has nothing to publish.
		const commitSha = (await this.appCommits.findBranch(projectId))?.headSha;
		if (!commitSha) {
			throw new ConflictException({
				code: "PUBLISH_NO_VERSION",
				message: "Save a version of the app before you publish it",
			});
		}
		const row = await this.queue(scope, projectId, {
			commitSha,
			gateOverride: false,
			requestedSlug,
			requestKey: body.requestKey,
			sourceBuildId: null,
		});
		// A parallel call with the same key wrote its row first. That row can hold another commit or slug.
		if (row.commitSha !== commitSha || row.requestedSlug !== requestedSlug) {
			throw requestKeyReusedError();
		}
		return toApiBuild(row);
	}

	/**
	 * `POST .../publish/rollback`. Writes a `queued` row that uploads the
	 * stored output of an earlier deployment again. Only a row that was live
	 * once (`superseded` or `unpublished`) and that still has a stored output can come back.
	 */
	async rollback(
		scope: ProjectScope,
		projectId: string,
		body: RollbackAppBody,
		ip: string | null,
	): Promise<AppBuild> {
		await this.requireWebApp(scope, projectId);
		const existing = await this.publish.findByRequestKey(
			projectId,
			body.requestKey,
		);
		if (existing) {
			return toApiBuild(existing);
		}
		const target = await this.publish.findDeployment(
			projectId,
			body.deploymentId,
		);
		// The check `deployments_kind_source_ck` sets both columns on an app row;
		// the null test only narrows the type.
		if (!target || target.buildId === null || target.commitSha === null) {
			throw new NotFoundException();
		}
		if (target.status !== "superseded" && target.status !== "unpublished") {
			throw new ConflictException({
				code: "PUBLISH_ROLLBACK_INVALID",
				message: "Only an earlier live version can come back",
			});
		}
		const source = await this.publish.findById(target.buildId);
		if (!source || source.projectId !== projectId) {
			throw new NotFoundException();
		}
		// The prune deletes the stored output of a build outside the newest 20 deployments.
		// A rollback to it would fail late with `source_missing`.
		const origin =
			source.sourceBuildId === null
				? source
				: await this.publish.findById(source.sourceBuildId);
		if (origin === null || origin.storedBytes === null) {
			throw new ConflictException({
				code: "PUBLISH_ROLLBACK_INVALID",
				message: "This version is too old to come back",
			});
		}
		await this.assertPublishable(projectId, null);
		this.assertConfigured();
		await this.assertPaidOwner(scope);
		await this.assertBalanceNotNegative(scope);
		const build = toApiBuild(
			await this.queue(scope, projectId, {
				commitSha: target.commitSha,
				gateOverride: false,
				requestedSlug: null,
				requestKey: body.requestKey,
				// A rollback of a rollback uploads the first stored output again.
				sourceBuildId: source.sourceBuildId ?? source.id,
			}),
		);
		await this.audit.record({
			action: "publish.rollback",
			actorUserId: scope.actorUserId,
			ip,
			metadata: { deploymentId: target.id, sourceBuildId: source.id },
			organizationId: projectOwnerColumns(scope).organizationId,
			projectId,
			targetId: build.id,
			targetType: "app_build",
		});
		return build;
	}

	/**
	 * `POST .../publish/override` ("Publish anyway", WANDIT-190). Builds the
	 * commit of the newest `blocked` attempt again; the task then lets its
	 * overridable findings pass. Only the project owner (design 2.2) may do it,
	 * and only when no finding is a secret, a phishing name, or an ERROR lint.
	 */
	async overrideGate(
		scope: ProjectScope,
		projectId: string,
		body: OverridePublishGateBody,
		ip: string | null,
	): Promise<AppBuild> {
		await this.requireWebApp(scope, projectId);
		const existing = await this.publish.findByRequestKey(
			projectId,
			body.requestKey,
		);
		if (existing) {
			return toApiBuild(existing);
		}
		const project = await this.publish.findProject(projectId);
		// Product rule (WANDIT-190): only the owner takes the risk of an open
		// table. The route guard checks it too; this keeps the service safe alone.
		if (project === null || !actorOwnsProject(scope, project)) {
			throw new ForbiddenException({
				code: "PUBLISH_OVERRIDE_FORBIDDEN",
				message: "Only the owner of the app can publish it anyway",
			});
		}
		const blocked = await this.publish.findById(body.buildId);
		const latest = await this.publish.findLatest(projectId);
		if (
			blocked === null ||
			blocked.projectId !== projectId ||
			blocked.status !== "blocked" ||
			latest?.id !== blocked.id ||
			!isOverridable(parseGateFindings(blocked))
		) {
			throw new ConflictException({
				code: "PUBLISH_OVERRIDE_INVALID",
				message:
					"Only the newest blocked publish can go live anyway, and never with a secret, a phishing name, or a critical database problem",
			});
		}
		const requestedSlug = await this.assertPublishable(
			projectId,
			blocked.requestedSlug,
		);
		this.assertConfigured();
		await this.assertPaidOwner(scope);
		await this.assertBalanceNotNegative(scope);
		// The audit row comes first: the override is the risky decision, and
		// it must stay on record even when the start below fails.
		await this.audit.record({
			action: "publish.gate_override",
			actorUserId: scope.actorUserId,
			ip,
			metadata: {
				blockedBuildId: blocked.id,
				commitSha: blocked.commitSha,
				findings: parseGateFindings(blocked).length,
			},
			organizationId: project.organizationId,
			projectId,
			targetId: blocked.id,
			targetType: "app_build",
		});
		return toApiBuild(
			await this.queue(scope, projectId, {
				commitSha: blocked.commitSha,
				gateOverride: true,
				requestedSlug,
				requestKey: body.requestKey,
				sourceBuildId: null,
			}),
		);
	}

	/**
	 * `DELETE .../publish`. Removes the slug pointer, deletes the user
	 * Worker, and marks the live row `unpublished`. A live publish answers
	 * 409: it would put the app back up when it ends.
	 */
	async unpublish(
		scope: ProjectScope,
		projectId: string,
		ip: string | null,
	): Promise<AppPublishStatus> {
		await this.requireWebApp(scope, projectId);
		await this.healStale(projectId);
		if (await this.publish.findLive(projectId)) {
			throw activePublishError();
		}
		const live = await this.publish.findLiveDeployment(projectId);
		if (live) {
			// The pointer goes first and its error reaches the client: without
			// it the edge answers "not published", and a retry finds the row live.
			if (this.routing.isKvConfigured()) {
				await this.routing.deleteHostPointer(
					`${live.slug}.${env.SITES_DOMAIN}`,
				);
			} else {
				this.logger.warn(
					`publish.unpublish.kv-unconfigured project=${projectId}`,
				);
			}
			await this.deleteWorker(projectId);
			await this.deployments.unpublishActive(projectId);
			await this.audit.record({
				action: "publish.unpublish",
				actorUserId: scope.actorUserId,
				ip,
				metadata: { slug: live.slug },
				organizationId: projectOwnerColumns(scope).organizationId,
				projectId,
				targetId: live.id,
				targetType: "deployment",
			});
			await this.syncAuthUrls(projectId);
		}
		return this.readStatus(scope, projectId);
	}

	/**
	 * `PATCH .../publish/slug`: renames the live deployment subdomain and swaps KV host pointers.
	 * Refuses while a publish runs, when the app is not live, or when suspended.
	 */
	async updateSlug(
		scope: ProjectScope,
		projectId: string,
		body: UpdateAppSlugBody,
		ip: string | null,
	): Promise<AppPublishStatus> {
		await this.requireWebApp(scope, projectId);
		await this.healStale(projectId);
		// A running publish can promote a new row and overwrite the rename.
		if (await this.publish.findLive(projectId)) {
			throw activePublishError();
		}
		await this.assertNotSuspended(projectId);
		await this.assertPaidOwner(scope);
		await this.assertBalanceNotNegative(scope);
		const live = await this.publish.findLiveDeployment(projectId);
		if (live === null) {
			throw new ConflictException({
				code: "PUBLISH_NOT_LIVE",
				message: "Publish the app before changing its address",
			});
		}
		const nextSlug = await this.resolveRequestedSlug(projectId, body.slug);
		if (nextSlug === live.slug) {
			return this.readStatus(scope, projectId);
		}
		// Without KV, the new subdomain cannot serve unless local dev turns the check off.
		if (!this.routing.isKvConfigured() && !env.ALLOW_PUBLISH_WITHOUT_KV) {
			throw new ServiceUnavailableException({
				code: "PUBLISH_UNAVAILABLE",
				message: "Cloudflare KV is not configured",
			});
		}
		const updated = await this.publish.updateActiveDeploymentSlug({
			expectedId: live.id,
			expectedSlug: live.slug,
			projectId,
			slug: nextSlug,
		});
		if (updated === null) {
			// Distinguish a concurrent publish start from a concurrent rename or unpublish.
			if (await this.publish.findLive(projectId)) {
				throw activePublishError();
			}
			if ((await this.publish.findLiveDeployment(projectId)) !== null) {
				throw new ConflictException({
					code: "VERSION_CONFLICT",
					message: "The app address changed while saving. Try again.",
				});
			}
			throw new ConflictException({
				code: "PUBLISH_NOT_LIVE",
				message: "Publish the app before changing its address",
			});
		}
		if (this.routing.isKvConfigured()) {
			const nextHost = `${nextSlug}.${env.SITES_DOMAIN}`;
			try {
				await this.routing.putHostPointer(
					nextHost,
					appHostPointer({
						projectId,
						slug: nextSlug,
						source: "slug",
						suspendedReasonCode: null,
					}),
				);
			} catch (error) {
				// Best effort: restore the previous slug only if this rename still owns the active row.
				try {
					await this.publish.updateActiveDeploymentSlug({
						expectedId: updated.id,
						expectedSlug: nextSlug,
						projectId,
						requireNoLiveBuild: false,
						slug: live.slug,
					});
				} catch (revertError) {
					this.logger.error(
						`publish.slug.revert-failed project=${projectId} slug=${live.slug}: ${getErrorMessage(revertError)}`,
					);
				}
				throw error;
			}
			// Security: a concurrent suspend must not go back online on the new host.
			try {
				const freshProject = await this.publish.findProject(projectId);
				if (freshProject?.suspendedReasonCode != null) {
					this.logger.warn(
						`publish.slug.suspended-during-rename project=${projectId}`,
					);
					await this.routing.putHostPointer(
						nextHost,
						appHostPointer({
							projectId,
							slug: nextSlug,
							source: "slug",
							suspendedReasonCode: freshProject.suspendedReasonCode,
						}),
					);
				}
			} catch (error) {
				this.logger.error(
					`publish.slug.suspension-check-failed project=${projectId}: ${getErrorMessage(error)}`,
				);
			}
			// Best effort: the new address is already live, so log a failed cleanup instead of failing.
			try {
				await this.routing.deleteHostPointer(
					`${live.slug}.${env.SITES_DOMAIN}`,
				);
			} catch (error) {
				this.logger.warn(
					`publish.slug.old-pointer-delete-failed project=${projectId} slug=${live.slug}: ${getErrorMessage(error)}`,
				);
			}
		}
		await this.audit.record({
			action: "publish.slug_changed",
			actorUserId: scope.actorUserId,
			ip,
			metadata: { from: live.slug, to: nextSlug },
			organizationId: projectOwnerColumns(scope).organizationId,
			projectId,
			targetId: updated.id,
			targetType: "deployment",
		});
		// Security: remove the old host from Supabase redirect allow-lists and add the new host.
		await this.syncAuthUrls(projectId);
		return this.readStatus(scope, projectId);
	}

	// Security: a freed slug can go to another project. Its host must leave
	// the login redirect list of this backend, or that project could receive
	// login links. Best effort: the app state already changed; the task retries.
	private async syncAuthUrls(projectId: string): Promise<void> {
		try {
			await this.authUrlSync.onProjectDomainsChanged(projectId);
		} catch (error) {
			this.logger.error(
				`publish.auth-url-sync-failed project=${projectId}: ${getErrorMessage(error)}`,
			);
		}
	}

	// Inserts the row and starts the task. The live index is the real guard
	// against a second live publish; the read before it is the fast path.
	private async queue(
		scope: ProjectScope,
		projectId: string,
		input: {
			commitSha: string;
			/** True only for the owner "Publish anyway" attempt. */
			gateOverride: boolean;
			/** Optional subdomain prefix; null keeps the live slug or derives one. */
			requestedSlug: string | null;
			requestKey: string;
			sourceBuildId: string | null;
		},
	): Promise<AppBuildRow> {
		await this.healStale(projectId);
		if (await this.publish.findLive(projectId)) {
			throw activePublishError();
		}
		const insert = await this.publish.insertQueued({
			// `app_builds.user_id` holds the actor who asked for the publish.
			organizationId: projectOwnerColumns(scope).organizationId,
			userId: scope.actorUserId,
			...input,
			projectId,
		});
		if (insert.kind === "live_exists") {
			throw activePublishError();
		}
		if (insert.kind === "request_exists") {
			// A parallel retry of the same click wrote its row first and
			// started its own task. This call starts nothing.
			return insert.row;
		}
		const buildId = insert.row.id;

		let runId: string;
		try {
			({ runId } = await this.starter.start({ buildId, projectId }));
		} catch (error) {
			this.logger.error(
				`publish.start-failed build=${buildId} project=${projectId}: ${getErrorMessage(error)}`,
			);
			const failed = await this.publish.transition(buildId, {
				errorCode: "start_failed",
				errorMessage: "The publish task could not start",
				to: "failed",
			});
			// A 503 of the starter (no TRIGGER_SECRET_KEY) is a deploy fault. The
			// client gets the 503, so the operator sees it.
			if (error instanceof ServiceUnavailableException) {
				throw error;
			}
			return failed ?? insert.row;
		}
		try {
			await this.publish.setTriggerRunId(buildId, runId);
		} catch (error) {
			// The task writes the same run id when it claims the row, so the
			// publish goes on without this write.
			this.logger.warn(
				`publish.run-id-write-failed build=${buildId}: ${getErrorMessage(error)}`,
			);
		}
		return insert.row;
	}

	// Self-heal on read, like V1: a run stopped from outside leaves a live
	// row that would block every later publish, and a pending deployment
	// that would never end.
	private async healStale(projectId: string): Promise<void> {
		const stale = new Date(Date.now() - STALE_LIVE_BUILD_MS);
		const ended = await this.publish.failStaleLive(projectId, stale);
		if (ended > 0) {
			this.logger.warn(
				`publish.stale-ended project=${projectId} rows=${ended}`,
			);
		}
		await this.deployments.healStalePending(projectId);
	}

	// Best effort: the pointer is already gone, so no visitor reaches the
	// Worker. A failed delete leaves a Worker that the next publish replaces.
	private async deleteWorker(projectId: string): Promise<void> {
		if (this.workers === null) {
			this.logger.warn(
				`publish.unpublish.w4p-unconfigured project=${projectId}`,
			);
			return;
		}
		try {
			await this.workers.deleteScript({
				projectId,
				scriptName: appWorkerName(projectId),
			});
		} catch (error) {
			this.logger.error(
				`publish.unpublish.worker-delete-failed project=${projectId}: ${getErrorMessage(error)}`,
			);
		}
	}

	// Without the W4P client, R2, or the KV pointer, a publish can never go
	// live, so the API refuses it before any row. The KV rule is the V1 rule:
	// `ALLOW_PUBLISH_WITHOUT_KV` is the local switch.
	private assertConfigured(): void {
		if (this.workers === null || !isR2Configured()) {
			throw new ServiceUnavailableException({
				code: "V2_ENV_MISSING",
				message: "Cloudflare Workers for Platforms or R2 is not configured",
			});
		}
		if (!this.routing.isKvConfigured() && !env.ALLOW_PUBLISH_WITHOUT_KV) {
			throw new ServiceUnavailableException({
				code: "PUBLISH_UNAVAILABLE",
				message: "Cloudflare KV is not configured",
			});
		}
	}

	// Resolves a caller-chosen subdomain prefix and enforces reserved, phishing, and collision rules.
	private async resolveRequestedSlug(
		projectId: string,
		slug: string,
	): Promise<string> {
		const publishSlug = resolveUsableRequestSlug(slug, env.SITES_SLUG_SUFFIX);
		// Refuses reserved labels, staging bases of reserved labels, and "-stg" in production.
		if (publishSlug === null) {
			throw new SlugReservedError(slug);
		}
		// Security: block names that look like a login, bank, or wallet page.
		if (findPhishingTerm(publishSlug)) {
			throw new UnprocessableEntityException({
				code: "SLUG_BLOCKED",
				message:
					"This address looks like a login, bank, or wallet page, so it cannot be used. Choose another address.",
			});
		}
		if (await this.deployments.isSlugTakenByOther(publishSlug, projectId)) {
			throw new SlugTakenError(slug);
		}
		return publishSlug;
	}

	// WANDIT-181: a suspended project never publishes or renames until staff or the meter lift the suspension.
	private async assertNotSuspended(
		projectId: string,
	): Promise<PublishProjectRow> {
		const project = await this.publish.findProject(projectId);
		if (project === null) {
			throw new NotFoundException();
		}
		if (project.suspendedReasonCode !== null) {
			throw new ForbiddenException({
				code: "PROJECT_SUSPENDED",
				// The `app-hosting` meter or staff set `billing`. A top-up lifts only the meter stop, so the text names support.
				message:
					project.suspendedReasonCode === "billing"
						? "This app is offline because the account has no credits left. Add credits. If the app is still offline one hour after the top-up, contact support."
						: "Wandit staff suspended this app. Contact support.",
			});
		}
		return project;
	}

	// WANDIT-181: a suspended project never goes live again until staff or the
	// `app-hosting` meter lift the suspension. An explicit slug passes reserved,
	// phishing, and collision checks; otherwise the live or name slug passes the
	// phishing check. The task checks these rules again before upload.
	private async assertPublishable(
		projectId: string,
		requestedSlug: string | null,
	): Promise<string | null> {
		const project = await this.assertNotSuspended(projectId);
		if (requestedSlug !== null) {
			return this.resolveRequestedSlug(projectId, requestedSlug);
		}
		const live = await this.publish.findLiveDeployment(projectId);
		if (findPhishingTerm(live?.slug ?? slugifyProjectName(project.name))) {
			throw new UnprocessableEntityException({
				code: "SLUG_BLOCKED",
				message:
					"This app name looks like a login, bank, or wallet page, so it cannot get a public address. Rename the app. If this is a mistake, contact support.",
			});
		}
		return null;
	}

	// Product rule: only a paid owner can publish an app to a public host.
	private async assertPaidOwner(scope: ProjectScope): Promise<void> {
		const payer = subjectPayer(meteringSubjectFrom(scope));
		if (!(await this.paidOwners.isPaidOwner(payer))) {
			throw new ForbiddenException({
				code: "PAID_OWNER_REQUIRED",
				message: "Top up $10 or more to publish your app live.",
			});
		}
	}

	// Product rule of WANDIT-178: a publish costs no credits, but a payer
	// with a negative settled balance cannot publish.
	private async assertBalanceNotNegative(scope: ProjectScope): Promise<void> {
		const payer = subjectPayer(meteringSubjectFrom(scope));
		const balance = await this.credits.getSettledBalance(payer);
		if (balance.settledBalance < 0) {
			throw new InsufficientCreditsError(
				0,
				balance.balance,
				balance.settledBalance,
				creditPayerOf(payer, scope.actorUserId),
			);
		}
	}

	// A V1 project, a mobile app, or a project of another workspace answers
	// 404, not 403. Only a V2 web app publishes to a Worker.
	private async requireWebApp(
		scope: ProjectScope,
		projectId: string,
	): Promise<void> {
		const project = await this.appCommits.findScopedProject(scope, projectId);
		if (
			project === null ||
			project.engine !== "v2_app" ||
			project.framework !== TEMPLATE_PROFILES.web.framework
		) {
			throw new NotFoundException();
		}
	}

	private async readStatus(
		scope: ProjectScope,
		projectId: string,
	): Promise<AppPublishStatus> {
		const [live, latest, history, project] = await Promise.all([
			this.publish.findLiveDeployment(projectId),
			this.publish.findLatest(projectId),
			this.publish.listDeployments(projectId, APP_PUBLISH_HISTORY_LIMIT),
			this.publish.findProject(projectId),
		]);
		return {
			// A suspended app cannot publish, so it offers no override either.
			gateOverrideAllowed:
				latest !== null &&
				latest.status === "blocked" &&
				project !== null &&
				actorOwnsProject(scope, project) &&
				project.suspendedReasonCode === null &&
				isOverridable(parseGateFindings(latest)),
			history: history.map(toApiDeployment),
			latestBuild: latest === null ? null : toApiBuild(latest),
			live: live === null ? null : toApiLive(live),
			sitesDomain: env.SITES_DOMAIN,
			suggestedSlug: live?.slug ?? slugifyProjectName(project?.name ?? ""),
			suspension: toApiSuspension(project),
		};
	}
}

// True when the actor holds the project role `owner`. The scope comes from
// the resolved project access, so `actorRoles` are the roles in its workspace.
function actorOwnsProject(
	scope: ProjectScope,
	project: Pick<PublishProjectRow, "organizationId" | "userId">,
): boolean {
	return isProjectOwner({
		actorUserId: scope.actorUserId,
		projectOrganizationId: project.organizationId,
		projectUserId: project.userId,
		workspaceRoles: scope.actorRoles,
	});
}

// True when a blocked attempt can go live anyway: it has a `block` finding,
// and each `block` finding is overridable.
function isOverridable(findings: PublishGateFinding[]): boolean {
	const blocking = findings.filter((finding) => finding.severity === "block");
	return blocking.length > 0 && blocking.every(isGateFindingOverridable);
}

// The jsonb column has no type in the DB package, so the API parses it.
// A row from an older finding shape gives no findings instead of a 500 on
// the status route; the error goes to the log.
function parseGateFindings(row: AppBuildRow): PublishGateFinding[] {
	const parsed = publishGateFindingSchema.array().safeParse(row.gateFindings);
	if (!parsed.success) {
		new Logger(PublishService.name).error(
			`publish.gate-findings-unreadable build=${row.id}: ${parsed.error.message}`,
		);
		return [];
	}
	return parsed.data;
}

function toApiSuspension(
	project: PublishProjectRow | null,
): AppPublishStatus["suspension"] {
	if (
		project === null ||
		project.suspendedReasonCode === null ||
		project.suspendedAt === null
	) {
		return null;
	}
	return {
		reasonCode: project.suspendedReasonCode,
		suspendedAt: project.suspendedAt.toISOString(),
	};
}

function activePublishError(): ConflictException {
	return new ConflictException({
		code: "PUBLISH_ACTIVE",
		message: "A publish of this app is running",
	});
}

function requestKeyReusedError(): ConflictException {
	return new ConflictException({
		code: "REQUEST_KEY_REUSED",
		message:
			"This requestKey belongs to a publish of another version. Publish with a new requestKey",
	});
}

// The API shape of a row: ISO dates, and no run or request ids. The
// failure detail stays in the row.
function toApiBuild(row: AppBuildRow): AppBuild {
	return {
		commitSha: row.commitSha,
		completedAt: row.completedAt?.toISOString() ?? null,
		createdAt: row.createdAt.toISOString(),
		// SAFETY: the two writers of `error_code` are `AppPublishRepository`
		// `transitionColumns` (an `AppBuildErrorCode`, `gate_blocked` included)
		// and `failStaleLive` (`internal`).
		errorCode: row.errorCode as AppBuildErrorCode | null,
		gateFindings: parseGateFindings(row),
		gateOverride: row.gateOverride,
		id: row.id,
		projectId: row.projectId,
		sourceBuildId: row.sourceBuildId,
		status: row.status,
	};
}

function toApiDeployment(row: AppDeploymentRow): AppDeployment {
	// The check `deployments_kind_source_ck` sets both columns on every app row.
	if (row.buildId === null || row.commitSha === null) {
		throw new Error(`App deployment ${row.id} has no build or commit`);
	}
	return {
		buildId: row.buildId,
		commitSha: row.commitSha,
		createdAt: row.createdAt.toISOString(),
		id: row.id,
		slug: row.slug,
		status: row.status,
	};
}

function toApiLive(row: AppDeploymentRow): AppLive {
	const deployment = toApiDeployment(row);
	return {
		commitSha: deployment.commitSha,
		deploymentId: deployment.id,
		// The row turns `active` in its last update.
		publishedAt: row.updatedAt.toISOString(),
		slug: deployment.slug,
		url: `https://${deployment.slug}.${env.SITES_DOMAIN}`,
	};
}
