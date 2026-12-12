/**
 * Custom domain use cases of the API: search, purchase prep, attach, verify,
 * activation, auto-renew, primary, detach, transfer unlock, and the release on project delete.
 * `DomainsController`, `OrdersService`, `AdminProjectsService`, and `ProjectsService` call it.
 * It calls the repository, Name.com, Cloudflare, Trigger, the domain hook,
 * and PaidOwnerRepository for the external attach gate.
 */
import { randomUUID } from "node:crypto";
import { Inject, Injectable, type Logger, Optional } from "@nestjs/common";
import {
	type AttachExternalDomainBody,
	type AttachExternalDomainResponse,
	type DetachDomainResponse,
	DOMAIN_TLD_CATALOG,
	type DomainAvailabilityStatus,
	type DomainTld,
	domainDnsSchema,
	domainRetailUsdCentsFromWholesale,
	domainTlds,
	isReservedDomainName,
	isValidDomainLabel,
	type ListDomainsResponse,
	parseDomainName,
	parseExternalDomainName,
	type RequiredDomainRecord,
	type SearchDomainsResponse,
	type SetPrimaryDomainResponse,
	type TransferUnlockDomainResponse,
	type UpdateDomainAutoRenewBody,
	type UpdateDomainAutoRenewResponse,
	type VerifyDomainResponse,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { findPhishingTerm } from "../../../app-builder/domain/publish-gate/phishing-rules";
import { PaidOwnerRepository } from "../../../billing/infrastructure/persistence/paid-owner.repository";
import { ownerFromIds } from "../../../credits/domain/credit-owner";
import {
	type ProjectScope,
	projectOwnerColumns,
} from "../../../projects/domain/project-scope";
import {
	assertCustomDomainsEnabled,
	mergeRequiredDomainRecords,
	validationRequiredDomainRecords,
	wholesaleQuoteBlockReason,
	wwwCnameTrafficRecord,
} from "../../domain/domain-provisioning-rules";
import {
	CustomDomainPaidOwnerRequiredError,
	CustomHostnameMissingError,
	DomainBlockedError,
	DomainNotAvailableError,
	ExternalDomainUnregisteredError,
	InvalidDomainStateError,
	PhishingDomainBlockedError,
	PremiumDomainBlockedError,
} from "../../domain/errors/domain.errors";
import {
	DOMAIN_PROVIDER,
	type DomainAvailability,
	type DomainProvider,
} from "../../domain/ports/domain-provider.port";
import {
	DOMAIN_TASK_DISPATCHER,
	type DomainTaskDispatcher,
} from "../../domain/ports/domain-task-dispatcher.port";
import {
	PROJECT_DOMAIN_HOOK,
	type ProjectDomainHook,
} from "../../domain/ports/project-domain-hook.port";
import { CustomHostnameService } from "../../infrastructure/cloudflare/custom-hostname.service";
import { CustomerZoneService } from "../../infrastructure/cloudflare/customer-zone.service";
import { DomainRoutingService } from "../../infrastructure/cloudflare/domain-routing.service";
import { DomainRegistrationCheckService } from "../../infrastructure/dns/domain-registration-check.service";
import { mapDomain } from "../../infrastructure/mappers/domain.mapper";
import {
	type DomainRow,
	DomainsRepository,
} from "../../infrastructure/persistence/domains.repository";
import { recreateDeletedCustomHostname } from "../fulfillment/custom-hostname-verification.step";
import {
	customDomainPointer,
	type ProjectServing,
} from "../fulfillment/domain-activation.step";
import {
	apexCustomHostnameIdOf,
	customerZoneIdOf,
} from "../fulfillment/domain-assets-cleanup";
import type { CustomHostnameResult } from "../fulfillment/domain-fulfillment.contracts";
import { withdrawnCustomerZoneDnsPatch } from "../fulfillment/withdrawn-customer-zone";

export const DOMAINS_LOGGER = Symbol("DOMAINS_LOGGER");

type DomainLogger = Pick<Logger, "error" | "log" | "warn">;

export type PreparedDomainPurchase = {
	name: string;
	// The registrar's live wholesale quote, already validated against the
	// TLD ceiling. OrdersService freezes it into the order's price snapshot.
	quotedWholesaleUsd: number;
	tld: DomainTld;
	wholesaleCeilingUsd: number;
};

/**
 * The API side of custom domains. `DomainActivationStep` is the Trigger task
 * twin of `activateDomain`. When you change one, change the other the same way.
 */
@Injectable()
export class DomainsService {
	constructor(
		@Inject(DomainsRepository)
		private readonly domainsRepository: DomainsRepository,
		@Inject(DOMAIN_PROVIDER)
		private readonly domainProvider: DomainProvider,
		@Inject(CustomHostnameService)
		private readonly customHostnameService: CustomHostnameService,
		@Inject(CustomerZoneService)
		private readonly customerZoneService: CustomerZoneService,
		@Inject(DomainRegistrationCheckService)
		private readonly domainRegistrationCheckService: DomainRegistrationCheckService,
		@Inject(DomainRoutingService)
		private readonly domainRoutingService: DomainRoutingService,
		@Inject(DOMAINS_LOGGER)
		private readonly logger: DomainLogger,
		@Inject(DOMAIN_TASK_DISPATCHER)
		private readonly domainTaskDispatcher: DomainTaskDispatcher,
		@Inject(PaidOwnerRepository)
		private readonly paidOwners: Pick<PaidOwnerRepository, "isPaidOwner">,
		@Optional()
		@Inject(PROJECT_DOMAIN_HOOK)
		private readonly projectDomainHook: ProjectDomainHook | null = null,
	) {}

	async search(_userId: string, q: string): Promise<SearchDomainsResponse> {
		// Staging refuses custom domains. The Buy dialog shows why on the first search.
		assertCustomDomainsEnabled();
		const candidates = this.searchCandidates(q);
		const availability = await this.domainProvider.checkAvailability(
			candidates.map((candidate) => candidate.name),
		);
		const availabilityByName = new Map(
			availability.map((item) => [item.name, item]),
		);

		return {
			results: candidates.map((candidate) => {
				const catalog = DOMAIN_TLD_CATALOG[candidate.tld];
				const result = availabilityByName.get(candidate.name);
				const publicAvailability = this.publicAvailability(
					candidate.name,
					catalog,
					result,
				);

				return {
					availability: publicAvailability,
					name: candidate.name,
					// publicAvailability already validates this quote as finite, positive,
					// and under the TLD ceiling. The quote itself never crosses the wire.
					registrationPriceUsd:
						publicAvailability === "available" &&
						typeof result?.wholesalePriceUsd === "number"
							? domainRetailUsdCentsFromWholesale(result.wholesalePriceUsd) /
								100
							: null,
					tld: candidate.tld,
				};
			}),
		};
	}

	async list(
		projectId: string,
		scope: ProjectScope,
	): Promise<ListDomainsResponse> {
		const rows = await this.domainsRepository.listByProject(projectId, scope);

		return { domains: rows.map(mapDomain) };
	}

	async preparePurchase(
		scope: ProjectScope,
		name: string,
		projectId?: string,
	): Promise<PreparedDomainPurchase> {
		// Staging refuses custom domains before the registrar call and the Stripe checkout.
		assertCustomDomainsEnabled();
		const parsed = this.parseSafeDomainName(name);
		const catalog = DOMAIN_TLD_CATALOG[parsed.tld];

		// WANDIT-181: a fake login, bank, or wallet name never reaches checkout.
		if (findPhishingTerm(parsed.name) !== null) {
			throw new PhishingDomainBlockedError();
		}

		if (projectId) {
			await this.domainsRepository.assertProjectAccessible(scope, projectId);
		}
		this.domainTaskDispatcher.assertAvailable();

		const [availability] = await this.domainProvider.checkAvailability([
			parsed.name,
		]);
		this.assertDomainAvailable(parsed.name, availability);

		const quotedWholesaleUsd = availability?.wholesalePriceUsd;

		// assertDomainAvailable already fail-closes on a missing quote; this
		// re-check only exists so the type system carries the guarantee forward.
		if (typeof quotedWholesaleUsd !== "number") {
			throw new PremiumDomainBlockedError(parsed.name);
		}

		return {
			name: parsed.name,
			quotedWholesaleUsd,
			tld: parsed.tld,
			wholesaleCeilingUsd: catalog.wholesaleCeilingUsd,
		};
	}

	async attachExternal(
		scope: ProjectScope,
		projectId: string,
		body: AttachExternalDomainBody,
	): Promise<AttachExternalDomainResponse> {
		// Staging refuses custom domains before the row and the Cloudflare hostname.
		assertCustomDomainsEnabled();
		const parsed = this.parseSafeExternalDomainName(body.name);

		// WANDIT-181: a fake login, bank, or wallet name gets no row or hostname.
		if (findPhishingTerm(parsed.name) !== null) {
			throw new PhishingDomainBlockedError();
		}

		await this.domainsRepository.assertProjectAccessible(scope, projectId);
		// Org: the acting member is recorded as the attacher (provenance).
		// Personal: the workspace owner owns the domain, like the project.
		const attacher = projectOwnerColumns(scope);
		// A bought domain stays with its buyer after a detach. Its name connects it again here.
		const relinked = await this.domainsRepository.relinkPurchasedDomain({
			attacher,
			name: parsed.name,
			projectId,
		});

		if (relinked) {
			return this.serveRelinkedPurchase(relinked, projectId, scope);
		}

		// Product rule: each Cloudflare hostname costs money each month, so only a paid owner connects an external domain.
		// In a personal scope `attacher.userId` is the workspace owner, so this checks the pool of the project.
		if (
			!(await this.paidOwners.isPaidOwner(
				ownerFromIds(attacher.userId, attacher.organizationId),
			))
		) {
			throw new CustomDomainPaidOwnerRequiredError();
		}

		const registration = await this.domainRegistrationCheckService.check(
			parsed.name,
		);

		if (registration.status === "unregistered") {
			throw new ExternalDomainUnregisteredError(parsed.name);
		}

		const row = await this.domainsRepository.createExternalReplacingReleased({
			attacher,
			name: parsed.name,
			projectId,
			tld: parsed.tld,
			userId: attacher.userId,
		});
		let customHostnameId: string | null = null;

		try {
			// LIMIT: the hosting meter bills only the hostnames of a live V2 app. The hostnames
			// of a V1 page or of an app that is not live are a platform cost.
			// Upgrade: a daily debit line for each of those hostnames too.
			const hostname =
				await this.customHostnameService.findOrCreateCustomHostname(
					parsed.name,
				);
			customHostnameId = hostname.id;
			const wwwRecords = this.requiredRecords(
				parsed.name,
				hostname.requiredRecords,
			);
			const updated = await this.domainsRepository.updateById(row.id, {
				cfCustomHostnameId: hostname.id,
				dns: { records: wwwRecords },
			});

			const nonce = String(updated.updatedAt.getTime());

			await this.domainTaskDispatcher.triggerConfiguration({
				domainId: updated.id,
				nonce,
			});

			return {
				domain: mapDomain(updated),
				requiredRecords: wwwRecords,
			};
		} catch (error) {
			// The code below deletes the row, so no row owns this hostname. This is
			// also true for an adopted hostname. apex-zone.step.ts keeps one because its row stays.
			if (customHostnameId) {
				await this.bestEffortDeleteCustomHostname(customHostnameId, row.id);
			}
			await this.domainsRepository.deleteById(row.id);
			throw error;
		}
	}

	/**
	 * Makes a re-linked purchase serve `projectId`. An active row gets its
	 * www and apex hostnames back, the KV pointer, and the backend login URL sync.
	 * Another status waits for its own pipeline. The customer has no DNS records to add.
	 */
	private async serveRelinkedPurchase(
		row: DomainRow,
		projectId: string,
		scope: ProjectScope,
	): Promise<AttachExternalDomainResponse> {
		if (row.status !== "active") {
			return { domain: mapDomain(row), requiredRecords: [] };
		}

		// A detach deletes the hostname in Cloudflare. This creates it again only when it is gone.
		const withWww = row.cfCustomHostnameId
			? (
					await this.readOrRecreateCustomHostname(
						row,
						row.cfCustomHostnameId,
						scope,
					)
				).row
			: row;
		const current = await this.recreateDetachedApexHostname(withWww);
		const serving = await this.domainsRepository.findProjectServing(projectId);

		// assertProjectAccessible saw a live project. A soft-delete since then gets no live host.
		if (!serving) {
			throw new InvalidDomainStateError(
				"Domain must be attached to a project before activation",
			);
		}

		// Same side effects as the CAS winner in activateDomain.
		await this.domainRoutingService.putDomainPointer(
			current.name,
			customDomainPointer(projectId, serving),
		);

		if (serving.engine === "v2_app") {
			await this.recheckSuspension(current, projectId, serving);
			await this.syncProjectDomains(projectId, current.id);
		}

		return { domain: mapDomain(current), requiredRecords: [] };
	}

	/**
	 * Detach deletes the apex hostname but keeps `dns.apexConfigured`, so ApexZoneStep
	 * does not create it again. This creates it when Cloudflare reports it missing.
	 * The apex traffic record stays in our customer zone, so HTTP validation passes.
	 */
	private async recreateDetachedApexHostname(
		row: DomainRow,
	): Promise<DomainRow> {
		const apexId = apexCustomHostnameIdOf(row.dns);

		if (!apexId) {
			return row;
		}

		try {
			await this.customHostnameService.getCustomHostnameStatus(apexId);
			return row;
		} catch (error) {
			if (!(error instanceof CustomHostnameMissingError)) {
				throw error;
			}
		}

		this.logger.warn(
			`Cloudflare deleted apex custom hostname ${apexId} for domain ${row.id}; it is created again`,
		);
		const hostname = await this.customHostnameService.createApexCustomHostname(
			row.name,
		);
		const updated = await this.domainsRepository.mergeDnsIfStatus(
			row.id,
			["active"],
			{
				apexCustomHostnameId: hostname.id,
				apexCustomHostnameStatus: hostname.status,
			},
		);

		// No row holds the new id, so no cleanup can find it. Release it before the error.
		if (!updated) {
			await this.bestEffortDeleteCustomHostname(hostname.id, row.id);
			throw new InvalidDomainStateError(
				"Domain changed during connection; try again",
			);
		}

		return updated;
	}

	async verify(id: string, scope: ProjectScope): Promise<VerifyDomainResponse> {
		// An old staging row can only be detached. Verify would create or refresh a hostname.
		assertCustomDomainsEnabled();
		const row = await this.domainsRepository.getByIdForScope(id, scope);

		if (row.status !== "configuring" && row.status !== "active") {
			throw new InvalidDomainStateError(
				"Only configuring domains can be verified",
			);
		}

		if (!row.cfCustomHostnameId) {
			throw new InvalidDomainStateError(
				"Domain does not have a Cloudflare hostname yet",
			);
		}

		const live = await this.readOrRecreateCustomHostname(
			row,
			row.cfCustomHostnameId,
			scope,
		);
		const status = live.hostname;
		// The nameservers shown for option A must belong to a zone that still
		// exists; otherwise they leave the records before they are handed back.
		const checked = await this.withdrawLostExternalZone(live.row);
		const requiredRecords = this.requiredRecords(
			checked.name,
			status.requiredRecords,
			checked,
		);
		const dns = domainDnsSchema.safeParse(checked.dns);
		const currentDns = dns.success ? dns.data : {};
		const current =
			checked.source === "external" &&
			!this.sameRequiredRecords(currentDns.records ?? [], requiredRecords)
				? ((await this.domainsRepository.mergeDnsIfStatus(
						checked.id,
						["configuring", "active"],
						{ records: requiredRecords },
					)) ??
					(await this.domainsRepository.getByIdForScope(checked.id, scope)))
				: checked;
		const hostnameActive = this.isHostnameActive(status.status);
		const externalConfiguring =
			current.source === "external" && current.status === "configuring";

		if (hostnameActive && !externalConfiguring) {
			const active = await this.activateDomain(current);

			return { domain: mapDomain(active), requiredRecords };
		}

		const pending =
			current.source === "external"
				? await this.redispatchExternalVerification(
						current,
						scope,
						hostnameActive && externalConfiguring,
					)
				: current;

		if (current.source === "purchased") {
			await this.domainTaskDispatcher.triggerConfiguration({
				domainId: current.id,
				nonce: `manual:${randomUUID()}`,
			});
		}

		return {
			domain: mapDomain(pending),
			requiredRecords,
		};
	}

	async setAutoRenew(
		id: string,
		userId: string,
		body: UpdateDomainAutoRenewBody,
	): Promise<UpdateDomainAutoRenewResponse> {
		// Paid renewals are not wired yet (no `domain_renewal` payment-order
		// kind), so enabling auto-renew would promise a charge that cannot run.
		if (body.autoRenew) {
			throw new InvalidDomainStateError(
				"Automatic renewal is not available yet",
			);
		}

		await this.domainsRepository.getByIdForUser(id, userId);
		const updated = await this.domainsRepository.updateById(id, {
			autoRenew: body.autoRenew,
		});

		return { domain: mapDomain(updated) };
	}

	async setPrimary(
		id: string,
		scope: ProjectScope,
	): Promise<SetPrimaryDomainResponse> {
		const updated = await this.domainsRepository.setPrimary(id, scope);

		// The primary domain is the `site_url` of the app backend.
		if (updated.status === "active" && updated.projectId) {
			await this.syncProjectDomains(updated.projectId, updated.id);
		}

		return { domain: mapDomain(updated) };
	}

	async detach(id: string, scope: ProjectScope): Promise<DetachDomainResponse> {
		const row = await this.domainsRepository.getByIdForScope(id, scope);

		await this.releaseHostAssets(row);
		const updated = await this.domainsRepository.detach(id, scope);

		// Only an active domain is in the login URLs of the app.
		if (row.status === "active" && row.projectId) {
			await this.syncProjectDomains(row.projectId, row.id);
		}

		return { domain: mapDomain(updated) };
	}

	/**
	 * Frees the Cloudflare assets of each domain of a deleted project and unlinks the rows.
	 * ProjectsService.delete calls it after the soft delete, for every engine.
	 * It deletes a never-verified external row. The zone and the registration stay.
	 */
	async releaseProjectDomains(projectId: string): Promise<void> {
		const rows = await this.domainsRepository.findByProjectId(projectId);

		// One bad row must not keep the paid hostnames of the other rows.
		for (const row of rows) {
			try {
				// Nobody proved ownership, so any account may take this name (canExternalAttachReplace).
				// The row goes first. Then its live configuration run cannot store a new hostname.
				if (row.source === "external" && row.status === "configuring") {
					await this.domainsRepository.deleteById(row.id);
					await this.releaseHostAssets(row);
					continue;
				}

				// A registering or configuring row here is a purchase in progress. Its task needs the hostnames to finish the paid order.
				if (row.status !== "registering" && row.status !== "configuring") {
					await this.releaseHostAssets(row);
				}

				await this.domainsRepository.updateById(row.id, {
					isPrimary: false,
					projectId: null,
				});
			} catch (error) {
				// A row whose pointer delete fails stays linked, as in detach.
				this.logger.error(
					`Failed to release domain ${row.id} of deleted project ${projectId}`,
					getErrorMessage(error),
				);
			}
		}
	}

	/**
	 * Deletes the KV pointer of an active row and its www and apex custom hostnames.
	 * A failed pointer delete throws. A failed hostname delete only logs.
	 * detach and releaseProjectDomains call it.
	 */
	private async releaseHostAssets(row: DomainRow): Promise<void> {
		if (row.status === "active") {
			await this.domainRoutingService.deleteDomainPointer(row.name);
		}

		if (row.cfCustomHostnameId) {
			await this.bestEffortDeleteCustomHostname(row.cfCustomHostnameId, row.id);
		}

		// Purchased and external domains may also hold an apex custom hostname
		// (recorded in dns).
		const apexCustomHostnameId = apexCustomHostnameIdOf(row.dns);

		if (apexCustomHostnameId) {
			await this.bestEffortDeleteCustomHostname(apexCustomHostnameId, row.id);
		}

		// The domain's Cloudflare zone stays: the registry (or the owner of an
		// external domain) still delegates to it, so deleting it would black-hole
		// the customer's DNS. A release only frees the project attachment, never
		// the registration or its DNS.
		const zoneId = customerZoneIdOf(row.dns);

		if (zoneId) {
			this.logger.log(
				`Leaving Cloudflare zone ${zoneId} for detached domain ${row.id} in place`,
			);
		}
	}

	async transferUnlock(
		id: string,
		userId: string,
	): Promise<TransferUnlockDomainResponse> {
		const row = await this.domainsRepository.getByIdForUser(id, userId);

		if (
			row.source !== "purchased" ||
			row.provider !== "namecom" ||
			row.status === "failed"
		) {
			throw new InvalidDomainStateError(
				"Only Name.com-purchased domains can be unlocked for transfer",
			);
		}

		await this.domainProvider.setTransferLock(row.name, false);
		const authCode = await this.domainProvider.getAuthCode(row.name);
		const providerInfo = await this.domainProvider.getDomainInfo(row.name);
		const lockedUntil =
			providerInfo?.transferLockExpiresAt ??
			row.transferLockExpiresAt ??
			this.icannLockedUntil(row.createdAt);

		return {
			authCode,
			...(lockedUntil ? { lockedUntil: lockedUntil.toISOString() } : {}),
		};
	}

	async activateDomain(row: DomainRow): Promise<DomainRow> {
		// Keep the API path aligned with DomainActivationStep: publish the pointer
		// before the configuring->active CAS, accept an active CAS winner, and
		// remove the pointer after any other race.
		if (!row.projectId) {
			throw new InvalidDomainStateError(
				"Domain must be attached to a project before activation",
			);
		}

		if (row.status === "active") {
			return row;
		}

		if (row.status !== "configuring") {
			throw new InvalidDomainStateError(
				"Only configuring domains can be activated",
			);
		}

		const serving = await this.domainsRepository.findProjectServing(
			row.projectId,
		);

		// A soft-deleted project gets no new live host.
		if (!serving) {
			throw new InvalidDomainStateError(
				"Domain must be attached to a project before activation",
			);
		}

		await this.domainRoutingService.putDomainPointer(
			row.name,
			customDomainPointer(row.projectId, serving),
		);

		const active =
			row.source === "external"
				? await this.domainsRepository.activateAndClearExternalVerification(
						row.id,
						["configuring"],
					)
				: await this.domainsRepository.updateIfStatusOrNull(
						row.id,
						["configuring"],
						{ error: null, status: "active" },
					);

		if (active) {
			// Only the CAS winner syncs, so one activation queues one sync.
			if (serving.engine === "v2_app") {
				await this.recheckSuspension(active, row.projectId, serving);
				await this.syncProjectDomains(row.projectId, row.id);
			}

			return active;
		}

		const current = await this.domainsRepository.getByIdForUser(
			row.id,
			row.userId,
		);

		if (current.status === "active") {
			// The pointer write of this call can land after the recheck of the
			// winner, so this call rechecks too. The winner queues the sync.
			if (serving.engine === "v2_app") {
				await this.recheckSuspension(current, row.projectId, serving);
			}

			return current;
		}

		await this.bestEffortDeleteDomainPointer(row.name, row.id);

		throw new InvalidDomainStateError(
			"Domain state changed before activation completed",
		);
	}

	private async bestEffortDeleteDomainPointer(
		name: string,
		domainId: string,
	): Promise<void> {
		try {
			await this.domainRoutingService.deleteDomainPointer(name);
		} catch (error) {
			this.logger.warn(
				`Failed to delete domain routing pointer for ${domainId}`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	// A suspend switch rewrites only active domains. A switch between the
	// first read and the CAS does not see this row. A read after the CAS sees
	// the switch. The domain is already live, so a failure only logs.
	private async recheckSuspension(
		row: DomainRow,
		projectId: string,
		written: ProjectServing,
	): Promise<void> {
		try {
			const current =
				await this.domainsRepository.findProjectServing(projectId);

			if (
				current &&
				current.suspendedReasonCode !== written.suspendedReasonCode
			) {
				await this.domainRoutingService.putDomainPointer(
					row.name,
					customDomainPointer(projectId, current),
				);
			}
		} catch (error) {
			this.logger.error(
				`Failed to recheck the suspension for domain ${row.id} of project ${projectId}`,
				getErrorMessage(error),
			);
		}
	}

	// The domain change is already done, so a failed sync only logs. The
	// sync task also runs after the next publish of the app.
	private async syncProjectDomains(
		projectId: string,
		domainId: string,
	): Promise<void> {
		if (!this.projectDomainHook) {
			return;
		}

		try {
			const serving =
				await this.domainsRepository.findProjectServing(projectId);

			// Only a V2 app has backend login URLs to sync.
			if (serving?.engine === "v2_app") {
				await this.projectDomainHook.onProjectDomainsChanged(projectId);
			}
		} catch (error) {
			this.logger.warn(
				`Failed to sync auth URLs for domain ${domainId} of project ${projectId}`,
				getErrorMessage(error),
			);
		}
	}

	private searchCandidates(q: string): Array<{ name: string; tld: DomainTld }> {
		const normalized = q
			.trim()
			.toLowerCase()
			.replace(/^\.+|\.+$/g, "");

		if (normalized.includes(".")) {
			const parsed = this.parseSafeDomainName(normalized);

			return [{ name: parsed.name, tld: parsed.tld }];
		}

		if (!isValidDomainLabel(normalized)) {
			throw new DomainBlockedError(
				"Search must be a valid ASCII domain label or supported domain",
			);
		}

		return domainTlds.map((tld) => {
			const name = `${normalized}.${tld}`;

			if (isReservedDomainName(name)) {
				throw new DomainBlockedError("Reserved Wandit domains are blocked");
			}

			return { name, tld };
		});
	}

	private parseSafeDomainName(name: string) {
		const parsed = parseDomainName(name);

		if (!parsed) {
			throw new DomainBlockedError(
				"Domain name must be an unreserved, supported sld.tld name",
			);
		}

		return parsed;
	}

	private parseSafeExternalDomainName(name: string) {
		const parsed = parseExternalDomainName(name);

		if (!parsed) {
			throw new DomainBlockedError(
				"Domain name must be an unreserved main domain, such as example.com or example.com.dz",
			);
		}

		return parsed;
	}

	private publicAvailability(
		name: string,
		catalog: (typeof DOMAIN_TLD_CATALOG)[DomainTld],
		availability: DomainAvailability | undefined,
	): DomainAvailabilityStatus {
		if (!availability) {
			return "unavailable";
		}

		const quoteBlockReason = wholesaleQuoteBlockReason(
			availability,
			catalog.wholesaleCeilingUsd,
			{ rejectNonPositive: true },
		);

		if (quoteBlockReason === "premium") {
			return "premium_blocked";
		}

		if (!availability.available) {
			return "unavailable";
		}

		// Fail closed: a missing, non-finite, or over-ceiling wholesale quote
		// means the purchase could lose money, so it is never shown as buyable.
		if (quoteBlockReason) {
			return "premium_blocked";
		}

		if (isReservedDomainName(name)) {
			return "premium_blocked";
		}

		return "available";
	}

	private requiredRecords(
		_name: string,
		validationRecords: Array<{ name: string; type: "TXT"; value: string }>,
		row?: DomainRow,
	): RequiredDomainRecord[] {
		const dns = row ? domainDnsSchema.safeParse(row.dns) : null;
		const existingRecords = dns?.success ? (dns.data.records ?? []) : [];
		const validation = validationRequiredDomainRecords(validationRecords);
		const records = [
			wwwCnameTrafficRecord(env.DOMAINS_FALLBACK_ORIGIN),
			...validation,
		] satisfies RequiredDomainRecord[];

		return mergeRequiredDomainRecords(existingRecords, records);
	}

	/**
	 * Reads the www hostname `id` of `row`. Cloudflare deletes a hostname that stays
	 * pending for 7 days. Then this creates it again and returns the row with the new id.
	 */
	private async readOrRecreateCustomHostname(
		row: DomainRow,
		id: string,
		scope: ProjectScope,
	): Promise<{ hostname: CustomHostnameResult; row: DomainRow }> {
		try {
			return {
				hostname: await this.customHostnameService.getCustomHostnameStatus(id),
				row,
			};
		} catch (error) {
			if (!(error instanceof CustomHostnameMissingError)) {
				throw error;
			}
		}

		this.logger.warn(
			`Cloudflare deleted custom hostname ${id} for domain ${row.id}; it is created again`,
		);
		const recreated = await recreateDeletedCustomHostname(
			row,
			this.customHostnameService,
			this.domainsRepository,
		);

		if (!recreated) {
			throw new InvalidDomainStateError(
				"Domain changed during verification; try again",
			);
		}

		return {
			hostname: recreated.hostname,
			row: await this.domainsRepository.getByIdForScope(row.id, scope),
		};
	}

	private async redispatchExternalVerification(
		row: DomainRow,
		scope: ProjectScope,
		forceRestart = false,
	): Promise<DomainRow> {
		const dns = domainDnsSchema.safeParse(row.dns);
		const marker = dns.success ? dns.data.externalVerification : undefined;

		if (forceRestart) {
			return this.forceRestartExternalVerification(row.id, scope);
		}

		if (marker) {
			const restart =
				await this.domainsRepository.prepareExternalVerificationRestart(row.id);

			if (!restart) {
				const current = await this.domainsRepository.getByIdForScope(
					row.id,
					scope,
				);
				const currentDns = domainDnsSchema.safeParse(current.dns);

				if (
					current.status !== "configuring" ||
					!currentDns.success ||
					!currentDns.data.externalVerification
				) {
					return current;
				}

				throw new InvalidDomainStateError(
					"External domain verification could not be restarted",
				);
			}

			await this.domainTaskDispatcher.triggerConfiguration({
				domainId: row.id,
				nonce: restart.nonce,
			});
			await this.domainsRepository.clearExternalVerificationMarker(
				row.id,
				restart.stalledAt,
			);

			return this.domainsRepository.getByIdForScope(row.id, scope);
		}

		const cursor = await this.domainsRepository.readCursor(row.id);

		await this.domainTaskDispatcher.triggerConfiguration({
			domainId: row.id,
			nonce: cursor?.nonce ?? String(row.updatedAt.getTime()),
		});

		return this.domainsRepository.getByIdForScope(row.id, scope);
	}

	private async forceRestartExternalVerification(
		domainId: string,
		scope: ProjectScope,
	): Promise<DomainRow> {
		const nonce = `manual-restart:${randomUUID()}`;
		let expectedCursor = await this.domainsRepository.readCursor(domainId);

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const restart =
				await this.domainsRepository.prepareExternalVerificationRestart(
					domainId,
					{
						expectedNonce: expectedCursor?.nonce ?? null,
						nonce,
					},
				);

			if (restart) {
				return this.handoffExternalVerificationRestart(
					domainId,
					scope,
					restart.nonce,
				);
			}

			const current = await this.domainsRepository.getByIdForScope(
				domainId,
				scope,
			);

			if (current.source !== "external" || current.status !== "configuring") {
				return current;
			}

			const winner = await this.domainsRepository.readCursor(domainId);

			if (
				winner &&
				winner.nonce !== expectedCursor?.nonce &&
				winner.nonce.startsWith("manual-restart:")
			) {
				return this.handoffExternalVerificationRestart(
					domainId,
					scope,
					winner.nonce,
				);
			}

			expectedCursor = winner;
		}

		throw new InvalidDomainStateError(
			"External domain verification could not be restarted",
		);
	}

	private async handoffExternalVerificationRestart(
		domainId: string,
		scope: ProjectScope,
		nonce: string,
	): Promise<DomainRow> {
		await this.domainTaskDispatcher.triggerConfiguration({ domainId, nonce });

		const current = await this.domainsRepository.getByIdForScope(
			domainId,
			scope,
		);
		const dns = domainDnsSchema.safeParse(current.dns);
		const marker = dns.success ? dns.data.externalVerification : undefined;

		if (!marker) {
			return current;
		}

		await this.domainsRepository.clearExternalVerificationMarker(
			domainId,
			marker.stalledAt,
		);

		return this.domainsRepository.getByIdForScope(domainId, scope);
	}

	/**
	 * Manual verify of an external row that exposes a zone: when that zone no
	 * longer exists in Cloudflare (deleted out of band, purged while pending),
	 * its nameservers are withdrawn from `dns.records` and the zone keys are
	 * cleared, so no UI keeps recommending option A for a zone nobody hosts. A
	 * `configuring` row is redispatched so the fulfillment runner can apply its
	 * current ownership gate before replacing the zone; an `active` row stays on
	 * option B. A failed check is logged and changes nothing.
	 */
	private async withdrawLostExternalZone(row: DomainRow): Promise<DomainRow> {
		const dns = domainDnsSchema.safeParse(row.dns);
		const zoneId = dns.success ? dns.data.zoneId : undefined;

		if (row.source !== "external" || !dns.success || !zoneId) {
			return row;
		}

		let status: string | null;

		try {
			status = await this.customerZoneService.getZoneStatus(zoneId);
		} catch (error) {
			this.logger.warn(
				`Cloudflare zone check deferred for external domain ${row.id}`,
				error instanceof Error ? error.message : String(error),
			);

			return row;
		}

		if (status !== null) {
			return row;
		}

		this.logger.warn(
			`Cloudflare zone ${zoneId} for domain ${row.id} no longer exists; its nameservers are withdrawn`,
		);

		const withdrawn = await this.domainsRepository.mergeDnsIfStatus(
			row.id,
			["configuring", "active"],
			withdrawnCustomerZoneDnsPatch(dns.data, zoneId),
		);

		return withdrawn ?? row;
	}

	private sameRequiredRecords(
		current: readonly RequiredDomainRecord[],
		next: readonly RequiredDomainRecord[],
	): boolean {
		return (
			current.length === next.length &&
			current.every((record, index) => {
				const candidate = next[index];

				return (
					candidate?.name === record.name &&
					candidate.purpose === record.purpose &&
					candidate.type === record.type &&
					candidate.value === record.value
				);
			})
		);
	}

	private isHostnameActive(status: string) {
		return status === "active";
	}

	private icannLockedUntil(createdAt: Date): Date | null {
		const lockedUntil = new Date(createdAt);
		lockedUntil.setUTCDate(lockedUntil.getUTCDate() + 60);

		return lockedUntil > new Date() ? lockedUntil : null;
	}

	private async bestEffortDeleteCustomHostname(
		customHostnameId: string,
		domainId: string,
	): Promise<void> {
		try {
			await this.customHostnameService.deleteCustomHostname(customHostnameId);
		} catch (error) {
			// The hostname id is in the text: after a row delete, this log is the only record of the paid hostname.
			this.logger.warn(
				`Failed to delete Cloudflare custom hostname ${customHostnameId} for domain ${domainId}`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	assertDomainAvailable(
		name: string,
		availability: DomainAvailability | undefined,
	): void {
		if (!availability?.available) {
			throw new DomainNotAvailableError(name);
		}

		const parsed = this.parseSafeDomainName(name);
		const catalog = DOMAIN_TLD_CATALOG[parsed.tld];

		if (
			wholesaleQuoteBlockReason(availability, catalog.wholesaleCeilingUsd, {
				rejectNonPositive: true,
			})
		) {
			throw new PremiumDomainBlockedError(name);
		}
	}
}
