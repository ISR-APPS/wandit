/**
 * Repository of the V2 web app publish (WANDIT-178): the `app_builds` rows
 * and the `deployments` rows of kind `app`. `PublishService` calls it in the
 * API process; the `publish-app` runtime calls it inside a run. The V1
 * `DeploymentsRepository` keeps the promote, fail, and unpublish writes,
 * which are the same for both kinds.
 */
import { Inject, Injectable } from "@nestjs/common";
import {
	type AppBuildErrorCode,
	liveAppBuildStatuses,
	type PublishGateFinding,
	type SuspendedReasonCode,
} from "@wandit/contracts";
import {
	alias,
	and,
	desc,
	eq,
	inArray,
	lt,
	notInArray,
	or,
	sql,
} from "@wandit/db";
import { appBuilds } from "@wandit/db/schema/app-builds";
import { deployments } from "@wandit/db/schema/deployments";
import { projects } from "@wandit/db/schema/projects";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import { SlugTakenError } from "../../../sites/domain/errors/site.errors";
import { appBuildStatusesThatMayMoveTo } from "../../domain/app-build";
import { isUniqueViolation } from "./builder-turns.repository";

/** One `app_builds` row as Drizzle returns it. */
export type AppBuildRow = typeof appBuilds.$inferSelect;

/** One `deployments` row as Drizzle returns it. */
export type AppDeploymentRow = typeof deployments.$inferSelect;

/** Columns of a new `queued` row. `createdAt` and `updatedAt` are DB defaults. */
export type NewAppBuild = {
	/** The user who asked for the publish. */
	userId: string;
	/** Org workspace of the project, or null on a personal project. */
	organizationId: string | null;
	projectId: string;
	/** Head of `main` at request time, or the commit of the rollback source. */
	commitSha: string;
	/** Set on a rollback: the build whose stored output goes up again. */
	sourceBuildId: string | null;
	/** Optional subdomain prefix for this publish attempt; null keeps the live slug or derives one. */
	requestedSlug: string | null;
	/** Client uuid of the request. Unique per project. */
	requestKey: string;
	/** True on an owner "Publish anyway" attempt: overridable findings do not block it. */
	gateOverride: boolean;
};

/** Result of `insertQueued`; the cases match `MobileBuildsRepository.insertQueued`. */
export type InsertAppBuildResult =
	| { kind: "created"; row: AppBuildRow }
	| { kind: "request_exists"; row: AppBuildRow }
	| { kind: "live_exists" };

/**
 * One status change and the columns it writes. `transition` applies it
 * only when the row holds a status from `appBuildStatusesThatMayMoveTo(to)`.
 */
export type AppBuildTransition =
	| {
			to: "building";
			/** Id of the Trigger.dev run that claims the queued row. */
			triggerRunId: string;
	  }
	| {
			to: "uploading";
			/** Files in the build output: Worker modules plus assets. */
			fileCount: number;
			/** Total bytes of the build output. */
			bytes: number;
			/** Gzip size in bytes of the R2 object. Null on a rollback, which stores no object. */
			storedBytes: number | null;
			/** The findings that did not block: `warn` findings and overridden ones. */
			gateFindings: PublishGateFinding[];
	  }
	| { to: "published" }
	| {
			to: "blocked";
			/** Every finding of the gates; at least one of them blocks. */
			gateFindings: PublishGateFinding[];
			/** A short English summary of the findings, for support. */
			errorMessage: string;
	  }
	| {
			to: "failed";
			errorCode: AppBuildErrorCode;
			/** Failure text for support. The write keeps its first 500 characters. */
			errorMessage: string;
	  };

/** The `projects` columns the publish task reads. */
export type PublishProjectRow = {
	/** The project name. A first publish derives the slug from it. */
	name: string;
	/** `v1_page` or `v2_app`; only `v2_app` publishes here. */
	engine: "v1_page" | "v2_app";
	/** Sandbox template family; null means a broken V2 row. */
	framework: string | null;
	/** Template release tag; null means a broken V2 row. */
	templateVersion: string | null;
	/** Project creator; the sandbox owner. */
	userId: string;
	/** Org workspace of the project, or null for a personal project. */
	organizationId: string | null;
	/** Set when the user deleted the project. A deleted project never publishes. */
	deletedAt: Date | null;
	/** Set while staff suspend the app (WANDIT-181). A suspended project never publishes. */
	suspendedReasonCode: SuspendedReasonCode | null;
	/** When staff suspended the app; set together with `suspendedReasonCode`. */
	suspendedAt: Date | null;
};

// A stored failure text stays short. This write is the one place that
// stores it, so every caller gets the same cap.
const ERROR_MESSAGE_MAX_LENGTH = 500;

/** Drizzle persistence for the V2 publish. Every build status change is a compare-and-set. */
@Injectable()
export class AppPublishRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/**
	 * Inserts a `queued` row. A unique violation comes from the request key
	 * index or from the live index. The request key lookup tells them apart.
	 */
	async insertQueued(input: NewAppBuild): Promise<InsertAppBuildResult> {
		try {
			const [row] = await this.db
				.insert(appBuilds)
				.values({ ...input, status: "queued" })
				.returning();
			if (!row) {
				throw new Error("app_builds insert did not return a row");
			}
			return { kind: "created", row };
		} catch (error) {
			if (!isUniqueViolation(error)) {
				throw error;
			}
			const existing = await this.findByRequestKey(
				input.projectId,
				input.requestKey,
			);
			return existing
				? { kind: "request_exists", row: existing }
				: { kind: "live_exists" };
		}
	}

	/** The row, or null. Every caller checks `projectId` against its own project. */
	async findById(id: string): Promise<AppBuildRow | null> {
		const [row] = await this.db
			.select()
			.from(appBuilds)
			.where(eq(appBuilds.id, id))
			.limit(1);
		return row ?? null;
	}

	/** The row an earlier request with the same key made, or null. */
	async findByRequestKey(
		projectId: string,
		requestKey: string,
	): Promise<AppBuildRow | null> {
		const [row] = await this.db
			.select()
			.from(appBuilds)
			.where(
				and(
					eq(appBuilds.projectId, projectId),
					eq(appBuilds.requestKey, requestKey),
				),
			)
			.limit(1);
		return row ?? null;
	}

	/** The `queued`, `building`, or `uploading` row of a project, or null. */
	async findLive(projectId: string): Promise<AppBuildRow | null> {
		const [row] = await this.db
			.select()
			.from(appBuilds)
			.where(
				and(
					eq(appBuilds.projectId, projectId),
					inArray(appBuilds.status, [...liveAppBuildStatuses]),
				),
			)
			.limit(1);
		return row ?? null;
	}

	/** The newest row of a project, or null before the first publish. */
	async findLatest(projectId: string): Promise<AppBuildRow | null> {
		const [row] = await this.db
			.select()
			.from(appBuilds)
			.where(eq(appBuilds.projectId, projectId))
			.orderBy(desc(appBuilds.createdAt), desc(appBuilds.id))
			.limit(1);
		return row ?? null;
	}

	/**
	 * Stores the run id that `tasks.trigger` answered. No compare-and-set:
	 * the task claims the row with the same id.
	 */
	async setTriggerRunId(id: string, triggerRunId: string): Promise<void> {
		await this.db
			.update(appBuilds)
			.set({ triggerRunId })
			.where(eq(appBuilds.id, id));
	}

	/**
	 * Compare-and-set of one status change. A terminal status also sets
	 * `completedAt`. Answers the updated row, or null when the row holds a
	 * status that may not move to `change.to`.
	 */
	async transition(
		id: string,
		change: AppBuildTransition,
	): Promise<AppBuildRow | null> {
		const [row] = await this.db
			.update(appBuilds)
			.set(transitionColumns(change))
			.where(
				and(
					eq(appBuilds.id, id),
					inArray(appBuilds.status, appBuildStatusesThatMayMoveTo(change.to)),
				),
			)
			.returning();
		return row ?? null;
	}

	/**
	 * Marks the live rows of a project with no change since `olderThan` as
	 * `failed`. A run that Trigger stopped from outside (OOM, `maxDuration`)
	 * never ends its row, and the live index would then block every later
	 * publish. The claim and each step update `updated_at`, so a queue wait
	 * before the claim never ends a running row. Answers the count of rows it ended.
	 */
	async failStaleLive(projectId: string, olderThan: Date): Promise<number> {
		const rows = await this.db
			.update(appBuilds)
			.set({
				completedAt: new Date(),
				errorCode: "internal",
				errorMessage: "The publish run stopped before it ended the attempt",
				status: "failed",
			})
			.where(
				and(
					eq(appBuilds.projectId, projectId),
					inArray(appBuilds.status, [...liveAppBuildStatuses]),
					lt(appBuilds.updatedAt, olderThan),
				),
			)
			.returning({ id: appBuilds.id });
		return rows.length;
	}

	/**
	 * Inserts the `pending` deployment of one app upload. No project lock,
	 * unlike the V1 insert: the live index of `app_builds` already allows one
	 * upload per project.
	 */
	async insertPendingDeployment(input: {
		projectId: string;
		slug: string;
		/** The `app_builds` row that uploads the Worker. */
		buildId: string;
		commitSha: string;
	}): Promise<AppDeploymentRow> {
		const [row] = await this.db
			.insert(deployments)
			.values({ ...input, kind: "app", status: "pending" })
			.returning();
		if (!row) {
			throw new Error("deployments insert did not return a row");
		}
		return row;
	}

	/** The `active` app deployment of a project, or null when nothing is live. */
	async findLiveDeployment(
		projectId: string,
	): Promise<AppDeploymentRow | null> {
		const [row] = await this.db
			.select()
			.from(deployments)
			.where(
				and(
					eq(deployments.projectId, projectId),
					eq(deployments.kind, "app"),
					eq(deployments.status, "active"),
				),
			)
			.limit(1);
		return row ?? null;
	}

	/**
	 * Renames the active app deployment slug with compare-and-set on id and current slug.
	 * Blocks when a live build exists unless `requireNoLiveBuild` is false, and throws `SlugTakenError` on collision.
	 */
	async updateActiveDeploymentSlug(input: {
		projectId: string;
		/** Active deployment id read before the rename. */
		expectedId: string;
		/** Active slug read before the rename. */
		expectedSlug: string;
		/** New lowercase DNS label for the active deployment. */
		slug: string;
		/** Defaults to true; set false when reverting inside a running task or after KV failure. */
		requireNoLiveBuild?: boolean;
	}): Promise<AppDeploymentRow | null> {
		const predicates = [
			eq(deployments.id, input.expectedId),
			eq(deployments.projectId, input.projectId),
			eq(deployments.kind, "app"),
			eq(deployments.status, "active"),
			eq(deployments.slug, input.expectedSlug),
		];
		if (input.requireNoLiveBuild !== false) {
			// Race guard: stop the rename if a publish started after the pre-check.
			predicates.push(
				sql`not exists (select 1 from ${appBuilds} where ${and(
					eq(appBuilds.projectId, input.projectId),
					inArray(appBuilds.status, [...liveAppBuildStatuses]),
				)})`,
			);
		}
		try {
			const [row] = await this.db
				.update(deployments)
				.set({ slug: input.slug })
				.where(and(...predicates))
				.returning();
			return row ?? null;
		} catch (error) {
			if (isUniqueViolation(error)) {
				throw new SlugTakenError(input.slug);
			}
			throw error;
		}
	}

	/** One app deployment of the project, or null for a page row or another project. */
	async findDeployment(
		projectId: string,
		deploymentId: string,
	): Promise<AppDeploymentRow | null> {
		const [row] = await this.db
			.select()
			.from(deployments)
			.where(
				and(
					eq(deployments.id, deploymentId),
					eq(deployments.projectId, projectId),
					eq(deployments.kind, "app"),
				),
			)
			.limit(1);
		return row ?? null;
	}

	/** The newest app deployments of a project, newest first. */
	listDeployments(
		projectId: string,
		limit: number,
	): Promise<AppDeploymentRow[]> {
		return this.db
			.select()
			.from(deployments)
			.where(
				and(eq(deployments.projectId, projectId), eq(deployments.kind, "app")),
			)
			.orderBy(desc(deployments.createdAt), desc(deployments.id))
			.limit(limit);
	}

	/**
	 * Ids of at most 100 builds of a project with an R2 output that no rollback
	 * target uses. A rollback target is one of the newest `keepDeployments` app
	 * deployments or a live row. The publish run calls it after the promote, so
	 * the active deployment is the newest row. A rollback row keeps its source output.
	 */
	async listPrunableStoredBuilds(
		projectId: string,
		keepDeployments: number,
	): Promise<string[]> {
		const newestDeployments = this.db
			.select({ buildId: deployments.buildId })
			.from(deployments)
			.where(
				and(eq(deployments.projectId, projectId), eq(deployments.kind, "app")),
			)
			.orderBy(desc(deployments.createdAt), desc(deployments.id))
			.limit(keepDeployments);
		const keptBuild = alias(appBuilds, "kept_build");
		// The coalesce is never null, so the `not in` below never turns null.
		const keptOutputs = this.db
			.select({
				buildId: sql<string>`coalesce(${keptBuild.sourceBuildId}, ${keptBuild.id})`,
			})
			.from(keptBuild)
			.where(
				or(
					inArray(keptBuild.id, newestDeployments),
					// A live row can have no deployment row yet. It uploads its own
					// output, or the output of its rollback source, soon.
					and(
						eq(keptBuild.projectId, projectId),
						inArray(keptBuild.status, [...liveAppBuildStatuses]),
					),
				),
			);
		const rows = await this.db
			.select({ id: appBuilds.id })
			.from(appBuilds)
			.where(
				and(
					eq(appBuilds.projectId, projectId),
					sql`${appBuilds.storedBytes} is not null`,
					notInArray(appBuilds.id, keptOutputs),
				),
			)
			// LIMIT: 100 outputs per publish, so the prune under the live index stays short. Upgrade: a sweep task.
			.limit(100);
		return rows.map((row) => row.id);
	}

	/** Sets `stored_bytes` to null after the prune deleted the R2 object, so the hosting meter stops billing it. */
	async clearStoredBytes(buildId: string): Promise<void> {
		await this.db
			.update(appBuilds)
			.set({ storedBytes: null })
			.where(eq(appBuilds.id, buildId));
	}

	/** The project columns of one publish run, or null when no row exists. */
	async findProject(projectId: string): Promise<PublishProjectRow | null> {
		const [row] = await this.db
			.select({
				deletedAt: projects.deletedAt,
				engine: projects.engine,
				framework: projects.framework,
				name: projects.name,
				organizationId: projects.organizationId,
				suspendedAt: projects.suspendedAt,
				suspendedReasonCode: projects.suspendedReasonCode,
				templateVersion: projects.templateVersion,
				userId: projects.userId,
			})
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		return row ?? null;
	}
}

// The new status and the other columns that one status change writes.
function transitionColumns(
	change: AppBuildTransition,
): Partial<typeof appBuilds.$inferInsert> {
	switch (change.to) {
		case "building":
			return { status: "building", triggerRunId: change.triggerRunId };
		case "uploading":
			return {
				bytes: change.bytes,
				fileCount: change.fileCount,
				gateFindings: change.gateFindings,
				status: "uploading",
				storedBytes: change.storedBytes,
			};
		case "published":
			return { completedAt: new Date(), status: "published" };
		case "blocked":
			return {
				completedAt: new Date(),
				errorCode: "gate_blocked",
				errorMessage: change.errorMessage.slice(0, ERROR_MESSAGE_MAX_LENGTH),
				gateFindings: change.gateFindings,
				status: "blocked",
			};
		case "failed":
			return {
				completedAt: new Date(),
				errorCode: change.errorCode,
				errorMessage: change.errorMessage.slice(0, ERROR_MESSAGE_MAX_LENGTH),
				status: "failed",
			};
	}
}
