/**
 * Reads and writes of the Cloudflare hosting meter (cloudflare D1, D8): the
 * live V2 apps with their stored build bytes and custom hostnames, the owners
 * of usage rows, the grace period column, the billing suspensions, and the live
 * apps whose backend a credit pause stopped.
 * The `app-hosting` and `zero-credit-pause` Trigger runtimes compose it with
 * the Trigger database, like `ProjectLivenessRepository`.
 */
import { Inject, Injectable } from "@nestjs/common";
import type { SuspendedReasonCode } from "@wandit/contracts";
import { alias, and, eq, inArray, isNull, sql } from "@wandit/db";
import { appBackends } from "@wandit/db/schema/app-backends";
import { appBuilds } from "@wandit/db/schema/app-builds";
import { deployments } from "@wandit/db/schema/deployments";
import { domains } from "@wandit/db/schema/domains";
import { projects } from "@wandit/db/schema/projects";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import type { CreditOwner } from "../../../credits/domain/credit-owner";

/** One live V2 app: a project row that is not deleted, with an `active` deployment of kind `app`. */
export type LiveAppRow = {
	projectId: string;
	/** Creator of the project. The payer when `organizationId` is null. */
	userId: string;
	/** Org workspace of the project: the payer when set. */
	organizationId: string | null;
	/** Why staff or the meter suspended the app, or null. A suspended app pays no fixed fee (D10). */
	suspendedReasonCode: SuspendedReasonCode | null;
	/** `projects.hosting_unpaid_since`: the start of the grace period, or null. */
	hostingUnpaidSince: Date | null;
	/** Creation time of the first app deployment. A day that ends before it pays no fixed fee. */
	firstPublishedAt: Date;
	/** Sum of `app_builds.stored_bytes` of the project, in bytes of R2 storage. */
	storedBuildBytes: number;
	/** Cloudflare custom hostnames of the domains of the project in status `configuring` or `active`. */
	customHostnames: number;
};

/** The payer ids of one project. */
export type HostingOwner = {
	/** Creator of the project. The payer when `organizationId` is null. */
	userId: string;
	/** Org workspace of the project: the payer when set. */
	organizationId: string | null;
};

// A second name for `deployments`, so the first-publish subquery does not read the joined live row.
const publishHistory = alias(deployments, "publish_history");

/** It writes only `hosting_unpaid_since`. The suspension columns belong to `AdminRepository`. */
@Injectable()
export class AppHostingRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/**
	 * Every live V2 app with the facts of its fixed fees, suspended apps too.
	 * The unique index `deployments_active_project_uq` gives one row per project.
	 * The zero-credit pause passes one payer and gets only the apps of that payer.
	 */
	async listLiveApps(
		/** The pool whose apps to read; the hourly meter omits it and reads every pool. */
		payer?: CreditOwner,
	): Promise<LiveAppRow[]> {
		// The first app deployment that went live: `superseded` and `unpublished` rows were live once.
		const firstPublish = this.db
			.select({ at: sql`min(${publishHistory.createdAt})` })
			.from(publishHistory)
			.where(
				and(
					eq(publishHistory.projectId, projects.id),
					eq(publishHistory.kind, "app"),
					inArray(publishHistory.status, [
						"active",
						"superseded",
						"unpublished",
					]),
				),
			);
		const storedBytes = this.db
			.select({ total: sql`coalesce(sum(${appBuilds.storedBytes}), 0)` })
			.from(appBuilds)
			.where(eq(appBuilds.projectId, projects.id));
		// Only a domain in `configuring` or `active` pays its hostnames (X10).
		// One domain holds up to two hostnames: the name and its apex.
		const hostnames = this.db
			.select({
				total: sql`coalesce(sum((${domains.cfCustomHostnameId} is not null)::int + ((${domains.dns} ->> 'apexCustomHostnameId') is not null)::int), 0)`,
			})
			.from(domains)
			.where(
				and(
					eq(domains.projectId, projects.id),
					inArray(domains.status, ["configuring", "active"]),
				),
			);
		// A personal payer owns only rows with no org: an org row keeps its creator in `user_id`.
		const payerPredicate =
			payer === undefined
				? undefined
				: payer.type === "user"
					? and(
							eq(projects.userId, payer.userId),
							isNull(projects.organizationId),
						)
					: eq(projects.organizationId, payer.organizationId);
		// LIMIT: one query loads every live app into the memory of one run. Upgrade: page by project id.
		return this.db
			.select({
				projectId: projects.id,
				userId: projects.userId,
				organizationId: projects.organizationId,
				suspendedReasonCode: projects.suspendedReasonCode,
				hostingUnpaidSince: projects.hostingUnpaidSince,
				// The live deployment is in the subquery, so the minimum is never null.
				firstPublishedAt: sql<Date>`${firstPublish}`.mapWith(
					deployments.createdAt,
				),
				// node-postgres answers a bigint as a string.
				storedBuildBytes: sql<number>`${storedBytes}::bigint`.mapWith(Number),
				customHostnames: sql<number>`${hostnames}::int`.mapWith(Number),
			})
			.from(projects)
			.innerJoin(
				deployments,
				and(
					eq(deployments.projectId, projects.id),
					eq(deployments.kind, "app"),
					eq(deployments.status, "active"),
				),
			)
			.where(
				and(
					isNull(projects.deletedAt),
					eq(projects.engine, "v2_app"),
					payerPredicate,
				),
			);
	}

	/**
	 * The payer ids of `projectIds`, by project id. Soft-deleted rows count
	 * too: Cloudflare usage of a deleted app is a real cost. An id with no row
	 * is missing from the map. An empty input sends no query.
	 */
	async findOwners(projectIds: string[]): Promise<Map<string, HostingOwner>> {
		if (projectIds.length === 0) {
			return new Map();
		}
		// LIMIT: one IN list, at most 65,535 ids (the Postgres bind limit). Upgrade: query in chunks of 10,000 ids.
		const rows = await this.db
			.select({
				id: projects.id,
				userId: projects.userId,
				organizationId: projects.organizationId,
			})
			.from(projects)
			.where(inArray(projects.id, projectIds));
		return new Map(
			rows.map((row) => [
				row.id,
				{ userId: row.userId, organizationId: row.organizationId },
			]),
		);
	}

	/** Writes `projects.hosting_unpaid_since`: now to start the grace period, null when the payer can pay. */
	async setUnpaidSince(projectId: string, value: Date | null): Promise<void> {
		await this.db
			.update(projects)
			.set({
				hostingUnpaidSince: value,
				// A background write is not a user edit. The dashboard orders by
				// `updatedAt`, so the column keeps its value.
				updatedAt: sql`${projects.updatedAt}`,
			})
			.where(eq(projects.id, projectId));
	}

	/**
	 * The apps that the meter suspended for billing: reason `billing` and
	 * `hosting_unpaid_since` set. The meter sets the column before each suspend,
	 * so a staff `billing` suspension without it stays.
	 */
	async listBillingSuspended(): Promise<
		({ projectId: string } & HostingOwner)[]
	> {
		return this.db
			.select({
				projectId: projects.id,
				userId: projects.userId,
				organizationId: projects.organizationId,
			})
			.from(projects)
			.where(
				and(
					eq(projects.suspendedReasonCode, "billing"),
					sql`${projects.hostingUnpaidSince} is not null`,
					isNull(projects.deletedAt),
				),
			);
	}

	/**
	 * The live V2 apps with no suspension whose backend a `no_credits` pause stopped. The daily
	 * sweep pauses such a backend during the grace period. The hourly run asks for their recovery.
	 */
	async listCreditPausedLiveApps(): Promise<
		({ projectId: string } & HostingOwner)[]
	> {
		return this.db
			.select({
				projectId: projects.id,
				userId: projects.userId,
				organizationId: projects.organizationId,
			})
			.from(projects)
			.innerJoin(
				deployments,
				and(
					eq(deployments.projectId, projects.id),
					eq(deployments.kind, "app"),
					eq(deployments.status, "active"),
				),
			)
			.innerJoin(appBackends, eq(appBackends.projectId, projects.id))
			.where(
				and(
					isNull(projects.deletedAt),
					isNull(projects.suspendedReasonCode),
					eq(projects.engine, "v2_app"),
					eq(appBackends.pauseReason, "no_credits"),
					inArray(appBackends.status, ["paused", "restoring"]),
				),
			);
	}
}
