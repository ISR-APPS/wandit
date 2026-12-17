import { env } from "@wandit/env/server";
import { describe, expect, it } from "vitest";

import type { AuditRecord } from "../../../app-builder/application/services/audit-events.service";
import type { DomainRoutingService } from "../../../domains/infrastructure/cloudflare/domain-routing.service";
import type {
	AdminProjectSuspension,
	AdminSuspensionTargetRow,
} from "../../infrastructure/persistence/admin.repository";
import { PublicationSuspensionService } from "./publication-suspension.service";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ACTOR = { id: "admin-1" };
const IP = "203.0.113.7";

type HostPointerValue = Parameters<DomainRoutingService["putHostPointer"]>[1];

/** Every write the service makes, in call order. */
type Write =
	| { kind: "state"; suspension: AdminProjectSuspension | null }
	| { kind: "host"; host: string; pointer: HostPointerValue }
	| { kind: "domains"; pointer: HostPointerValue }
	| { kind: "desktop-withdraw"; projectId: string }
	| { kind: "desktop"; projectId: string }
	| { kind: "audit"; event: AuditRecord };

function appTarget(
	overrides: Partial<AdminSuspensionTargetRow> = {},
): AdminSuspensionTargetRow {
	return {
		engine: "v2_app",
		deletedAt: null,
		organizationId: "org-1",
		suspendedReasonCode: null,
		liveSlug: "launch",
		...overrides,
	};
}

function setup({
	target,
	kvConfigured = true,
	kvFails = false,
	domainsFailOnce = false,
	concurrentWrite = {},
	staffWriteBeforeCompare = {},
}: {
	target: AdminSuspensionTargetRow | null;
	/** False: a Cloudflare KV env value is unset. Then the real routing service skips each write. */
	kvConfigured?: boolean;
	kvFails?: boolean;
	/** True: the first `refreshProjectDomains` call throws, after the slug pointer is written. */
	domainsFailOnce?: boolean;
	/** Fields that a publish or a second admin change right after the state write. */
	concurrentWrite?: Partial<AdminSuspensionTargetRow>;
	/** Fields that staff write after the read of a billing call and before its compare-and-set. */
	staffWriteBeforeCompare?: Partial<AdminSuspensionTargetRow>;
}) {
	const writes: Write[] = [];
	let domainsFailureLeft = domainsFailOnce;
	// The fake row follows each state write, like the `projects` row.
	let row = target;
	const writeState = (suspension: AdminProjectSuspension | null) => {
		writes.push({ kind: "state", suspension });
		if (row !== null) {
			row = {
				...row,
				suspendedReasonCode: suspension?.reasonCode ?? null,
				...concurrentWrite,
			};
		}
	};
	const service = new PublicationSuspensionService(
		{
			findSuspensionTarget: async () => row,
			setProjectSuspension: async (_projectId, suspension) => {
				writeState(suspension);
				return true;
			},
			// The same compare-and-set as the `where` of the repository method.
			setProjectSuspensionIf: async (
				_projectId,
				suspension,
				expectedReasonCode,
			) => {
				if (row !== null) {
					row = { ...row, ...staffWriteBeforeCompare };
				}
				if (
					row === null ||
					row.deletedAt !== null ||
					row.suspendedReasonCode !== expectedReasonCode
				) {
					return false;
				}
				writeState(suspension);
				return true;
			},
		},
		{
			isKvConfigured: () => kvConfigured,
			putHostPointer: async (host, pointer) => {
				if (kvFails) {
					throw new Error("Cloudflare domain routing request failed");
				}
				writes.push({ kind: "host", host, pointer });
			},
			refreshProjectDomains: async (_projectId, pointer) => {
				if (domainsFailureLeft) {
					domainsFailureLeft = false;
					throw new Error("Cloudflare domain routing request failed");
				}
				writes.push({ kind: "domains", pointer });
			},
		},
		{
			record: async (event) => {
				writes.push({ kind: "audit", event });
			},
		},
		{
			isConfigured: () => true,
			remove: async (projectId) => {
				writes.push({ kind: "desktop", projectId });
				return 2;
			},
		},
		{
			withdrawRelease: async (projectId) => {
				writes.push({ kind: "desktop-withdraw", projectId });
			},
		},
	);

	return { readRow: () => row, service, writes };
}

describe("PublicationSuspensionService", () => {
	// The R2 delete must run after the database withdraw: the withdraw waits
	// for a release in progress, so no release write lands after the delete.
	it("suspends: state first, then the suspended pointers, then the desktop withdraw and the R2 delete, then one audit row", async () => {
		const { service, writes } = setup({ target: appTarget() });

		const result = await service.suspend(
			ACTOR,
			PROJECT_ID,
			{ reasonCode: "abuse_phishing", note: "Fake bank login" },
			IP,
		);

		expect(writes.map((write) => write.kind)).toEqual([
			"state",
			"host",
			"domains",
			"desktop-withdraw",
			"desktop",
			"audit",
		]);
		expect(writes[0]).toMatchObject({
			suspension: { note: "Fake bank login", reasonCode: "abuse_phishing" },
		});
		expect(writes[1]).toMatchObject({
			host: `launch.${env.SITES_DOMAIN}`,
			pointer: {
				kind: "app",
				projectId: PROJECT_ID,
				reasonCode: "abuse_phishing",
				slug: "launch",
				source: "slug",
				status: "suspended",
			},
		});
		expect(writes[2]).toMatchObject({
			pointer: {
				kind: "app",
				projectId: PROJECT_ID,
				reasonCode: "abuse_phishing",
				source: "domain",
				status: "suspended",
			},
		});
		expect(writes.slice(3, 5)).toEqual([
			{ kind: "desktop-withdraw", projectId: PROJECT_ID },
			{ kind: "desktop", projectId: PROJECT_ID },
		]);
		expect(writes[5]).toMatchObject({
			event: {
				action: "project.suspend",
				actorUserId: "admin-1",
				ip: IP,
				metadata: { note: "Fake bank login", reasonCode: "abuse_phishing" },
				organizationId: "org-1",
				projectId: PROJECT_ID,
			},
		});
		expect(result.suspension?.reasonCode).toBe("abuse_phishing");
	});

	it("unsuspends: clears the state and writes pointers without the suspended status, and restores no desktop release", async () => {
		const { service, writes } = setup({
			target: appTarget({ suspendedReasonCode: "abuse_phishing" }),
		});

		const result = await service.unsuspend(ACTOR, PROJECT_ID, IP);

		expect(writes.map((write) => write.kind)).toEqual([
			"state",
			"host",
			"domains",
			"audit",
		]);
		expect(writes[0]).toEqual({ kind: "state", suspension: null });
		for (const write of writes.slice(1, 3)) {
			expect(write).toMatchObject({ pointer: { kind: "app" } });
			expect(write).not.toHaveProperty("pointer.status");
			expect(write).not.toHaveProperty("pointer.reasonCode");
		}
		expect(writes[3]).toMatchObject({
			event: {
				action: "project.unsuspend",
				metadata: { note: null, reasonCode: "abuse_phishing" },
			},
		});
		expect(result).toEqual({ projectId: PROJECT_ID, suspension: null });
	});

	it.each([
		{ name: "a missing project", target: null, error: { status: 404 } },
		{
			name: "a soft-deleted project",
			target: appTarget({ deletedAt: new Date("2026-09-01T00:00:00Z") }),
			error: { status: 404 },
		},
		{
			name: "a V1 page",
			target: appTarget({ engine: "v1_page" }),
			error: { response: { code: "SUSPEND_UNSUPPORTED" }, status: 409 },
		},
	])("refuses $name and writes nothing", async ({ target, error }) => {
		const { service, writes } = setup({ target });

		await expect(
			service.suspend(ACTOR, PROJECT_ID, { reasonCode: "billing" }, IP),
		).rejects.toMatchObject(error);
		expect(writes).toEqual([]);
	});

	it.each([
		{
			name: "a slug that goes live after the first read",
			target: appTarget({ liveSlug: null }),
			concurrentWrite: { liveSlug: "launch" },
			status: "suspended",
		},
		{
			name: "an unsuspend by a second admin after the state write",
			target: appTarget(),
			concurrentWrite: { suspendedReasonCode: null },
			status: undefined,
		},
	])("writes the pointers from the row read after the state write: $name", async ({
		concurrentWrite,
		status,
		target,
	}) => {
		const { service, writes } = setup({ concurrentWrite, target });

		await service.suspend(ACTOR, PROJECT_ID, { reasonCode: "billing" }, IP);

		const pointers = writes.flatMap((write) =>
			write.kind === "host" || write.kind === "domains"
				? [{ kind: write.kind, status: write.pointer.status }]
				: [],
		);
		expect(pointers).toEqual([
			{ kind: "host", status },
			{ kind: "domains", status },
		]);
		expect(writes[1]).toMatchObject({ host: `launch.${env.SITES_DOMAIN}` });
	});

	it("keeps the state and the audit row when KV fails, and tells the admin to send the call again", async () => {
		const { service, writes } = setup({ kvFails: true, target: appTarget() });

		await expect(
			service.suspend(ACTOR, PROJECT_ID, { reasonCode: "billing" }, IP),
		).rejects.toMatchObject({
			response: { code: "SUSPENSION_HOSTS_NOT_UPDATED" },
			status: 502,
		});
		expect(writes.map((write) => write.kind)).toEqual(["state", "audit"]);
	});

	// Security: the meter must never overwrite or lift a staff take-down. In the
	// last two rows, staff write after the read, so only the compare-and-set refuses.
	it.each([
		{
			name: "suspendForBilling on a staff abuse_phishing reason",
			target: appTarget({ suspendedReasonCode: "abuse_phishing" }),
			reason: "abuse_phishing" as const,
			run: (service: PublicationSuspensionService) =>
				service.suspendForBilling(PROJECT_ID, "auto: grace period over"),
		},
		{
			name: "liftBillingSuspension on a staff legal_takedown reason",
			target: appTarget({ suspendedReasonCode: "legal_takedown" }),
			reason: "legal_takedown" as const,
			run: (service: PublicationSuspensionService) =>
				service.liftBillingSuspension(PROJECT_ID),
		},
		{
			name: "suspendForBilling when staff suspend between the read and the write",
			target: appTarget(),
			staffWriteBeforeCompare: {
				suspendedReasonCode: "abuse_phishing" as const,
			},
			reason: "abuse_phishing" as const,
			run: (service: PublicationSuspensionService) =>
				service.suspendForBilling(PROJECT_ID, "auto: grace period over"),
		},
		{
			name: "liftBillingSuspension when staff change the reason between the read and the write",
			target: appTarget({ suspendedReasonCode: "billing" }),
			staffWriteBeforeCompare: {
				suspendedReasonCode: "legal_takedown" as const,
			},
			reason: "legal_takedown" as const,
			run: (service: PublicationSuspensionService) =>
				service.liftBillingSuspension(PROJECT_ID),
		},
	])("refuses $name and writes nothing", async ({
		reason,
		run,
		staffWriteBeforeCompare,
		target,
	}) => {
		const { readRow, service, writes } = setup({
			staffWriteBeforeCompare,
			target,
		});

		await expect(run(service)).resolves.toBe(false);
		expect(writes).toEqual([]);
		expect(readRow()?.suspendedReasonCode).toBe(reason);
	});

	// A billing stop only stops the Worker: it must not delete the desktop installers.
	it("suspends for billing: suspended pointers, no desktop withdraw, one audit row with a null actor", async () => {
		const { service, writes } = setup({ target: appTarget() });

		await expect(
			service.suspendForBilling(PROJECT_ID, "auto: grace period over"),
		).resolves.toBe(true);

		expect(writes.map((write) => write.kind)).toEqual([
			"state",
			"host",
			"domains",
			"audit",
		]);
		expect(writes[1]).toMatchObject({
			pointer: { reasonCode: "billing", status: "suspended" },
		});
		expect(writes[3]).toMatchObject({
			event: {
				action: "project.suspend",
				actorUserId: null,
				metadata: {
					note: "auto: grace period over",
					reasonCode: "billing",
					source: "app-hosting",
				},
			},
		});
	});

	it("lifts a billing suspension: clears the state and writes pointers without the suspended status", async () => {
		const { readRow, service, writes } = setup({
			target: appTarget({ suspendedReasonCode: "billing" }),
		});

		await expect(service.liftBillingSuspension(PROJECT_ID)).resolves.toBe(true);

		expect(readRow()?.suspendedReasonCode).toBeNull();
		expect(writes.map((write) => write.kind)).toEqual([
			"state",
			"host",
			"domains",
			"audit",
		]);
		for (const write of writes.slice(1, 3)) {
			expect(write).not.toHaveProperty("pointer.status");
		}
		expect(writes[3]).toMatchObject({
			event: {
				action: "project.unsuspend",
				actorUserId: null,
				metadata: { reasonCode: "billing", source: "app-hosting" },
			},
		});
	});

	// Without KV, the edge keeps its old pointer. A stored `billing` reason then says
	// "stopped" for an app that still serves, and no later run selects it again.
	it.each([
		{
			name: "suspendForBilling",
			target: appTarget(),
			run: (service: PublicationSuspensionService) =>
				service.suspendForBilling(PROJECT_ID, "auto: grace period over"),
		},
		{
			name: "liftBillingSuspension",
			target: appTarget({ suspendedReasonCode: "billing" }),
			run: (service: PublicationSuspensionService) =>
				service.liftBillingSuspension(PROJECT_ID),
		},
	])("rejects $name without KV and writes nothing", async ({ run, target }) => {
		const { service, writes } = setup({ kvConfigured: false, target });

		await expect(run(service)).rejects.toThrow("KV");
		expect(writes).toEqual([]);
	});

	// A local admin panel has no KV, and staff must still be able to test a suspend.
	it("still stores a staff suspend without KV", async () => {
		const { readRow, service } = setup({
			kvConfigured: false,
			target: appTarget(),
		});

		await service.suspend(
			ACTOR,
			PROJECT_ID,
			{ reasonCode: "abuse_phishing" },
			IP,
		);

		expect(readRow()?.suspendedReasonCode).toBe("abuse_phishing");
	});

	// The next meter run selects only the reverted reason, so a half-done write must
	// revert the state. The slug pointer that the failed write changed must copy it too.
	it.each([
		{
			name: "a billing suspension",
			target: appTarget(),
			run: (service: PublicationSuspensionService) =>
				service.suspendForBilling(PROJECT_ID, "auto: grace period over"),
			revertedReason: null,
			expected: [
				{ kind: "state", reasonCode: "billing" },
				{ kind: "host", status: "suspended" },
				{ kind: "state", reasonCode: null },
				{ kind: "host", status: undefined },
				{ kind: "domains", status: undefined },
			],
		},
		{
			name: "a billing lift",
			target: appTarget({ suspendedReasonCode: "billing" }),
			run: (service: PublicationSuspensionService) =>
				service.liftBillingSuspension(PROJECT_ID),
			revertedReason: "billing" as const,
			expected: [
				{ kind: "state", reasonCode: null },
				{ kind: "host", status: undefined },
				{ kind: "state", reasonCode: "billing" },
				{ kind: "host", status: "suspended" },
				{ kind: "domains", status: "suspended" },
			],
		},
	])("reverts $name when a pointer write fails, rewrites the pointers, and rejects", async ({
		expected,
		revertedReason,
		run,
		target,
	}) => {
		const { readRow, service, writes } = setup({
			domainsFailOnce: true,
			target,
		});

		await expect(run(service)).rejects.toThrow(
			"Cloudflare domain routing request failed",
		);

		expect(readRow()?.suspendedReasonCode).toBe(revertedReason);
		expect(
			writes.map((write) =>
				write.kind === "state"
					? {
							kind: write.kind,
							reasonCode: write.suspension?.reasonCode ?? null,
						}
					: write.kind === "host" || write.kind === "domains"
						? { kind: write.kind, status: write.pointer.status }
						: { kind: write.kind },
			),
		).toEqual(expected);
	});
});
