/**
 * Read and write of the `security_scans` rows. The `builder-turn` runtime
 * calls `insert` at the end of a `security_scan` turn and `markFindingsFixed`
 * when a security-fix build turn succeeds; `SecurityScansController` calls
 * `findLatest` for the Security panel.
 */
import { Inject, Injectable } from "@nestjs/common";
import {
	type SecurityScanReport,
	securityScanReportSchema,
} from "@wandit/contracts";
import { and, desc, eq } from "@wandit/db";
import { securityScans } from "@wandit/db/schema/security-scans";

import {
	DATABASE,
	type Database,
} from "../../../../infrastructure/database/database.constants";
import { markReportFindingsFixed } from "../../domain/security-scan";

/** The values of one new scan row. */
export type SecurityScanInsert = {
	projectId: string;
	/** The `security_scan` turn; one row per turn. */
	turnId: string;
	/** The user who sent the scan turn. */
	userId: string;
	/** Org workspace of the project, or null for a personal project. */
	organizationId: string | null;
	report: SecurityScanReport;
};

/** Input to mark findings fixed on one stored scan row. */
export type SecurityScanMarkFixedInput = {
	/** `projects.id` that owns the scan row. Checked in the WHERE clause. */
	projectId: string;
	/** `security_scans.id` of the scan row to update. */
	scanId: string;
	/** Finding ids from `report.findings[*].id` that the turn fixed. */
	findingIds: readonly string[];
	/** Builder turn id that completed the fix. */
	turnId: string;
	/** ISO 8601 timestamp when the fix turn succeeded. */
	fixedAt: string;
};

/** The newest scan row of a project, before the report parse. */
export type StoredSecurityScan = {
	id: string;
	turnId: string;
	createdAt: Date;
	/** Raw jsonb. The caller parses it with `securityScanReportSchema`. */
	report: unknown;
};

@Injectable()
export class SecurityScansRepository {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	/**
	 * Inserts the scan row of one turn. A second insert for the same turn is
	 * a no-op (unique `turn_id`), so a repeated settle writes nothing.
	 */
	async insert(scan: SecurityScanInsert): Promise<void> {
		await this.db
			.insert(securityScans)
			.values(scan)
			.onConflictDoNothing({ target: securityScans.turnId });
	}

	/** The newest scan of one project, or null when it has none. */
	async findLatest(projectId: string): Promise<StoredSecurityScan | null> {
		const [row] = await this.db
			.select({
				createdAt: securityScans.createdAt,
				id: securityScans.id,
				report: securityScans.report,
				turnId: securityScans.turnId,
			})
			.from(securityScans)
			.where(eq(securityScans.projectId, projectId))
			.orderBy(desc(securityScans.createdAt))
			.limit(1);
		return row ?? null;
	}

	/**
	 * Marks the listed findings fixed on one scan row inside a row lock.
	 * Returns true when at least one finding changed, false when the row is
	 * missing, belongs to another project, is invalid, or already fixed.
	 */
	async markFindingsFixed(input: SecurityScanMarkFixedInput): Promise<boolean> {
		return this.db.transaction(async (tx) => {
			// Security check: scope by `projectId` so one project never edits another's scan.
			// Row lock prevents concurrent fix turns from overwriting each other's jsonb report.
			const [row] = await tx
				.select({ id: securityScans.id, report: securityScans.report })
				.from(securityScans)
				.where(
					and(
						eq(securityScans.id, input.scanId),
						eq(securityScans.projectId, input.projectId),
					),
				)
				.for("update");
			if (row === undefined) {
				return false;
			}
			const parsed = securityScanReportSchema.safeParse(row.report);
			if (!parsed.success) {
				return false;
			}
			const { report, updated } = markReportFindingsFixed(parsed.data, {
				findingIds: input.findingIds,
				fixedAt: input.fixedAt,
				turnId: input.turnId,
			});
			if (!updated) {
				return false;
			}
			await tx
				.update(securityScans)
				.set({ report })
				.where(eq(securityScans.id, row.id));
			return true;
		});
	}
}
