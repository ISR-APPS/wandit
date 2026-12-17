/**
 * The take-down switch of a V2 app (WANDIT-181). `AdminPublicationsController`
 * calls `suspend` and `unsuspend` for staff. The `app-hosting` and `zero-credit-pause`
 * Trigger tasks call `suspendForBilling` for a payer with no credits. The `zero-credit-pause`
 * and `credit-recovery` tasks call `liftBillingSuspension` after a top-up.
 * Each call writes the project columns through `AdminRepository`. Then it
 * rewrites the KV host pointers through `DomainRoutingService`. A suspend with
 * a reason other than `billing` withdraws the desktop release: it clears the
 * current build and every installer key through `DesktopBuildsRepository`,
 * then deletes `desktop/<projectId>/` on R2 through `DESKTOP_RELEASE_OBJECTS`.
 * It records one audit row through `AuditEventsService`.
 */
import {
	BadGatewayException,
	ConflictException,
	Inject,
	Injectable,
	Logger,
	NotFoundException,
} from "@nestjs/common";
import {
	type AdminPublicationSuspensionResponse,
	type AdminSuspendPublicationInput,
	appHostPointer,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";

import {
	deleteObjectsByPrefix,
	isR2Configured,
} from "../../../../infrastructure/storage/r2";
import { AuditEventsService } from "../../../app-builder/application/services/audit-events.service";
import { DesktopBuildsRepository } from "../../../app-builder/infrastructure/persistence/desktop-builds.repository";
import { DomainRoutingService } from "../../../domains/infrastructure/cloudflare/domain-routing.service";
import {
	type AdminProjectSuspension,
	AdminRepository,
	type AdminSuspensionTargetRow,
} from "../../infrastructure/persistence/admin.repository";

/**
 * The staff member who clicks the switch. The audit row names this user id.
 * The billing methods take no actor: the two Trigger tasks write a null actor.
 */
type SuspensionActor = { id: string };

/** Nest token of the R2 calls that withdraw the release of a desktop app. */
export const DESKTOP_RELEASE_OBJECTS = Symbol.for(
	"admin.desktop-release-objects",
);

/** The R2 seam of a desktop withdrawal; the spec passes a fake. */
export type DesktopReleaseObjects = {
	/** True when the R2 credentials exist. */
	isConfigured(): boolean;
	/**
	 * Deletes every object under `desktop/<projectId>/` and answers the count:
	 * `latest.json`, the stable installer, and every build installer.
	 */
	remove(projectId: string): Promise<number>;
};

/** The production `DesktopReleaseObjects` on the shared R2 helpers. */
export const r2DesktopReleaseObjects: DesktopReleaseObjects = {
	isConfigured: isR2Configured,
	// The prefix of `v2ProjectPrefixes` in r2.ts that holds the desktop objects.
	remove: (projectId) => deleteObjectsByPrefix(`desktop/${projectId}/`),
};

/** The admin dialog shows this text in its error toast. */
const PROJECT_GONE_MESSAGE = "The project does not exist or is deleted";

/** The `source` of the audit rows of both billing tasks. The note of a suspend names its rule. */
const BILLING_AUDIT_SOURCE = "app-hosting";

/**
 * Suspends and unsuspends a V2 app. A repeat staff call is safe: it writes the
 * state and every pointer again, and adds one more audit row. A billing call
 * writes only when the stored reason is the one it expects.
 */
@Injectable()
export class PublicationSuspensionService {
	private readonly logger = new Logger(PublicationSuspensionService.name);

	constructor(
		@Inject(AdminRepository)
		private readonly adminRepository: Pick<
			AdminRepository,
			"findSuspensionTarget" | "setProjectSuspension" | "setProjectSuspensionIf"
		>,
		@Inject(DomainRoutingService)
		private readonly routing: Pick<
			DomainRoutingService,
			"isKvConfigured" | "putHostPointer" | "refreshProjectDomains"
		>,
		@Inject(AuditEventsService)
		private readonly audit: Pick<AuditEventsService, "record">,
		@Inject(DESKTOP_RELEASE_OBJECTS)
		private readonly desktopRelease: DesktopReleaseObjects,
		@Inject(DesktopBuildsRepository)
		private readonly desktopApps: Pick<
			DesktopBuildsRepository,
			"withdrawRelease"
		>,
	) {}

	/**
	 * Blocks every host of the app with the reason. A second call overwrites
	 * the reason, the note, and the time.
	 */
	async suspend(
		actor: SuspensionActor,
		projectId: string,
		input: AdminSuspendPublicationInput,
		ip: string | null,
	): Promise<AdminPublicationSuspensionResponse> {
		const target = await this.findAppProject(projectId);
		const suspension: AdminProjectSuspension = {
			reasonCode: input.reasonCode,
			// The schema trims the note, so an empty note becomes null.
			note: input.note || null,
			suspendedAt: new Date(),
		};

		await this.changeSuspension(
			actor,
			projectId,
			target,
			suspension,
			"project.suspend",
			ip,
		);

		return {
			projectId,
			suspension: {
				reasonCode: suspension.reasonCode,
				suspendedAt: suspension.suspendedAt.toISOString(),
			},
		};
	}

	/** Serves the app again on every host. A project that is not suspended gets the same pointers again. */
	async unsuspend(
		actor: SuspensionActor,
		projectId: string,
		ip: string | null,
	): Promise<AdminPublicationSuspensionResponse> {
		const target = await this.findAppProject(projectId);

		await this.changeSuspension(
			actor,
			projectId,
			target,
			null,
			"project.unsuspend",
			ip,
		);

		return { projectId, suspension: null };
	}

	/**
	 * Stops a live V2 app with reason `billing`: the payer has no credits left, or
	 * its grace period is over. False when the project is gone, is a V1 page, or has a reason.
	 * Rejects when a pointer write fails, after it clears the state and rewrites the pointers.
	 * Rejects before any write when KV is not configured.
	 */
	async suspendForBilling(projectId: string, note: string): Promise<boolean> {
		const target = await this.adminRepository.findSuspensionTarget(projectId);
		// Security: the meter never replaces a staff reason, and a V1 page has no app pointer.
		if (
			target === null ||
			target.deletedAt !== null ||
			target.engine === "v1_page" ||
			target.suspendedReasonCode !== null
		) {
			return false;
		}
		this.assertKvConfigured();

		const suspension: AdminProjectSuspension = {
			reasonCode: "billing",
			note,
			suspendedAt: new Date(),
		};
		// False when staff suspended the project between the read and this write.
		const written = await this.adminRepository.setProjectSuspensionIf(
			projectId,
			suspension,
			null,
		);
		if (!written) {
			return false;
		}

		try {
			await this.writeSuspensionEffects(projectId, suspension);
		} catch (error) {
			// The next run of a billing task selects only projects with no reason. The
			// revert lets that run suspend the app again and write every pointer.
			await this.revertBillingWrite(projectId, null, "billing");
			throw error;
		}

		await this.audit.record({
			action: "project.suspend",
			actorUserId: null,
			ip: null,
			metadata: { note, reasonCode: "billing", source: BILLING_AUDIT_SOURCE },
			organizationId: target.organizationId,
			projectId,
			targetId: projectId,
			targetType: "project",
		});
		return true;
	}

	/**
	 * Serves the app again after its payer tops up. False when the project is
	 * gone or its reason is not `billing`: a staff reason stays. Staff can also
	 * set `billing`, so the caller lifts only projects with `hosting_unpaid_since` set.
	 * Rejects when a pointer write fails, after it sets reason `billing` and rewrites the pointers.
	 * Rejects before any write when KV is not configured.
	 */
	async liftBillingSuspension(projectId: string): Promise<boolean> {
		const target = await this.adminRepository.findSuspensionTarget(projectId);
		// Security: the meter lifts only its own reason, never a staff take-down.
		if (
			target === null ||
			target.deletedAt !== null ||
			target.suspendedReasonCode !== "billing"
		) {
			return false;
		}
		this.assertKvConfigured();

		// False when staff changed the reason between the read and this write.
		const written = await this.adminRepository.setProjectSuspensionIf(
			projectId,
			null,
			"billing",
		);
		if (!written) {
			return false;
		}

		try {
			await this.writeSuspensionEffects(projectId, null);
		} catch (error) {
			// The `credit-recovery` task lifts only projects with reason `billing`. The
			// revert lets its retry lift the app again and write every pointer.
			await this.revertBillingWrite(
				projectId,
				{
					reasonCode: "billing",
					note: "auto: the lift could not rewrite the hosts",
					suspendedAt: new Date(),
				},
				null,
			);
			throw error;
		}

		await this.audit.record({
			action: "project.unsuspend",
			actorUserId: null,
			ip: null,
			metadata: {
				note: null,
				reasonCode: "billing",
				source: BILLING_AUDIT_SOURCE,
			},
			organizationId: target.organizationId,
			projectId,
			targetId: projectId,
			targetType: "project",
		});
		return true;
	}

	private async findAppProject(
		projectId: string,
	): Promise<AdminSuspensionTargetRow> {
		const target = await this.adminRepository.findSuspensionTarget(projectId);

		// The publish log keeps the rows of a deleted project, so the dialog
		// shows this message when staff click such a row.
		if (target === null || target.deletedAt !== null) {
			throw new NotFoundException(PROJECT_GONE_MESSAGE);
		}
		// A V1 page has no app pointer. Its suspend is later work.
		if (target.engine === "v1_page") {
			throw new ConflictException({
				code: "SUSPEND_UNSUPPORTED",
				message: "Only a V2 app can be suspended",
			});
		}

		return target;
	}

	// The durable state goes first. Publish and rollback refuse a suspended
	// project, and later pointer writers copy the state. A KV error leaves
	// the old pointers live until staff send the same call again.
	private async changeSuspension(
		actor: SuspensionActor,
		projectId: string,
		target: AdminSuspensionTargetRow,
		suspension: AdminProjectSuspension | null,
		action: "project.suspend" | "project.unsuspend",
		ip: string | null,
	): Promise<void> {
		const written = await this.adminRepository.setProjectSuspension(
			projectId,
			suspension,
		);
		// A delete ran between the read and the write.
		if (!written) {
			throw new NotFoundException(PROJECT_GONE_MESSAGE);
		}

		try {
			await this.writeSuspensionEffects(projectId, suspension);
		} catch (error) {
			// The state is saved, so the admin must know that some hosts still
			// serve the old state. The dialog stays open for the same call.
			throw new BadGatewayException(
				{
					code: "SUSPENSION_HOSTS_NOT_UPDATED",
					message:
						"The change is saved, but some hosts still serve the old state. Send the same action again.",
				},
				{ cause: error },
			);
		} finally {
			// The state above changed even when KV fails, so the trail always records who changed it.
			await this.audit.record({
				action,
				actorUserId: actor.id,
				ip,
				// On unsuspend, `reasonCode` is the reason that the call lifts.
				metadata: {
					note: suspension?.note ?? null,
					reasonCode: suspension?.reasonCode ?? target.suspendedReasonCode,
				},
				organizationId: target.organizationId,
				projectId,
				targetId: projectId,
				targetType: "project",
			});
		}
	}

	// Without KV, the row says one state and the edge serves the other. The billing
	// tasks skip a row that already has its state, so no later run repairs it.
	private assertKvConfigured(): void {
		if (!this.routing.isKvConfigured()) {
			throw new Error(
				"Cloudflare KV is not configured, so the hosts cannot follow a billing change",
			);
		}
	}

	// Sets the state back, then rewrites the pointers from the reverted row.
	// The caller rethrows the error of the pointer write, so a failure here only
	// logs. A host can then serve a state that differs from the row until staff
	// or a later meter run write it again.
	private async revertBillingWrite(
		projectId: string,
		suspension: AdminProjectSuspension | null,
		expectedReasonCode: "billing" | null,
	): Promise<void> {
		try {
			await this.adminRepository.setProjectSuspensionIf(
				projectId,
				suspension,
				expectedReasonCode,
			);
			// The failed write can leave the slug pointer with the new state. A later
			// meter run can skip the project, for example after a top-up. So the
			// pointers copy the reverted row now.
			await this.writeHostPointers(projectId);
		} catch (revertError) {
			this.logger.error(
				`publication.billing-revert-failed project=${projectId}: ${getErrorMessage(revertError)}`,
			);
		}
	}

	private async writeSuspensionEffects(
		projectId: string,
		suspension: AdminProjectSuspension | null,
	): Promise<void> {
		await this.writeHostPointers(projectId);
		// Section 10 of docs/v2/desktop-apps.md: installed desktop apps stop
		// updating, and no installer link works. A lift restores nothing; the
		// owner builds again. A billing stop only stops the hosted Worker, so it
		// deletes no installer.
		if (suspension !== null && suspension.reasonCode !== "billing") {
			await this.withdrawDesktopRelease(projectId);
		}
	}

	// A project with no desktop app has no `desktop/` objects and no app
	// row, so both writes find nothing. Local development has no R2.
	private async withdrawDesktopRelease(projectId: string): Promise<void> {
		// Security: the database withdraw runs first. It waits for a release in
		// progress, so the delete below runs after the last R2 write of that
		// release. The `ready` transition refuses a suspended project, so no
		// new installer key appears after it.
		await this.desktopApps.withdrawRelease(projectId);
		if (!this.desktopRelease.isConfigured()) {
			this.logger.warn(
				`R2 not configured; skipping the desktop release of project ${projectId}`,
			);
			return;
		}
		await this.desktopRelease.remove(projectId);
	}

	private async writeHostPointers(projectId: string): Promise<void> {
		// Local development has no KV. The project columns still block publish.
		if (!this.routing.isKvConfigured()) {
			this.logger.warn(
				`Cloudflare KV not configured; skipping host pointers of project ${projectId}`,
			);
			return;
		}

		// Read the row again after the state write. The pointers then copy the
		// stored state and the live slug, also after a publish in between.
		// LIMIT: no lock per project. Two opposite staff calls in one KV round
		// trip can leave the older pointer. Upgrade: a Redis lock per project.
		const current = await this.adminRepository.findSuspensionTarget(projectId);
		const liveSlug = current?.liveSlug ?? null;
		const suspendedReasonCode = current?.suspendedReasonCode ?? null;
		if (liveSlug !== null) {
			await this.routing.putHostPointer(
				`${liveSlug}.${env.SITES_DOMAIN}`,
				appHostPointer({
					projectId,
					slug: liveSlug,
					source: "slug",
					suspendedReasonCode,
				}),
			);
		}
		await this.routing.refreshProjectDomains(
			projectId,
			appHostPointer({
				projectId,
				slug: null,
				source: "domain",
				suspendedReasonCode,
			}),
		);
	}
}
