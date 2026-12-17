import { describe, expect, it, vi } from "vitest";

import { projectScopeFrom } from "../../../projects/domain/project-scope";
import type { WorkspaceContext } from "../../../workspaces/domain/workspace-context";
import {
	canExternalAttachReplace,
	canRelinkPurchasedDomain,
	DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
	type DomainAttacher,
	type DomainNameHolder,
	DomainsRepository,
} from "./domains.repository";

const DOMAIN_ID = "22222222-2222-4222-8222-222222222222";
const NONCE = "purchase:11111111-1111-4111-8111-111111111111";
const USER_ID = "user_1";
const OTHER_USER_ID = "user_2";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

type QueryCall = [text: string, values: unknown[]];
type SqlCondition = {
	toQuery(config: {
		casing: { getColumnCasing(column: { name: string }): string };
		escapeName(name: string): string;
		escapeParam(index: number): string;
		escapeString(value: string): string;
	}): { params: unknown[]; sql: string };
};

function repositoryWithQuery(rows: unknown[]): {
	query: ReturnType<typeof vi.fn>;
	repository: DomainsRepository;
} {
	const query = vi.fn(async () => ({ rows }));
	const repository = new DomainsRepository({
		$client: { query },
	} as never);

	return { query, repository };
}

function compactSql(query: ReturnType<typeof vi.fn>): string {
	const [text] = query.mock.calls[0] as QueryCall;

	return text.replace(/\s+/g, " ").trim();
}

function queryValues(query: ReturnType<typeof vi.fn>): unknown[] {
	const [, values] = query.mock.calls[0] as QueryCall;

	return values;
}

function compileCondition(condition: unknown) {
	if (
		typeof condition !== "object" ||
		condition === null ||
		!("toQuery" in condition) ||
		typeof condition.toQuery !== "function"
	) {
		throw new Error("Expected a Drizzle SQL condition");
	}

	const { params, sql } = (condition as SqlCondition).toQuery({
		casing: { getColumnCasing: (column) => column.name },
		escapeName: (name) => `"${name.replaceAll('"', '""')}"`,
		escapeParam: (index) => `$${index + 1}`,
		escapeString: (value) => `'${value.replaceAll("'", "''")}'`,
	});

	return { params, sql: sql.replaceAll(/\s+/g, " ").trim() };
}

function selectBuilder(result: unknown[] = []) {
	const builder = {
		from: vi.fn(),
		innerJoin: vi.fn(),
		leftJoin: vi.fn(),
		limit: vi.fn(async () => result),
		orderBy: vi.fn(),
		where: vi.fn(),
	};
	builder.from.mockReturnValue(builder);
	builder.innerJoin.mockReturnValue(builder);
	builder.leftJoin.mockReturnValue(builder);
	builder.orderBy.mockReturnValue(builder);
	builder.where.mockReturnValue(builder);

	return builder;
}

describe("canExternalAttachReplace", () => {
	const now = new Date("2026-11-19T00:00:00.000Z");
	const personal: DomainAttacher = { organizationId: null, userId: USER_ID };
	const orgMember: DomainAttacher = {
		organizationId: "org_1",
		userId: USER_ID,
	};
	const detachedConfiguring: DomainNameHolder = {
		createdAt: new Date("2026-11-18T00:00:00.000Z"),
		projectDeletedAt: null,
		projectId: null,
		projectOrganizationId: null,
		providerDomainId: null,
		source: "external",
		status: "configuring",
		userId: OTHER_USER_ID,
	};

	it.each<[string, boolean, Partial<DomainNameHolder>, DomainAttacher?]>([
		["external configuring detached, other user", true, {}],
		[
			"external configuring on a soft-deleted project",
			true,
			{
				projectDeletedAt: new Date("2026-10-01T00:00:00.000Z"),
				projectId: PROJECT_ID,
			},
		],
		[
			"external active detached, same user",
			true,
			{ status: "active", userId: USER_ID },
		],
		["external active detached, other user", false, { status: "active" }],
		[
			"external configuring on a live project, other user, 1 day old",
			false,
			{ projectId: PROJECT_ID },
		],
		[
			"external configuring on a live project, other user, 8 days old",
			true,
			{
				createdAt: new Date("2026-11-11T00:00:00.000Z"),
				projectId: PROJECT_ID,
			},
		],
		[
			"external active on a soft-deleted project of the same org, other member",
			true,
			{
				projectDeletedAt: new Date("2026-10-01T00:00:00.000Z"),
				projectId: PROJECT_ID,
				projectOrganizationId: "org_1",
				status: "active",
			},
			orgMember,
		],
		[
			"purchased active detached, same user",
			false,
			{ source: "purchased", status: "active", userId: USER_ID },
		],
		[
			"failed on a live project, other user",
			true,
			{ projectId: PROJECT_ID, status: "failed" },
		],
		[
			"failed purchase with no registrar id, other user",
			true,
			{ source: "purchased", status: "failed" },
		],
		[
			"failed purchase with a registrar id, other user",
			false,
			{
				providerDomainId: "example.com",
				source: "purchased",
				status: "failed",
			},
		],
	])("%s -> %s", (_label, expected, holder, attacher = personal) => {
		expect(
			canExternalAttachReplace(
				{ ...detachedConfiguring, ...holder },
				attacher,
				now,
			),
		).toBe(expected);
	});
});

describe("canRelinkPurchasedDomain", () => {
	const detachedPurchase: DomainNameHolder = {
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		projectDeletedAt: null,
		projectId: null,
		projectOrganizationId: null,
		providerDomainId: "bought.com",
		source: "purchased",
		status: "active",
		userId: USER_ID,
	};
	const softDeleted = {
		projectDeletedAt: new Date("2026-10-01T00:00:00.000Z"),
		projectId: "33333333-3333-4333-8333-333333333333",
	};

	it.each<[string, boolean, Partial<DomainNameHolder>, DomainAttacher]>([
		[
			"own detached purchase",
			true,
			{},
			{ organizationId: null, userId: USER_ID },
		],
		[
			"another account's detached purchase",
			false,
			{ userId: OTHER_USER_ID },
			{ organizationId: null, userId: USER_ID },
		],
		[
			"teammate purchase on a soft-deleted project of the same org",
			true,
			{ ...softDeleted, projectOrganizationId: "org_1", userId: OTHER_USER_ID },
			{ organizationId: "org_1", userId: USER_ID },
		],
		[
			"own purchase on another live project",
			false,
			{ projectId: "33333333-3333-4333-8333-333333333333" },
			{ organizationId: null, userId: USER_ID },
		],
	])("%s -> %s", (_label, expected, holder, attacher) => {
		expect(
			canRelinkPurchasedDomain(
				{ ...detachedPurchase, ...holder },
				attacher,
				PROJECT_ID,
			),
		).toBe(expected);
	});
});

describe("DomainsRepository.relinkPurchasedDomain", () => {
	it.each<[string, string | null, Record<string, string | boolean>]>([
		[
			"a move clears the primary mark",
			null,
			{ isPrimary: false, projectId: PROJECT_ID },
		],
		[
			"a re-connect on the same project keeps the primary mark",
			PROJECT_ID,
			{ projectId: PROJECT_ID },
		],
	])("%s", async (_label, holderProjectId, expectedPatch) => {
		const holder = {
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
			id: DOMAIN_ID,
			projectDeletedAt: null,
			projectId: holderProjectId,
			projectOrganizationId: null,
			source: "purchased",
			status: "active",
			userId: USER_ID,
		};
		const lock = { for: vi.fn(async () => [holder]) };
		const select = selectBuilder();
		// SAFETY: lockNameHolder calls `.limit(1).for(...)`; the fake lock returns the rows.
		select.limit.mockReturnValue(lock as never);
		const set = vi.fn(() => ({
			where: () => ({ returning: async () => [{ id: DOMAIN_ID }] }),
		}));
		const tx = { select: vi.fn(() => select), update: vi.fn(() => ({ set })) };
		// SAFETY: relinkPurchasedDomain reads only `transaction` from the database.
		const repository = new DomainsRepository({
			transaction: async (run: (transaction: typeof tx) => unknown) => run(tx),
		} as never);

		await repository.relinkPurchasedDomain({
			attacher: { organizationId: null, userId: USER_ID },
			name: "bought.com",
			projectId: PROJECT_ID,
		});

		expect(set).toHaveBeenCalledExactlyOnceWith(expectedPatch);
	});
});

describe("DomainsRepository.getByIdForScope", () => {
	it.each<{
		name: string;
		params: string[];
		sql: string;
		workspace: WorkspaceContext | undefined;
	}>([
		{
			name: "the personal owner also reaches own purchases outside a project",
			params: [DOMAIN_ID, USER_ID],
			sql: '("domains"."id" = $1 and ("projects"."id" IS NOT NULL or "domains"."user_id" = $2))',
			workspace: undefined,
		},
		{
			name: "a shared-personal admin reaches a domain only through a project of the scope",
			params: [DOMAIN_ID],
			sql: '("domains"."id" = $1 and "projects"."id" IS NOT NULL)',
			workspace: {
				kind: "shared-personal",
				organizationId: "personal_org_2",
				ownerUserId: OTHER_USER_ID,
				role: "admin",
				roles: ["admin"],
			},
		},
	])("$name", async ({ params, sql, workspace }) => {
		const builder = selectBuilder([{ domains: { id: DOMAIN_ID } }]);
		const repository = new DomainsRepository(
			// SAFETY: getByIdForScope calls only select(); the builder answers its whole chain.
			{ select: vi.fn(() => builder) } as never,
		);

		await repository.getByIdForScope(
			DOMAIN_ID,
			projectScopeFrom(workspace, USER_ID),
		);

		const condition = compileCondition(builder.where.mock.calls[0]?.[0]);
		expect(condition.sql).toBe(sql);
		expect(condition.params).toEqual(params);
	});
});

describe("DomainsRepository Trigger configuration cursor", () => {
	it("initializes atomically while merging DNS JSON and preserving updatedAt", async () => {
		const dns = {
			cfHostname: { ownership: "challenge" },
			purchaseDnsConfigured: true,
			records: [{ name: "www", type: "CNAME", value: "origin.example" }],
			registrar: { forwardingConfigured: true },
			triggerConfiguration: {
				nextAttempt: 0,
				nextProbeAt: null,
				nonce: NONCE,
			},
		};
		const { query, repository } = repositoryWithQuery([{ dns }]);

		await expect(
			repository.initializeCursor(DOMAIN_ID, {
				adoptExistingNonce: false,
				nonce: NONCE,
			}),
		).resolves.toEqual({
			nextAttempt: 0,
			nextProbeAt: null,
			nonce: NONCE,
		});

		const statement = compactSql(query);
		expect(statement).toContain("status = 'configuring'");
		expect(statement).toContain("->> 'nonce' = $2::text");
		expect(statement).toContain("|| jsonb_build_object(");
		expect(statement).toContain("'triggerConfiguration'");
		expect(statement).toContain("updated_at = updated_at");
		expect(queryValues(query)).toEqual([DOMAIN_ID, NONCE, false]);
		// The returned DB JSON still contains every pre-existing private/public key;
		// the repository reads only the cursor projection from it.
		expect(dns).toMatchObject({
			cfHostname: { ownership: "challenge" },
			purchaseDnsConfigured: true,
			records: [{ name: "www", type: "CNAME", value: "origin.example" }],
			registrar: { forwardingConfigured: true },
		});
	});

	it("adopts an existing cutover nonce and parses its absolute deadline", async () => {
		const nextProbeAt = "2026-08-01T12:15:00.000Z";
		const { query, repository } = repositoryWithQuery([
			{
				dns: {
					triggerConfiguration: {
						nextAttempt: 9,
						nextProbeAt,
						nonce: "bull:cutover",
					},
				},
			},
		]);

		await expect(
			repository.initializeCursor(DOMAIN_ID, {
				adoptExistingNonce: true,
				nonce: NONCE,
			}),
		).resolves.toEqual({
			nextAttempt: 9,
			nextProbeAt: new Date(nextProbeAt),
			nonce: "bull:cutover",
		});
		expect(queryValues(query)).toEqual([DOMAIN_ID, NONCE, true]);
	});

	it("reads a cursor after status changes so terminal cleanup can still remove it", async () => {
		const { query, repository } = repositoryWithQuery([
			{ dns: { records: [] } },
		]);

		await expect(repository.readCursor(DOMAIN_ID)).resolves.toBeNull();
		expect(compactSql(query)).not.toContain("status = 'configuring'");
	});

	it("advances with status, nonce, and expected-attempt CAS", async () => {
		const nextProbeAt = new Date("2026-08-01T12:15:00.000Z");
		const { query, repository } = repositoryWithQuery([{ id: DOMAIN_ID }]);

		await expect(
			repository.advanceCursor(DOMAIN_ID, {
				expectedAttempt: 8,
				nextAttempt: 9,
				nextProbeAt,
				nonce: NONCE,
			}),
		).resolves.toBe(true);

		const statement = compactSql(query);
		expect(statement).toContain("status = 'configuring'");
		expect(statement).toContain("(dns -> 'triggerConfiguration') @>");
		expect(statement).toContain("'nonce', $2::text");
		expect(statement).toContain("'nextAttempt', $3::integer");
		expect(statement).toContain("updated_at = updated_at");
		expect(queryValues(query)).toEqual([
			DOMAIN_ID,
			NONCE,
			8,
			9,
			nextProbeAt.toISOString(),
		]);
	});

	it("reports a lost status/nonce/attempt CAS without advancing", async () => {
		const { repository } = repositoryWithQuery([]);

		await expect(
			repository.advanceCursor(DOMAIN_ID, {
				expectedAttempt: 8,
				nextAttempt: 9,
				nextProbeAt: new Date("2026-08-01T12:15:00.000Z"),
				nonce: NONCE,
			}),
		).resolves.toBe(false);
	});

	it("atomically marks only the exhausted external cursor as stalled", async () => {
		const stalledAt = new Date("2026-08-02T00:00:30.000Z");
		const { query, repository } = repositoryWithQuery([{ id: DOMAIN_ID }]);

		await expect(
			repository.markExternalVerificationStalled(DOMAIN_ID, {
				attempts: 101,
				expectedAttempt: 100,
				nonce: NONCE,
				stalledAt,
			}),
		).resolves.toBe(true);

		const statement = compactSql(query);
		expect(statement).toContain("source = 'external'");
		expect(statement).toContain("status = 'configuring'");
		expect(statement).toContain("'externalVerification'");
		expect(statement).toContain("(dns -> 'triggerConfiguration') @>");
		expect(statement).toContain("updated_at = updated_at");
		expect(queryValues(query)).toEqual([
			DOMAIN_ID,
			NONCE,
			100,
			stalledAt.toISOString(),
			101,
		]);
	});

	it("resets a stalled external cursor without clearing its warning", async () => {
		const stalledAt = "2026-08-02T00:00:30.000Z";
		const { query, repository } = repositoryWithQuery([
			{
				dns: {
					externalVerification: { attempts: 101, stalledAt },
					records: [],
					triggerConfiguration: {
						nextAttempt: 0,
						nextProbeAt: null,
						nonce: `manual-restart:${stalledAt}`,
					},
				},
			},
		]);

		await expect(
			repository.prepareExternalVerificationRestart(DOMAIN_ID),
		).resolves.toEqual({
			attempts: 101,
			nonce: `manual-restart:${stalledAt}`,
			stalledAt,
		});

		const statement = compactSql(query);
		expect(statement).toContain(
			"'nonce', 'manual-restart:' || (dns -> 'externalVerification' ->> 'stalledAt')",
		);
		expect(statement).toContain(
			"WHEN dns -> 'triggerConfiguration' ->> 'nonce' = 'manual-restart:'",
		);
		expect(statement).toContain("THEN dns ELSE");
		expect(statement).toContain("'nextAttempt', 0");
		expect(statement).toContain("'nextProbeAt', NULL");
		expect(statement).toContain("source = 'external'");
		expect(statement).toContain("status = 'configuring'");
		expect(statement).toContain(
			"jsonb_typeof(dns -> 'externalVerification') = 'object'",
		);
		expect(statement).not.toContain("- 'externalVerification'");
		expect(queryValues(query)).toEqual([DOMAIN_ID]);
	});

	it("preserves an already-running deterministic restart cursor", async () => {
		const stalledAt = "2026-08-02T00:00:30.000Z";
		const restartNonce = `manual-restart:${stalledAt}`;
		const { query, repository } = repositoryWithQuery([
			{
				dns: {
					externalVerification: { attempts: 101, stalledAt },
					triggerConfiguration: {
						nextAttempt: 7,
						nextProbeAt: "2026-08-02T00:10:00.000Z",
						nonce: restartNonce,
					},
				},
			},
		]);

		await expect(
			repository.prepareExternalVerificationRestart(DOMAIN_ID),
		).resolves.toEqual({ attempts: 101, nonce: restartNonce, stalledAt });

		const statement = compactSql(query);
		expect(statement).toContain(
			"WHEN dns -> 'triggerConfiguration' ->> 'nonce' = 'manual-restart:'",
		);
		expect(statement).toContain("THEN dns ELSE");
	});

	it("CAS-replaces a live external cursor with an explicit fresh restart nonce", async () => {
		const freshNonce = "manual-restart:44444444-4444-4444-8444-444444444444";
		const { query, repository } = repositoryWithQuery([
			{
				dns: {
					records: [],
					triggerConfiguration: {
						nextAttempt: 0,
						nextProbeAt: null,
						nonce: freshNonce,
					},
				},
			},
		]);

		await expect(
			repository.prepareExternalVerificationRestart(DOMAIN_ID, {
				expectedNonce: "sleeping-run",
				nonce: freshNonce,
			}),
		).resolves.toEqual({
			nextAttempt: 0,
			nextProbeAt: null,
			nonce: freshNonce,
		});

		const statement = compactSql(query);
		expect(statement).toContain("'nonce', $3::text");
		expect(statement).toContain("'nextAttempt', 0");
		expect(statement).toContain("'nextProbeAt', NULL");
		expect(statement).toContain("source = 'external'");
		expect(statement).toContain("status = 'configuring'");
		expect(statement).toContain(
			"dns -> 'triggerConfiguration' ->> 'nonce' = $2::text",
		);
		expect(statement).not.toContain(
			"jsonb_typeof(dns -> 'externalVerification')",
		);
		expect(statement).toContain("updated_at = updated_at");
		expect(queryValues(query)).toEqual([DOMAIN_ID, "sleeping-run", freshNonce]);
	});

	it("clears only the matching stalled marker after restart handoff", async () => {
		const stalledAt = "2026-08-02T00:00:30.000Z";
		const { query, repository } = repositoryWithQuery([{ id: DOMAIN_ID }]);

		await expect(
			repository.clearExternalVerificationMarker(DOMAIN_ID, stalledAt),
		).resolves.toBe(true);

		const statement = compactSql(query);
		expect(statement).toContain("- 'externalVerification'");
		expect(statement).toContain("source = 'external'");
		expect(statement).toContain("'stalledAt', $2::text");
		expect(statement).toContain("updated_at = updated_at");
		expect(queryValues(query)).toEqual([DOMAIN_ID, stalledAt]);
	});

	it("activates external domains while removing only the current stalled marker", async () => {
		const current = { id: DOMAIN_ID, status: "active" };
		const { query, repository } = repositoryWithQuery([{ id: DOMAIN_ID }]);
		vi.spyOn(repository, "getById").mockResolvedValue(current as never);

		await expect(
			repository.activateAndClearExternalVerification(DOMAIN_ID, [
				"configuring",
			]),
		).resolves.toEqual(current);

		const statement = compactSql(query);
		expect(statement).toContain("status = 'active'");
		expect(statement).toContain("dns = (CASE WHEN jsonb_typeof(dns)");
		expect(statement).toContain("- 'externalVerification'");
		expect(statement).toContain("source = 'external'");
		expect(statement).toContain("status = ANY($2::domain_status[])");
		expect(queryValues(query)).toEqual([DOMAIN_ID, ["configuring"]]);
	});

	it("clears only the matching nonce and can clean up after terminal status", async () => {
		const miss = repositoryWithQuery([]);

		await expect(miss.repository.clearCursor(DOMAIN_ID, NONCE)).resolves.toBe(
			false,
		);
		const statement = compactSql(miss.query);
		expect(statement).toContain("- 'triggerConfiguration'");
		expect(statement).toContain("'nonce', $2::text");
		expect(statement).toContain("updated_at = updated_at");
		expect(statement).not.toContain("status = 'configuring'");
		expect(queryValues(miss.query)).toEqual([DOMAIN_ID, NONCE]);

		const match = repositoryWithQuery([{ id: DOMAIN_ID }]);
		await expect(match.repository.clearCursor(DOMAIN_ID, NONCE)).resolves.toBe(
			true,
		);
	});
});

describe("DomainsRepository apex dns merge", () => {
	it("merges only the sent apex keys, removes null keys, and fences on live statuses", async () => {
		const current = { id: DOMAIN_ID, status: "configuring" };
		const { query, repository } = repositoryWithQuery([{ id: DOMAIN_ID }]);
		vi.spyOn(repository, "getById").mockResolvedValue(current as never);
		const records = [{ name: "@", type: "CNAME", value: "origin.example" }];

		await expect(
			repository.mergeDnsIfStatus(
				DOMAIN_ID,
				["registering", "configuring", "active"],
				{
					apexConfigured: true,
					apexCustomHostnameId: undefined,
					apexError: null,
					records,
					zoneNameServers: ["a.ns.cloudflare.com", "b.ns.cloudflare.com"],
				},
			),
		).resolves.toEqual(current);

		const statement = compactSql(query);
		// `||` merge, never `dns = $patch`: a live triggerConfiguration cursor
		// that is not in the patch stays untouched.
		expect(statement).toContain("- $3::text[]) || $2::jsonb");
		expect(statement).not.toContain("dns = $2");
		expect(statement).toContain("status = ANY($4::domain_status[])");
		expect(statement).toContain("updated_at = updated_at");
		expect(queryValues(query)).toEqual([
			DOMAIN_ID,
			JSON.stringify({
				apexConfigured: true,
				records,
				zoneNameServers: ["a.ns.cloudflare.com", "b.ns.cloudflare.com"],
			}),
			["apexError"],
			["registering", "configuring", "active"],
		]);
	});

	it("returns null without reloading when the status fence loses", async () => {
		const { repository } = repositoryWithQuery([]);
		const getById = vi.spyOn(repository, "getById");

		await expect(
			repository.mergeDnsIfStatus(DOMAIN_ID, ["active"], {
				apexError: "Cloudflare zone request failed",
			}),
		).resolves.toBeNull();
		expect(getById).not.toHaveBeenCalled();
	});
});

describe("DomainsRepository external delegation reminders", () => {
	it("requires an apex-configured zone and ages nameserver exposure with a createdAt fallback", async () => {
		const createdBefore = new Date("2026-08-16T02:30:00.000Z");
		const candidate = { id: DOMAIN_ID, name: "pending.example" };
		const builder = selectBuilder([candidate]);
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await expect(
			repository.findExternalDelegationReminderCandidates({
				createdBefore,
				limit: Number.POSITIVE_INFINITY,
			}),
		).resolves.toEqual([candidate]);

		const condition = compileCondition(builder.where.mock.calls[0]?.[0]);
		expect(condition.params).toEqual(["external", createdBefore]);
		expect(condition.sql).toContain(`"domains"."source" = $1`);
		expect(condition.sql).toContain(`"domains"."dns" ->> 'zoneId' IS NOT NULL`);
		// Strict equality excludes a row whose zoneId exists but whose failed apex
		// pass never persisted the apexConfigured marker.
		expect(condition.sql).toContain(
			`"domains"."dns" -> 'apexConfigured' = 'true'::jsonb`,
		);
		expect(condition.sql).toContain(
			`"domains"."dns" -> 'zoneActive' IS DISTINCT FROM 'true'::jsonb`,
		);
		expect(condition.sql).toContain(
			`"domains"."external_delegation_reminder_sent_at" IS NULL`,
		);
		expect(condition.sql).toContain(
			`COALESCE(("domains"."dns" ->> 'zoneNameserversExposedAt')::timestamptz, "domains"."created_at") < $2`,
		);
		expect(condition.sql).not.toContain(`"domains"."status"`);
		expect(builder.limit).toHaveBeenCalledWith(
			DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
		);
	});

	it("continues the reminder scan after a stable created-at and id cursor", async () => {
		const createdBefore = new Date("2026-08-16T02:30:00.000Z");
		const after = {
			createdAt: new Date("2026-07-01T12:00:00.000Z"),
			id: DOMAIN_ID,
		};
		const builder = selectBuilder([]);
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await repository.findExternalDelegationReminderCandidates({
			after,
			createdBefore,
			limit: 20,
		});

		const condition = compileCondition(builder.where.mock.calls[0]?.[0]);
		expect(condition.params).toEqual([
			"external",
			createdBefore,
			after.createdAt,
			after.createdAt.toISOString(),
			after.id,
		]);
		expect(condition.sql).toContain(`"domains"."created_at" > $3`);
		expect(condition.sql).toContain(`"domains"."created_at" = $4`);
		expect(condition.sql).toContain(`"domains"."id" > $5::uuid`);
		expect(builder.limit).toHaveBeenCalledWith(20);
	});

	it("resolves the canonical owner email from the domain user id", async () => {
		const builder = selectBuilder([{ email: "owner@example.com" }]);
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await expect(repository.findOwnerEmail(USER_ID)).resolves.toBe(
			"owner@example.com",
		);

		const condition = compileCondition(builder.where.mock.calls[0]?.[0]);
		expect(condition.params).toEqual([USER_ID]);
		expect(condition.sql).toContain(`"user"."id" = $1`);
		expect(builder.limit).toHaveBeenCalledWith(1);
	});

	it("returns null when the domain owner no longer exists", async () => {
		const builder = selectBuilder();
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await expect(repository.findOwnerEmail(USER_ID)).resolves.toBeNull();
	});

	it("marks a reminder once with an atomic compare-and-set", async () => {
		const query = vi
			.fn()
			.mockResolvedValueOnce({ rows: [{ id: DOMAIN_ID }] })
			.mockResolvedValueOnce({ rows: [] });
		const repository = new DomainsRepository({
			$client: { query },
		} as never);

		await expect(
			repository.markExternalDelegationReminderSent(DOMAIN_ID),
		).resolves.toBe(true);
		await expect(
			repository.markExternalDelegationReminderSent(DOMAIN_ID),
		).resolves.toBe(false);

		const statement = compactSql(query);
		expect(statement).toContain(
			"SET external_delegation_reminder_sent_at = NOW()",
		);
		expect(statement).toContain("WHERE id = $1::uuid");
		expect(statement).toContain(
			"AND external_delegation_reminder_sent_at IS NULL",
		);
		expect(statement).toContain("RETURNING id");
		expect(queryValues(query)).toEqual([DOMAIN_ID]);
	});
});

describe("DomainsRepository bounded scans", () => {
	it("resolves persisted and pre-cursor external configuration nonces", async () => {
		const persistedUpdatedAt = new Date("2026-08-01T11:00:00.000Z");
		const preCursorUpdatedAt = new Date("2026-08-01T11:15:00.000Z");
		const terminalUpdatedAt = new Date("2026-08-01T10:45:00.000Z");
		const builder = selectBuilder([
			{
				dns: {
					triggerConfiguration: {
						nextAttempt: 4,
						nextProbeAt: "2026-08-01T11:20:00.000Z",
						nonce: "manual:persisted-nonce",
					},
				},
				domainId: "33333333-3333-4333-8333-333333333333",
				updatedAt: persistedUpdatedAt,
			},
			{
				dns: { records: [] },
				domainId: "44444444-4444-4444-8444-444444444444",
				updatedAt: preCursorUpdatedAt,
			},
			{
				dns: {
					triggerConfiguration: {
						nextAttempt: 100,
						nextProbeAt: null,
						nonce: "manual:terminal-nonce",
					},
				},
				domainId: "55555555-5555-4555-8555-555555555555",
				updatedAt: terminalUpdatedAt,
			},
		]);
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await expect(
			repository.findStaleConfigurationCandidates({
				limit: 25,
				staleBefore: new Date("2026-08-01T11:30:00.000Z"),
			}),
		).resolves.toEqual([
			{
				domainId: "33333333-3333-4333-8333-333333333333",
				nonce: "manual:persisted-nonce",
				updatedAt: persistedUpdatedAt,
			},
			{
				domainId: "44444444-4444-4444-8444-444444444444",
				nonce: String(preCursorUpdatedAt.getTime()),
				updatedAt: preCursorUpdatedAt,
			},
		]);
		expect(builder.limit).toHaveBeenCalledWith(25);
		expect(builder.innerJoin).not.toHaveBeenCalled();
	});

	it("filters configuration recovery to stale external rows below attempt 100", async () => {
		const staleBefore = new Date("2026-08-01T11:30:00.000Z");
		const builder = selectBuilder();
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await repository.findStaleConfigurationCandidates({
			limit: Number.POSITIVE_INFINITY,
			staleBefore,
		});

		const condition = compileCondition(builder.where.mock.calls[0]?.[0]);
		expect(condition.params).toEqual([
			staleBefore,
			"external",
			"configuring",
			100,
		]);
		expect(condition.sql).toContain(`"domains"."updated_at" <= $1`);
		expect(condition.sql).toContain(`"domains"."source" = $2`);
		expect(condition.sql).toContain(`"domains"."status" = $3`);
		expect(condition.sql).toContain(
			`"domains"."cf_custom_hostname_id" IS NOT NULL`,
		);
		expect(condition.sql).toContain(
			`('nextAttempt', $4::integer), false) = false`,
		);
		expect(builder.limit).toHaveBeenCalledWith(
			DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
		);
	});

	it("caps stale-purchase reconciliation and joins payment-order state", async () => {
		const builder = selectBuilder();
		const repository = new DomainsRepository({
			select: vi.fn(() => builder),
		} as never);

		await expect(
			repository.findStalePurchaseCandidates({
				limit: Number.POSITIVE_INFINITY,
				staleBefore: new Date("2026-08-01T11:30:00.000Z"),
			}),
		).resolves.toEqual([]);
		expect(builder.innerJoin).toHaveBeenCalledOnce();
		expect(builder.limit).toHaveBeenCalledWith(
			DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
		);
	});

	it("caps renewal and registrar-sync maintenance scans", async () => {
		const renewalBuilder = selectBuilder();
		const syncBuilder = selectBuilder();
		const select = vi
			.fn()
			.mockReturnValueOnce(renewalBuilder)
			.mockReturnValueOnce(syncBuilder);
		const repository = new DomainsRepository({ select } as never);

		await repository.findExpiringPurchased(
			new Date("2026-08-01T12:00:00.000Z"),
			999,
		);
		await repository.findPurchasedForSync(999);

		expect(renewalBuilder.limit).toHaveBeenCalledWith(
			DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
		);
		expect(syncBuilder.limit).toHaveBeenCalledWith(
			DOMAIN_REPOSITORY_MAX_BATCH_SIZE,
		);
	});
});
