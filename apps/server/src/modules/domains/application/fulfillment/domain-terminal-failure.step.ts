/**
 * Ends a domain purchase or setup that cannot succeed.
 * It fails the row, refunds the order, and deletes the Cloudflare assets.
 * DomainPurchaseOrchestrator, DomainConfigurationRunner, and DomainPurchaseFailureFinalizer call it.
 * It reaches the order fence, the refund task, and the repositories through its dependencies.
 * A domain that the registrar already registered gets a staff note and no refund.
 */
import type { DomainStatus } from "@wandit/contracts";

import {
	bestEffortDeleteCustomerZone,
	bestEffortDeleteCustomHostname,
	bestEffortDeleteDomainPointer,
} from "./domain-assets-cleanup";
import type {
	DomainFulfillmentLogger,
	DomainFulfillmentOrder,
	DomainFulfillmentPatch,
	DomainFulfillmentRow,
} from "./domain-fulfillment.contracts";
import {
	domainFailureSummary,
	MissingDomainPaymentOrderError,
} from "./domain-fulfillment.errors";

/** Row error of a registered domain whose setup failed. The customer sees it on the domain card. */
const REGISTERED_DOMAIN_SETUP_FAILED =
	"Domain is registered, but its setup did not finish. Support completes it.";

export type DomainTerminalFailureResult = {
	status: "active" | "failed" | "unchanged";
};

export type DomainTerminalFailureErrorTags = {
	domainId: string;
	orderId: string;
};

type DomainTerminalFailureDependencies = {
	deleteCustomHostname(id: string): Promise<void>;
	deleteDomainPointer(name: string): Promise<void>;
	deleteZone(id: string): Promise<void>;
	dispatchRefund(orderId: string, failureReason: string): Promise<void>;
	findDomainForUpdate(
		orderId: string,
		transaction: unknown,
	): Promise<DomainFulfillmentRow | null>;
	logger: DomainFulfillmentLogger;
	markDomainFailed(
		domainId: string,
		summary: string,
	): Promise<DomainFulfillmentRow>;
	markOrderFailed(
		orderId: string,
		summary: string,
		transaction: unknown,
	): Promise<DomainFulfillmentOrder | null>;
	markOrderFulfilled(orderId: string): Promise<unknown>;
	/** Writes a staff note on an order that keeps its money. Null when the order is not `paid` or `fulfilling`. */
	recordPaidOrderReviewNote(
		orderId: string,
		note: string,
	): Promise<DomainFulfillmentOrder | null>;
	reportError(error: unknown, tags: DomainTerminalFailureErrorTags): void;
	updateDomainIfStatus(
		domainId: string,
		statuses: DomainStatus[],
		patch: DomainFulfillmentPatch,
		transaction: unknown,
	): Promise<DomainFulfillmentRow | null>;
	withOrderFulfillmentFence<T>(
		orderId: string,
		operation: (
			order: DomainFulfillmentOrder,
			transaction: unknown,
		) => Promise<T>,
	): Promise<T>;
};

export class DomainTerminalFailureStep {
	constructor(
		private readonly dependencies: DomainTerminalFailureDependencies,
	) {}

	async execute(
		row: DomainFulfillmentRow,
		error: unknown,
		options?: { orderId: string | null },
	): Promise<DomainTerminalFailureResult> {
		const orderId = options ? options.orderId : row.paymentOrderId;
		const failure = domainFailureSummary(error);

		if (!orderId) {
			if (row.status === "registering" || row.status === "configuring") {
				this.reportError(row.id, null, error);
			}

			if (error instanceof MissingDomainPaymentOrderError) {
				await this.failMissingOrder(row, failure);
			} else {
				await this.failWithoutOrder(row, failure);
			}

			return { status: "failed" };
		}

		const current = await this.dependencies.withOrderFulfillmentFence(
			orderId,
			async (order, transaction) => {
				const lockedDomain = await this.dependencies.findDomainForUpdate(
					orderId,
					transaction,
				);

				if (!lockedDomain || lockedDomain.id !== row.id) {
					throw new Error(
						`Payment order ${orderId} has no matching domain ${row.id}`,
					);
				}

				if (lockedDomain.status === "active" || order.status === "fulfilled") {
					return lockedDomain;
				}

				if (
					lockedDomain.status === "registering" ||
					lockedDomain.status === "configuring"
				) {
					this.reportError(lockedDomain.id, orderId, error);
				}

				// Product rule: Name.com cannot undo a registration, and the customer keeps the name for one year.
				// A registered domain gets a staff review, never an automatic refund.
				const isRegistered = lockedDomain.providerDomainId !== null;
				const needsRefund =
					!isRegistered &&
					(order.status === "paid" ||
						order.status === "fulfilling" ||
						order.status === "failed");

				if (needsRefund) {
					await this.dependencies.dispatchRefund(orderId, failure);
				}

				const failedDomain =
					lockedDomain.status === "failed"
						? lockedDomain
						: await this.dependencies.updateDomainIfStatus(
								lockedDomain.id,
								["registering", "configuring"],
								{
									error: isRegistered
										? REGISTERED_DOMAIN_SETUP_FAILED
										: failure,
									isPrimary: false,
									status: "failed",
								},
								transaction,
							);
				if (
					needsRefund &&
					(order.status === "paid" || order.status === "fulfilling")
				) {
					await this.dependencies.markOrderFailed(
						orderId,
						failure,
						transaction,
					);
				}

				return failedDomain ?? lockedDomain;
			},
		);

		if (current.status === "active") {
			await this.dependencies.markOrderFulfilled(orderId);

			return { status: "active" };
		}

		if (current.status !== "failed") {
			return { status: "unchanged" };
		}

		// The order of a registered domain keeps its money, so staff must finish the setup.
		// The note write uses its own connection, so it must wait until the fence releases the order row.
		// Each call writes the note. A retry after a failed write then adds it.
		// The text does not change on a replay, so the SQL position() check keeps one copy.
		if (current.providerDomainId !== null) {
			await this.dependencies.recordPaidOrderReviewNote(
				orderId,
				`Manual review required: domain ${current.name} is registered, but its setup did not finish. No automatic refund.`,
			);
		}

		await bestEffortDeleteCustomHostname(current, this.dependencies);
		await bestEffortDeleteCustomerZone(current, this.dependencies);
		await bestEffortDeleteDomainPointer(current, this.dependencies);

		return { status: "failed" };
	}

	private reportError(
		domainId: string,
		orderId: string | null,
		error: unknown,
	): void {
		// Terminal failures complete normally after storing a sanitized summary,
		// so this is the only report point for the original provider error. Failed
		// row replays from Trigger onFailure are guarded before reaching this call.
		this.dependencies.reportError(error, {
			domainId,
			orderId: orderId ?? "none",
		});
	}

	private async failMissingOrder(
		row: DomainFulfillmentRow,
		failure: string,
	): Promise<void> {
		await bestEffortDeleteCustomHostname(row, this.dependencies);
		await bestEffortDeleteCustomerZone(row, this.dependencies);
		await this.dependencies.markDomainFailed(row.id, failure);
	}

	private async failWithoutOrder(
		row: DomainFulfillmentRow,
		failure: string,
	): Promise<void> {
		this.dependencies.logger.warn(
			`Domain ${row.id} failed terminally with no payment order attached; nothing to refund`,
		);
		await bestEffortDeleteCustomHostname(row, this.dependencies);
		await bestEffortDeleteCustomerZone(row, this.dependencies);
		await bestEffortDeleteDomainPointer(row, this.dependencies);
		await this.dependencies.markDomainFailed(row.id, failure);
	}
}
