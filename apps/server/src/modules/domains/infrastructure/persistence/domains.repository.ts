/**
 * Drizzle access to `domains`, plus the few `projects`, `user`, and
 * `payment_orders` reads the domain flows need. The domains, orders, and
 * app-builder modules and the Trigger runtimes in `src/trigger` call it.
 */
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import type {
	DomainDns,
	DomainPriceSnapshot,
	DomainStatus,
	DomainTld,
	PaymentOrderStatus,
	Registrant,
} from "@wandit/contracts";
import { domainDnsSchema } from "@wandit/contracts";
import { and, asc, desc, eq, inArray, or, sql } from "@wandit/db";
import { user } from "@wandit/db/schema/auth";
import { domains } from "@wandit/db/schema/domains";
import { paymentOrders } from "@wandit/db/schema/orders";
import { projects } from "@wandit/db/schema/projects";
import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import {
	type ProjectScope,
	projectScopePredicate,
} from "../../../projects/domain/project-scope";
import type { ProjectServing } from "../../application/fulfillment/domain-activation.step";
import {
	DOMAIN_CONFIGURATION_MAX_ATTEMPT,
	type DomainConfigurationCursor,
	parseDomainConfigurationCursor,
} from "../../application/fulfillment/domain-fulfillment.contracts";
import {
	DomainAlreadyExistsError,
	ExternalDomainLimitReachedError,
	InvalidDomainStateError,
} from "../../domain/errors/domain.errors";

export type DomainRow = typeof domains.$inferSelect;

export const DOMAIN_REPOSITORY_MAX_BATCH_SIZE = 100;

/**
 * 20. Bounds the Cloudflare hostname cost of one account and protects the 50,000 hostname cap of the zone.
 * It applies to the external rows of one user that have a project and status `configuring` or `active`.
 */
export const MAX_EXTERNAL_DOMAINS_PER_USER = 20;

export type StaleDomainPurchaseCandidate = {
	domainId: string;
	domainStatus: DomainStatus;
	orderId: string;
	orderStatus: PaymentOrderStatus;
	updatedAt: Date;
};

export type StaleDomainConfigurationCandidate = {
	domainId: string;
	nonce: string;
	updatedAt: Date;
};

export type ExternalVerificationRestart = {
	attempts: number;
	nonce: string;
	stalledAt: string;
};

export type ExternalVerificationRestartCursorInput = {
	expectedNonce: string | null;
	nonce: string;
};

export type FindStaleDomainPurchaseCandidatesInput = {
	limit: number;
	staleBefore: Date;
};

export type FindStaleDomainConfigurationCandidatesInput = {
	limit: number;
	staleBefore: Date;
};

export type FindExternalDelegationReminderCandidatesInput = {
	after?: { createdAt: Date; id: string };
	createdBefore: Date;
	limit: number;
};

export type DomainTransaction = Parameters<
	Parameters<Database["transaction"]>[0]
>[0];

type CreatePurchasedOrderDomainInput = {
	name: string;
	paymentOrderId: string;
	priceSnapshot: DomainPriceSnapshot;
	projectId: string | null;
	registrant: Registrant;
	tld: DomainTld;
	userId: string;
	whoisPrivacy: boolean;
};

type PurchasedDomainInsertInput = {
	name: string;
	paymentOrderId?: string;
	priceSnapshot: DomainPriceSnapshot;
	projectId: string | null;
	registrant: Registrant;
	tld: DomainTld;
	userId: string;
	whoisPrivacy?: boolean;
};

type CreateExternalDomainInput = {
	name: string;
	projectId: string;
	tld: string;
	userId: string;
};

/**
 * The account that connects a name, from `projectOwnerColumns(scope)`.
 * Personal scope: the workspace owner and a null org. Org scope: the actor and the org.
 */
export type DomainAttacher = {
	organizationId: string | null;
	userId: string;
};

type RelinkPurchasedDomainInput = {
	attacher: DomainAttacher;
	name: string;
	/** The live project of the attach scope that gets the domain. */
	projectId: string;
};

type DomainUpdate = Partial<
	Pick<
		typeof domains.$inferInsert,
		| "autoRenew"
		| "cfCustomHostnameId"
		| "dns"
		| "error"
		| "expiresAt"
		| "isPrimary"
		| "priceSnapshot"
		| "projectId"
		| "provider"
		| "providerDomainId"
		| "providerOrderId"
		| "providerTotalPaidUsd"
		| "status"
		| "transferLockExpiresAt"
	>
>;

/** Scoped reads check project access; the task paths read by id only. */
@Injectable()
export class DomainsRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	async assertProjectAccessible(
		scope: ProjectScope,
		projectId: string,
	): Promise<void> {
		const [project] = await this.db
			.select({ id: projects.id })
			.from(projects)
			.where(
				and(
					eq(projects.id, projectId),
					projectScopePredicate(scope),
					sql`${projects.deletedAt} IS NULL`,
				),
			)
			.limit(1);

		if (!project) {
			throw new NotFoundException("Project not found");
		}
	}

	/**
	 * Reads the engine and the suspension of a live project, by id only: the
	 * activation task has no scope. Null for a missing or soft-deleted project.
	 */
	async findProjectServing(projectId: string): Promise<ProjectServing | null> {
		const [project] = await this.db
			.select({
				engine: projects.engine,
				suspendedReasonCode: projects.suspendedReasonCode,
			})
			.from(projects)
			.where(
				and(eq(projects.id, projectId), sql`${projects.deletedAt} IS NULL`),
			)
			.limit(1);

		return project ?? null;
	}

	async listByProject(
		projectId: string,
		scope: ProjectScope,
	): Promise<DomainRow[]> {
		await this.assertProjectAccessible(scope, projectId);

		// Every attached domain shows, whichever member bought it: an admin of a
		// shared personal workspace buys for the owner's project. Project access
		// is already proven above, and mutations are role-gated.
		return this.db
			.select()
			.from(domains)
			.where(eq(domains.projectId, projectId))
			.orderBy(desc(domains.createdAt), desc(domains.id));
	}

	/**
	 * Scope-aware access for PROJECT-side domain management (verify, primary,
	 * detach). The domain must be attached to a project of this scope — which
	 * member bought it does not matter (asset-side ops like auto-renew stay
	 * purchaser-only elsewhere). The personal owner also reaches every domain
	 * that the owner bought, attached or not.
	 */
	async getByIdForScope(id: string, scope: ProjectScope): Promise<DomainRow> {
		// Only the personal owner keeps purchaser access. Other actors need the
		// project join, so the Restricted rule of the project applies to them.
		const ownerPurchase =
			scope.kind === "personal" && scope.actorUserId === scope.ownerUserId
				? eq(domains.userId, scope.ownerUserId)
				: undefined;

		const [row] = await this.db
			.select({ domains })
			.from(domains)
			.leftJoin(
				projects,
				and(
					eq(projects.id, domains.projectId),
					projectScopePredicate(scope),
					sql`${projects.deletedAt} IS NULL`,
				),
			)
			.where(
				and(
					eq(domains.id, id),
					or(sql`${projects.id} IS NOT NULL`, ownerPurchase),
				),
			)
			.limit(1);

		return this.expectRow(row?.domains);
	}

	async getByIdForUser(id: string, userId: string): Promise<DomainRow> {
		const [row] = await this.db
			.select()
			.from(domains)
			.where(and(eq(domains.id, id), eq(domains.userId, userId)))
			.limit(1);

		return this.expectRow(row);
	}

	async getById(id: string): Promise<DomainRow | null> {
		const [row] = await this.db
			.select()
			.from(domains)
			.where(eq(domains.id, id))
			.limit(1);

		return row ?? null;
	}

	async findByName(name: string): Promise<DomainRow | null> {
		const [row] = await this.db
			.select()
			.from(domains)
			.where(eq(domains.name, name))
			.limit(1);

		return row ?? null;
	}

	async findByPaymentOrderId(
		paymentOrderId: string,
	): Promise<DomainRow | null> {
		const [row] = await this.db
			.select()
			.from(domains)
			.where(eq(domains.paymentOrderId, paymentOrderId))
			.limit(1);

		return row ?? null;
	}

	async findOwnerEmail(userId: string): Promise<string | null> {
		const [row] = await this.db
			.select({ email: user.email })
			.from(user)
			.where(eq(user.id, userId))
			.limit(1);

		return row?.email ?? null;
	}

	async findExternalDelegationReminderCandidates(
		input: FindExternalDelegationReminderCandidatesInput,
	): Promise<DomainRow[]> {
		const after = input.after
			? or(
					sql`${domains.createdAt} > ${input.after.createdAt}`,
					and(
						eq(domains.createdAt, input.after.createdAt),
						sql`${domains.id} > ${input.after.id}::uuid`,
					),
				)
			: undefined;

		return this.db
			.select()
			.from(domains)
			.where(
				and(
					eq(domains.source, "external"),
					sql`${domains.dns} ->> 'zoneId' IS NOT NULL`,
					sql`${domains.dns} -> 'apexConfigured' = 'true'::jsonb`,
					sql`${domains.dns} -> 'zoneActive' IS DISTINCT FROM 'true'::jsonb`,
					sql`${domains.externalDelegationReminderSentAt} IS NULL`,
					sql`COALESCE((${domains.dns} ->> 'zoneNameserversExposedAt')::timestamptz, ${domains.createdAt}) < ${input.createdBefore}`,
					after,
				),
			)
			.orderBy(asc(domains.createdAt), asc(domains.id))
			.limit(boundedRepositoryLimit(input.limit));
	}

	async findStalePurchaseCandidates(
		input: FindStaleDomainPurchaseCandidatesInput,
	): Promise<StaleDomainPurchaseCandidate[]> {
		return this.db
			.select({
				domainId: domains.id,
				domainStatus: domains.status,
				orderId: paymentOrders.id,
				orderStatus: paymentOrders.status,
				updatedAt: domains.updatedAt,
			})
			.from(domains)
			.innerJoin(paymentOrders, eq(paymentOrders.id, domains.paymentOrderId))
			.where(
				and(
					sql`${domains.updatedAt} <= ${input.staleBefore}`,
					or(
						and(
							inArray(domains.status, ["registering", "configuring"]),
							inArray(paymentOrders.status, ["paid", "fulfilling"]),
						),
						and(
							eq(domains.status, "active"),
							eq(paymentOrders.status, "fulfilling"),
						),
					),
				),
			)
			.orderBy(asc(domains.updatedAt), asc(domains.id))
			.limit(boundedRepositoryLimit(input.limit));
	}

	async findStaleConfigurationCandidates(
		input: FindStaleDomainConfigurationCandidatesInput,
	): Promise<StaleDomainConfigurationCandidate[]> {
		const rows = await this.db
			.select({
				dns: domains.dns,
				domainId: domains.id,
				updatedAt: domains.updatedAt,
			})
			.from(domains)
			.where(
				and(
					sql`${domains.updatedAt} <= ${input.staleBefore}`,
					eq(domains.source, "external"),
					eq(domains.status, "configuring"),
					sql`${domains.cfCustomHostnameId} IS NOT NULL`,
					sql`COALESCE((${domains.dns} -> 'triggerConfiguration') @> jsonb_build_object('nextAttempt', ${DOMAIN_CONFIGURATION_MAX_ATTEMPT}::integer), false) = false`,
				),
			)
			.orderBy(asc(domains.updatedAt), asc(domains.id))
			.limit(boundedRepositoryLimit(input.limit));

		return rows.flatMap((row) => {
			const cursor = cursorFromDns(row.dns);

			if (cursor?.nextAttempt === DOMAIN_CONFIGURATION_MAX_ATTEMPT) {
				return [];
			}

			return [
				{
					domainId: row.domainId,
					nonce: cursor?.nonce ?? String(row.updatedAt.getTime()),
					updatedAt: row.updatedAt,
				},
			];
		});
	}

	async initializeCursor(
		domainId: string,
		input: { adoptExistingNonce: boolean; nonce: string },
	): Promise<DomainConfigurationCursor | null> {
		const result = await this.db.$client.query<{ dns: unknown }>(
			`UPDATE domains
			 SET dns = CASE
			   WHEN jsonb_typeof(
			     (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			       -> 'triggerConfiguration'
			   ) = 'object'
			   AND (
			     $3::boolean
			     OR (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			       -> 'triggerConfiguration' ->> 'nonce' = $2::text
			   )
			   THEN CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END
			   ELSE (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     || jsonb_build_object(
			       'triggerConfiguration',
			       jsonb_build_object(
			         'nonce', $2::text,
			         'nextAttempt', 0,
			         'nextProbeAt', NULL
			       )
			     )
			 END,
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND status = 'configuring'
			 RETURNING dns`,
			[domainId, input.nonce, input.adoptExistingNonce],
		);

		return cursorFromDns(result.rows[0]?.dns);
	}

	async readCursor(
		domainId: string,
	): Promise<DomainConfigurationCursor | null> {
		// Reads remain available after activation/failure so the runner can remove
		// the matching private cursor after the lifecycle CAS changes status.
		const result = await this.db.$client.query<{ dns: unknown }>(
			`SELECT dns
			 FROM domains
			 WHERE id = $1::uuid
			 LIMIT 1`,
			[domainId],
		);

		return cursorFromDns(result.rows[0]?.dns);
	}

	async advanceCursor(
		domainId: string,
		input: {
			expectedAttempt: number;
			nextAttempt: number;
			nextProbeAt: Date;
			nonce: string;
		},
	): Promise<boolean> {
		const nextProbeAt = input.nextProbeAt.toISOString();
		const persisted = parseDomainConfigurationCursor({
			nextAttempt: input.nextAttempt,
			nextProbeAt,
			nonce: input.nonce,
		});
		parseDomainConfigurationCursor({
			nextAttempt: input.expectedAttempt,
			nextProbeAt: null,
			nonce: input.nonce,
		});

		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET dns = (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     || jsonb_build_object(
			       'triggerConfiguration',
			       jsonb_build_object(
			         'nonce', $2::text,
			         'nextAttempt', $4::integer,
			         'nextProbeAt', $5::text
			       )
			     ),
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND status = 'configuring'
			   AND (dns -> 'triggerConfiguration') @> jsonb_build_object(
			     'nonce', $2::text,
			     'nextAttempt', $3::integer
			   )
			 RETURNING id`,
			[
				domainId,
				persisted.nonce,
				input.expectedAttempt,
				persisted.nextAttempt,
				nextProbeAt,
			],
		);

		return result.rows.length === 1;
	}

	async markExternalVerificationStalled(
		domainId: string,
		input: {
			attempts: number;
			expectedAttempt: number;
			nonce: string;
			stalledAt: Date;
		},
	): Promise<boolean> {
		parseDomainConfigurationCursor({
			nextAttempt: input.expectedAttempt,
			nextProbeAt: null,
			nonce: input.nonce,
		});

		if (!Number.isInteger(input.attempts) || input.attempts < 1) {
			throw new TypeError("attempts must be a positive integer");
		}

		const stalledAt = input.stalledAt.toISOString();
		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET dns = (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     || jsonb_build_object(
			       'externalVerification',
			       jsonb_build_object(
			         'stalledAt', $4::text,
			         'attempts', $5::integer
			       )
			     ),
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND source = 'external'
			   AND status = 'configuring'
			   AND (dns -> 'triggerConfiguration') @> jsonb_build_object(
			     'nonce', $2::text,
			     'nextAttempt', $3::integer
			   )
			 RETURNING id`,
			[domainId, input.nonce, input.expectedAttempt, stalledAt, input.attempts],
		);

		return result.rows.length === 1;
	}

	async prepareExternalVerificationRestart(
		domainId: string,
	): Promise<ExternalVerificationRestart | null>;
	async prepareExternalVerificationRestart(
		domainId: string,
		input: ExternalVerificationRestartCursorInput,
	): Promise<DomainConfigurationCursor | null>;
	async prepareExternalVerificationRestart(
		domainId: string,
		input?: ExternalVerificationRestartCursorInput,
	): Promise<DomainConfigurationCursor | ExternalVerificationRestart | null> {
		if (input) {
			const cursor = parseDomainConfigurationCursor({
				nextAttempt: 0,
				nextProbeAt: null,
				nonce: input.nonce,
			});

			if (input.expectedNonce !== null) {
				parseDomainConfigurationCursor({
					nextAttempt: 0,
					nextProbeAt: null,
					nonce: input.expectedNonce,
				});
			}

			const result = await this.db.$client.query<{ dns: unknown }>(
				`UPDATE domains
				 SET dns = (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
				     || jsonb_build_object(
				       'triggerConfiguration',
				       jsonb_build_object(
				         'nonce', $3::text,
				         'nextAttempt', 0,
				         'nextProbeAt', NULL
				       )
				     ),
				 updated_at = updated_at
				 WHERE id = $1::uuid
				   AND source = 'external'
				   AND status = 'configuring'
				   AND (
				     ($2::text IS NULL AND dns -> 'triggerConfiguration' ->> 'nonce' IS NULL)
				     OR dns -> 'triggerConfiguration' ->> 'nonce' = $2::text
				   )
				 RETURNING dns`,
				[domainId, input.expectedNonce, cursor.nonce],
			);

			return cursorFromDns(result.rows[0]?.dns);
		}

		const result = await this.db.$client.query<{ dns: unknown }>(
			`UPDATE domains
			 SET dns = CASE
			   WHEN dns -> 'triggerConfiguration' ->> 'nonce'
			     = 'manual-restart:' || (dns -> 'externalVerification' ->> 'stalledAt')
			   THEN dns
			   ELSE (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     || jsonb_build_object(
			       'triggerConfiguration',
			       jsonb_build_object(
			         'nonce', 'manual-restart:' || (dns -> 'externalVerification' ->> 'stalledAt'),
			         'nextAttempt', 0,
			         'nextProbeAt', NULL
			       )
			     )
			 END,
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND source = 'external'
			   AND status = 'configuring'
			   AND jsonb_typeof(dns -> 'externalVerification') = 'object'
			   AND jsonb_typeof(dns -> 'triggerConfiguration') = 'object'
			   AND dns -> 'externalVerification' ->> 'stalledAt' IS NOT NULL
			 RETURNING dns`,
			[domainId],
		);

		const dns = result.rows[0]?.dns;
		const cursor = cursorFromDns(dns);
		const marker = externalVerificationFromDns(dns);

		if (!cursor || !marker) {
			return null;
		}

		return { ...marker, nonce: cursor.nonce };
	}

	async clearExternalVerificationMarker(
		domainId: string,
		stalledAt: string,
	): Promise<boolean> {
		const parsedAt = new Date(stalledAt);

		if (
			Number.isNaN(parsedAt.getTime()) ||
			parsedAt.toISOString() !== stalledAt
		) {
			throw new TypeError("stalledAt must be an ISO date string");
		}

		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET dns = (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     - 'externalVerification',
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND source = 'external'
			   AND (dns -> 'externalVerification') @> jsonb_build_object(
			     'stalledAt', $2::text
			   )
			 RETURNING id`,
			[domainId, stalledAt],
		);

		return result.rows.length === 1;
	}

	async activateAndClearExternalVerification(
		domainId: string,
		statuses: Extract<DomainStatus, "active" | "configuring">[],
	): Promise<DomainRow | null> {
		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET status = 'active',
			 error = NULL,
			 dns = (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			   - 'externalVerification',
			 updated_at = NOW()
			 WHERE id = $1::uuid
			   AND source = 'external'
			   AND status = ANY($2::domain_status[])
			 RETURNING *`,
			[domainId, statuses],
		);

		return result.rows.length === 1 ? this.getById(domainId) : null;
	}

	async clearCursor(domainId: string, nonce: string): Promise<boolean> {
		parseDomainConfigurationCursor({
			nextAttempt: 0,
			nextProbeAt: null,
			nonce,
		});

		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET dns = (CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     - 'triggerConfiguration',
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND (dns -> 'triggerConfiguration') @> jsonb_build_object(
			     'nonce', $2::text
			   )
			 RETURNING id`,
			[domainId, nonce],
		);

		// Activation and terminalization change the domain status before cleanup,
		// so nonce matching, rather than a configuring-only predicate, owns clear.
		return result.rows.length === 1;
	}

	async findByPaymentOrderIdForUpdate(
		paymentOrderId: string,
		tx: DomainTransaction,
	): Promise<DomainRow | null> {
		// This is the same lock used by findOrCreatePurchasedForOrder. A refund
		// therefore either sees and fences the linked row, or commits the refunded
		// order before a stale fulfillment is allowed to create that row.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext('domain-order:' || ${paymentOrderId}::text))`,
		);
		const [row] = await tx
			.select()
			.from(domains)
			.where(eq(domains.paymentOrderId, paymentOrderId))
			.limit(1)
			.for("update");

		return row ?? null;
	}

	async findOrCreatePurchasedForOrder(
		input: CreatePurchasedOrderDomainInput,
	): Promise<DomainRow> {
		return this.db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext('domain-order:' || ${input.paymentOrderId}::text))`,
			);
			const [order] = await tx
				.select({ status: paymentOrders.status })
				.from(paymentOrders)
				.where(eq(paymentOrders.id, input.paymentOrderId))
				.limit(1)
				.for("update");

			if (!order || !["paid", "fulfilling"].includes(order.status)) {
				throw new InvalidDomainStateError(
					"Payment order is no longer eligible for domain fulfillment",
				);
			}

			const [existing] = await tx
				.select()
				.from(domains)
				.where(eq(domains.paymentOrderId, input.paymentOrderId))
				.limit(1);

			if (existing) {
				return existing;
			}

			// A purchase takes the name only from a failed or transferred-out row.
			await this.deleteReplaceableNameOrThrow(tx, input.name, (holder) =>
				isTerminalDomainStatus(holder.status),
			);

			return this.insertPurchased(tx, input);
		});
	}

	async createExternal(input: CreateExternalDomainInput): Promise<DomainRow> {
		return this.insertExternal(this.db, input);
	}

	/**
	 * Inserts a `configuring` external row for the attach API. It first deletes
	 * a row with the same name when `canExternalAttachReplace` allows it.
	 * Else it throws DomainAlreadyExistsError. It throws ExternalDomainLimitReachedError
	 * when `input.userId` already holds MAX_EXTERNAL_DOMAINS_PER_USER connected external domains.
	 */
	async createExternalReplacingReleased(
		input: CreateExternalDomainInput & { attacher: DomainAttacher },
	): Promise<DomainRow> {
		return this.db.transaction(async (tx) => {
			// Lock: parallel attaches of one user wait here, so the count below is exact.
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext('domain-attach:' || ${input.userId}::text))`,
			);
			await this.deleteReplaceableNameOrThrow(tx, input.name, (holder) =>
				canExternalAttachReplace(holder, input.attacher),
			);

			// After the delete, so a replaced row of the same user does not count.
			const [attached] = await tx
				.select({ count: sql<number>`count(*)::int`.mapWith(Number) })
				.from(domains)
				.where(
					and(
						eq(domains.userId, input.userId),
						eq(domains.source, "external"),
						sql`${domains.projectId} IS NOT NULL`,
						inArray(domains.status, ["configuring", "active"]),
					),
				);

			if ((attached?.count ?? 0) >= MAX_EXTERNAL_DOMAINS_PER_USER) {
				throw new ExternalDomainLimitReachedError(
					MAX_EXTERNAL_DOMAINS_PER_USER,
				);
			}

			return this.insertExternal(tx, input);
		});
	}

	/**
	 * Moves the attacher's own purchased orphan named `input.name` to `input.projectId`.
	 * Keeps the row id, registrar data, expiry, auto-renew, and DNS.
	 * Null when `canRelinkPurchasedDomain` refuses or no row has the name.
	 */
	async relinkPurchasedDomain(
		input: RelinkPurchasedDomainInput,
	): Promise<DomainRow | null> {
		return this.db.transaction(async (tx) => {
			const holder = await this.lockNameHolder(tx, input.name);

			if (
				!holder ||
				!canRelinkPurchasedDomain(holder, input.attacher, input.projectId)
			) {
				return null;
			}

			// A move clears the mark: the new project can already have a primary (unique index).
			// A re-connect on the same project keeps it, so the login URL order stays.
			const [row] = await tx
				.update(domains)
				.set(
					holder.projectId === input.projectId
						? { projectId: input.projectId }
						: { isPrimary: false, projectId: input.projectId },
				)
				.where(eq(domains.id, holder.id))
				.returning();

			return this.expectRow(row);
		});
	}

	async deleteById(id: string): Promise<void> {
		await this.db.delete(domains).where(eq(domains.id, id));
	}

	async updateById(id: string, patch: DomainUpdate): Promise<DomainRow> {
		const [row] = await this.db
			.update(domains)
			.set(patch)
			.where(eq(domains.id, id))
			.returning();

		return this.expectRow(row);
	}

	async updateIfStatus(
		id: string,
		statuses: DomainStatus[],
		patch: DomainUpdate,
	): Promise<DomainRow> {
		const row = await this.updateIfStatusOrNull(id, statuses, patch);

		if (!row) {
			throw new InvalidDomainStateError();
		}

		return row;
	}

	async updateIfStatusOrNull(
		id: string,
		statuses: DomainStatus[],
		patch: DomainUpdate,
		db: Database | DomainTransaction = this.db,
	): Promise<DomainRow | null> {
		const [row] = await db
			.update(domains)
			.set(patch)
			.where(and(eq(domains.id, id), inArray(domains.status, statuses)))
			.returning();

		return row ?? null;
	}

	/**
	 * Shallow-merges `patch` into the stored `dns` object (`dns || patch`),
	 * fenced on `statuses`, and returns the fresh row (null when the fence
	 * lost). Keys whose value is `null` are removed instead of stored. Unlike
	 * `updateIfStatusOrNull(id, statuses, { dns })`, which replaces the whole
	 * jsonb value, this never overwrites keys the caller does not send — the
	 * private `triggerConfiguration` cursor a live verification run advances is
	 * therefore safe from a concurrent apex write. Like the cursor helpers it
	 * leaves `updated_at` alone, so private sub-state writes do not reset the
	 * reconciler's staleness clock.
	 */
	async mergeDnsIfStatus(
		id: string,
		statuses: DomainStatus[],
		patch: Record<string, unknown>,
	): Promise<DomainRow | null> {
		const set: Record<string, unknown> = {};
		const remove: string[] = [];

		for (const [key, value] of Object.entries(patch)) {
			if (value === null) {
				remove.push(key);
			} else if (value !== undefined) {
				set[key] = value;
			}
		}

		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET dns = ((CASE WHEN jsonb_typeof(dns) = 'object' THEN dns ELSE '{}'::jsonb END)
			     - $3::text[])
			     || $2::jsonb,
			 updated_at = updated_at
			 WHERE id = $1::uuid
			   AND status = ANY($4::domain_status[])
			 RETURNING id`,
			[id, JSON.stringify(set), remove, statuses],
		);

		return result.rows.length === 1 ? this.getById(id) : null;
	}

	async setPrimary(id: string, scope: ProjectScope): Promise<DomainRow> {
		// Access checked scope-aware BEFORE the transaction narrows to the id.
		await this.getByIdForScope(id, scope);

		return this.db.transaction(async (tx) => {
			const [target] = await tx
				.select()
				.from(domains)
				.where(eq(domains.id, id))
				.limit(1);

			const row = this.expectRow(target);

			if (!row.projectId || row.status !== "active") {
				throw new InvalidDomainStateError(
					"Only active domains attached to a project can be primary",
				);
			}

			// One primary per PROJECT: clear every attached domain's flag, not just
			// the same purchaser's — org projects can hold several buyers' domains.
			await tx
				.update(domains)
				.set({ isPrimary: false })
				.where(eq(domains.projectId, row.projectId));

			const [updated] = await tx
				.update(domains)
				.set({ isPrimary: true })
				.where(eq(domains.id, id))
				.returning();

			return this.expectRow(updated);
		});
	}

	async detach(id: string, scope: ProjectScope): Promise<DomainRow> {
		const row = await this.getByIdForScope(id, scope);

		if (row.projectId === null && !row.isPrimary) {
			return row;
		}

		return this.updateById(id, {
			isPrimary: false,
			projectId: null,
		});
	}

	/**
	 * Every row linked to `projectId`, in every status, with no scope check.
	 * DomainsService.releaseProjectDomains calls it after the project soft delete.
	 * A `configuring` row also holds a Cloudflare hostname, so findActiveByProject is not enough.
	 */
	async findByProjectId(projectId: string): Promise<DomainRow[]> {
		return this.db
			.select()
			.from(domains)
			.where(eq(domains.projectId, projectId));
	}

	async findActiveByProject(projectId: string): Promise<DomainRow[]> {
		return this.db
			.select()
			.from(domains)
			.where(
				and(eq(domains.projectId, projectId), eq(domains.status, "active")),
			)
			.orderBy(desc(domains.updatedAt));
	}

	// Expiry-notice sweep input: every purchased domain nearing expiry, whether
	// or not auto-renew is set — renewal is not wired yet, only notices are.
	async findExpiringPurchased(
		now = new Date(),
		limit = DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
	): Promise<DomainRow[]> {
		const expiringBy = new Date(now);
		expiringBy.setUTCDate(expiringBy.getUTCDate() + 30);

		return (
			this.db
				.select()
				.from(domains)
				.where(
					and(
						eq(domains.source, "purchased"),
						inArray(domains.status, ["active", "expired"]),
						sql`${domains.expiresAt} IS NOT NULL`,
						sql`${domains.expiresAt} <= ${expiringBy}`,
					),
				)
				// Notice writes advance updatedAt, so oldest-first ordering lets later
				// rows make progress across bounded daily batches.
				.orderBy(asc(domains.updatedAt), domains.expiresAt, domains.id)
				.limit(boundedRepositoryLimit(limit))
		);
	}

	async findPurchasedForSync(
		limit = DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
	): Promise<DomainRow[]> {
		return this.db
			.select()
			.from(domains)
			.where(
				and(
					eq(domains.source, "purchased"),
					eq(domains.provider, "namecom"),
					sql`${domains.providerDomainId} IS NOT NULL`,
					sql`${domains.status} NOT IN ('failed', 'transferred_out')`,
				),
			)
			.orderBy(asc(domains.updatedAt), asc(domains.id))
			.limit(boundedRepositoryLimit(limit));
	}

	recordRenewalNotice(id: string, message: string): Promise<DomainRow> {
		return this.updateById(id, { error: message });
	}

	async markExternalDelegationReminderSent(id: string): Promise<boolean> {
		const result = await this.db.$client.query<{ id: string }>(
			`UPDATE domains
			 SET external_delegation_reminder_sent_at = NOW()
			 WHERE id = $1::uuid
			   AND external_delegation_reminder_sent_at IS NULL
			 RETURNING id`,
			[id],
		);

		return result.rows.length === 1;
	}

	markFailed(id: string, summary: string): Promise<DomainRow> {
		return this.updateById(id, {
			error: summary,
			isPrimary: false,
			status: "failed",
		});
	}

	setDns(id: string, dns: DomainDns): Promise<DomainRow> {
		return this.updateById(id, { dns });
	}

	/**
	 * Frees `name` for a new row in `tx`. Deletes the row that has the name when
	 * `canReplace` allows it, else throws DomainAlreadyExistsError.
	 */
	private async deleteReplaceableNameOrThrow(
		tx: DomainTransaction,
		name: string,
		canReplace: (holder: DomainNameHolder) => boolean,
	): Promise<void> {
		// A parallel call for the same name waits on this row lock. After our
		// delete it finds no row, and its insert then fails on the unique name.
		const existing = await this.lockNameHolder(tx, name);

		if (!existing) {
			return;
		}

		if (!canReplace(existing)) {
			throw new DomainAlreadyExistsError(name);
		}

		await tx.delete(domains).where(eq(domains.id, existing.id));
	}

	/** Reads and row-locks the row that has `name`, with the fields of its project the rules read. */
	private async lockNameHolder(
		tx: DomainTransaction,
		name: string,
	): Promise<(DomainNameHolder & { id: string }) | null> {
		const [existing] = await tx
			.select({
				createdAt: domains.createdAt,
				id: domains.id,
				projectDeletedAt: projects.deletedAt,
				projectId: domains.projectId,
				projectOrganizationId: projects.organizationId,
				providerDomainId: domains.providerDomainId,
				source: domains.source,
				status: domains.status,
				userId: domains.userId,
			})
			.from(domains)
			.leftJoin(projects, eq(projects.id, domains.projectId))
			.where(eq(domains.name, name))
			.limit(1)
			// Postgres cannot lock the nullable side of a left join, so lock only `domains`.
			.for("update", { of: domains });

		return existing ?? null;
	}

	private async insertPurchased(
		db: Database | DomainTransaction,
		input: PurchasedDomainInsertInput,
	): Promise<DomainRow> {
		const [inserted] = await db
			.insert(domains)
			.values({
				// Off by default: renewal and privacy are separate paid costs the
				// customer has not consented to at registration time.
				autoRenew: false,
				name: input.name,
				paymentOrderId: input.paymentOrderId ?? null,
				priceSnapshot: input.priceSnapshot,
				projectId: input.projectId ?? null,
				provider: "namecom",
				registrant: input.registrant,
				source: "purchased",
				status: "registering",
				tld: input.tld,
				userId: input.userId,
				whoisPrivacy: input.whoisPrivacy ?? false,
			})
			.onConflictDoNothing({ target: domains.name })
			.returning();

		if (!inserted) {
			throw new DomainAlreadyExistsError(input.name);
		}

		return inserted;
	}

	private async insertExternal(
		db: Database | DomainTransaction,
		input: CreateExternalDomainInput,
	): Promise<DomainRow> {
		const [inserted] = await db
			.insert(domains)
			.values({
				autoRenew: false,
				name: input.name,
				projectId: input.projectId,
				provider: null,
				source: "external",
				status: "configuring",
				tld: input.tld,
				userId: input.userId,
				whoisPrivacy: false,
			})
			.onConflictDoNothing({ target: domains.name })
			.returning();

		if (!inserted) {
			throw new DomainAlreadyExistsError(input.name);
		}

		return inserted;
	}

	private expectRow(row: DomainRow | null | undefined): DomainRow {
		if (!row) {
			throw new NotFoundException("Domain not found");
		}

		return row;
	}
}

export function isTerminalDomainStatus(status: DomainStatus) {
	return status === "failed" || status === "transferred_out";
}

/** The row that has a name, as the replace rules read it. */
export type DomainNameHolder = Pick<
	DomainRow,
	| "createdAt"
	| "projectId"
	| "providerDomainId"
	| "source"
	| "status"
	| "userId"
> & {
	/** `deleted_at` of the row's project. Null for a live project or no project. */
	projectDeletedAt: Date | null;
	/** `organization_id` of the row's project. Null for a personal project or no project. */
	projectOrganizationId: string | null;
};

/**
 * 7 days in ms. Cloudflare deletes a custom hostname that stays pending for 7 days.
 * An external attach still `configuring` after that is abandoned.
 */
const ABANDONED_EXTERNAL_ATTACH_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Tells if an external attach by `attacher` may delete `holder` and take
 * its name. The unique name index is global, so a kept row blocks all accounts.
 * A failed row with a registrar id stays: staff must finish that paid registration.
 */
export function canExternalAttachReplace(
	holder: DomainNameHolder,
	attacher: DomainAttacher,
	now: Date = new Date(),
): boolean {
	if (isTerminalDomainStatus(holder.status)) {
		// A failed row with a registrar id is a paid registration that waits for staff. Its record must stay.
		return !(holder.status === "failed" && holder.providerDomainId !== null);
	}

	// A purchased row stays with its buyer. relinkPurchasedDomain moves it.
	if (holder.source !== "external") {
		return false;
	}

	// A detach and a project soft-delete keep the row.
	const isOrphaned =
		holder.projectId === null || holder.projectDeletedAt !== null;

	// Never verified: nobody proved ownership, so any account may take the name
	// of an orphan, or of an abandoned attach on a live project.
	if (holder.status === "configuring") {
		return (
			isOrphaned ||
			now.getTime() - holder.createdAt.getTime() >
				ABANDONED_EXTERNAL_ATTACH_AGE_MS
		);
	}

	// Verified: the owner's DNS can still point at us. Another account would get
	// the hostname validated by that CNAME and serve its content on the name.
	return isOrphaned && isSameDomainAccount(holder, attacher);
}

/**
 * Tells if `attacher` may move the purchased row `holder` to `projectId`.
 * A detached or soft-deleted purchase stays with its buyer's account.
 */
export function canRelinkPurchasedDomain(
	holder: DomainNameHolder,
	attacher: DomainAttacher,
	projectId: string,
): boolean {
	if (holder.source !== "purchased" || isTerminalDomainStatus(holder.status)) {
		return false;
	}

	// A retry after a failed serve step finds the row already on this live project.
	if (holder.projectId === projectId && holder.projectDeletedAt === null) {
		return true;
	}

	const isOrphaned =
		holder.projectId === null || holder.projectDeletedAt !== null;

	return isOrphaned && isSameDomainAccount(holder, attacher);
}

/**
 * The attacher is the recorded user of the row, or shares the org of its
 * project. A detached row has no project, so only its recorded user matches.
 */
function isSameDomainAccount(
	holder: DomainNameHolder,
	attacher: DomainAttacher,
): boolean {
	return (
		holder.userId === attacher.userId ||
		(attacher.organizationId !== null &&
			holder.projectOrganizationId === attacher.organizationId)
	);
}

function boundedRepositoryLimit(limit: number): number {
	if (!Number.isFinite(limit)) {
		return DOMAIN_REPOSITORY_MAX_BATCH_SIZE;
	}

	return Math.min(
		DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
		Math.max(1, Math.floor(limit)),
	);
}

function cursorFromDns(dns: unknown): DomainConfigurationCursor | null {
	if (typeof dns !== "object" || dns === null || Array.isArray(dns)) {
		return null;
	}

	const triggerConfiguration = (dns as { triggerConfiguration?: unknown })
		.triggerConfiguration;

	if (triggerConfiguration === undefined) {
		return null;
	}

	return parseDomainConfigurationCursor(triggerConfiguration);
}

function externalVerificationFromDns(
	dns: unknown,
): Omit<ExternalVerificationRestart, "nonce"> | null {
	const parsed = domainDnsSchema.safeParse(dns);

	return parsed.success && parsed.data.externalVerification
		? parsed.data.externalVerification
		: null;
}
