/**
 * Builds the real `BuilderTurnDeps`: the repositories on a fresh pool, the
 * sandbox provider, the harness, the host tools, metering, the thumbnail
 * scheduler, security scan reads/writes, and one shared Redis client.
 * `builder-turn.task.ts` and `harness-host/main.ts` call it; `close` ends every client.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { cachedWebPageSchema } from "@wandit/contracts";
import { createDb } from "@wandit/db";
import { env } from "@wandit/env/server";
import { getErrorMessage } from "@wandit/observability/error";
import { Sentry } from "@wandit/observability/node";
import Redis from "ioredis";
import { z } from "zod";

import { fetchPublicBytes } from "../infrastructure/http/public-fetch";
import { createRedisConnectionOptions } from "../infrastructure/redis/redis-connection";
import {
	contentTypeFor,
	getObjectBytes,
	publicAssetKeyFromUrl,
	putSiteFile,
} from "../infrastructure/storage/r2";
import { createBuilderHarness } from "../modules/app-builder/application/harness/builder-harness.factory";
import { BuilderHostToolRegistry } from "../modules/app-builder/application/host-tools/builder-host-tool-registry";
import { AdvisorsService } from "../modules/app-builder/application/services/advisors.service";
import { AuditEventsService } from "../modules/app-builder/application/services/audit-events.service";
import { BackendSecretsService } from "../modules/app-builder/application/services/backend-secrets.service";
import { mintLlmProxyToken } from "../modules/app-builder/application/services/llm-proxy-token.service";
import { ProjectSecretsService } from "../modules/app-builder/application/services/project-secrets.service";
import { TurnPromoter } from "../modules/app-builder/application/services/turn-promotion";
import type { BuilderHarness } from "../modules/app-builder/domain/ports/builder-harness";
import type { SandboxFile } from "../modules/app-builder/domain/ports/sandbox-provider";
import type { TurnLock } from "../modules/app-builder/domain/ports/turn-lock";
import type {
	CaptureSitePage,
	FetchWebPage,
	WebPage,
} from "../modules/app-builder/domain/ports/web-pages";
import { searchExa } from "../modules/app-builder/infrastructure/exa/exa-search.client";
import {
	captureWithFirecrawl,
	fetchPageWithFirecrawl,
} from "../modules/app-builder/infrastructure/firecrawl/firecrawl.client";
import { CodeStorageGitStore } from "../modules/app-builder/infrastructure/git/code-storage.git-store";
import { CodeStorageRepoRestorer } from "../modules/app-builder/infrastructure/git/code-storage-repo-restorer";
import { commitTurnUnlessClean } from "../modules/app-builder/infrastructure/git/commit-turn";
import { createTurnTaskStarter } from "../modules/app-builder/infrastructure/host/routing-turn-task-starter";
import { AppBackendsRepository } from "../modules/app-builder/infrastructure/persistence/app-backends.repository";
import { AppCommitsRepository } from "../modules/app-builder/infrastructure/persistence/app-commits.repository";
import { AuditEventsRepository } from "../modules/app-builder/infrastructure/persistence/audit-events.repository";
import { BuilderSessionsRepository } from "../modules/app-builder/infrastructure/persistence/builder-sessions.repository";
import { BuilderTurnsRepository } from "../modules/app-builder/infrastructure/persistence/builder-turns.repository";
import { DesktopMigrationsRepository } from "../modules/app-builder/infrastructure/persistence/desktop-migrations.repository";
import { LlmProxyRequestsRepository } from "../modules/app-builder/infrastructure/persistence/llm-proxy-requests.repository";
import { ProjectCostCapsRepository } from "../modules/app-builder/infrastructure/persistence/project-cost-caps.repository";
import { ProjectGithubLinksRepository } from "../modules/app-builder/infrastructure/persistence/project-github-links.repository";
import { ProjectNetworkHostsRepository } from "../modules/app-builder/infrastructure/persistence/project-network-hosts.repository";
import { ProjectSecretsRepository } from "../modules/app-builder/infrastructure/persistence/project-secrets.repository";
import { SandboxSessionsRepository } from "../modules/app-builder/infrastructure/persistence/sandbox-sessions.repository";
import { SecurityScansRepository } from "../modules/app-builder/infrastructure/persistence/security-scans.repository";
import { TurnProjectRepository } from "../modules/app-builder/infrastructure/persistence/turn-project.repository";
import { LlmSpendCounters } from "../modules/app-builder/infrastructure/redis/llm-spend-counters";
import { turnLockRedis } from "../modules/app-builder/infrastructure/redis/redis-turn-lock";
import {
	WEB_PAGE_CACHE_TTL_SEC,
	webPageCacheKeyOf,
} from "../modules/app-builder/infrastructure/redis/redis-web-page-cache";
import { llmProxyBaseUrl } from "../modules/app-builder/infrastructure/sandbox/sandbox-start";
import {
	ArchiveTemplateInit,
	TEMPLATE_ARCHIVE_DIR,
} from "../modules/app-builder/infrastructure/sandbox/template-init";
import { VercelSandboxProvider } from "../modules/app-builder/infrastructure/sandbox/vercel-sandbox.provider";
import { SupabaseManagementClient } from "../modules/app-builder/infrastructure/supabase/supabase-management.client";
import type { SupabaseRateLimiter } from "../modules/app-builder/infrastructure/supabase/supabase-rate-limiter";
import { TriggerGithubSyncScheduler } from "../modules/app-builder/infrastructure/trigger/trigger-github-sync-scheduler";
import { TriggerThumbnailCaptureScheduler } from "../modules/app-builder/infrastructure/trigger/trigger-thumbnail-capture-scheduler";
import { TriggerTurnTaskStarter } from "../modules/app-builder/infrastructure/trigger/trigger-turn-task-starter";
import { PaidOwnerRepository } from "../modules/billing/infrastructure/persistence/paid-owner.repository";
import { StarterPassesRepository } from "../modules/billing/infrastructure/persistence/starter-passes.repository";
import { CreditsService } from "../modules/credits/application/services/credits.service";
import { subjectPayer } from "../modules/credits/domain/credit-owner";
import { CreditsRepository } from "../modules/credits/infrastructure/persistence/credits.repository";
import { ChatsRepository } from "../modules/generation/infrastructure/persistence/chats.repository";
import { ProjectsRepository } from "../modules/projects/infrastructure/persistence/projects.repository";
import { ProductSettingsService } from "../modules/settings/application/services/product-settings.service";
import { ProductSettingsRepository } from "../modules/settings/infrastructure/persistence/product-settings.repository";

import type {
	BuilderTurnDeps,
	BuilderTurnLogger,
} from "./builder-turn.runtime";
import { createTriggerMetering } from "./metering.runtime";

// The builder's `generate_image` models. They are not AI_IMAGE_MODEL and
// AI_IMAGE_EDIT_MODEL, so the V1 chat and site builder keep their env models.
// GPT Image 2.5 Flare is the fast model for new images.
const BUILDER_IMAGE_MODEL = "openai/gpt-image-2.5-flare";
// GPT Image 2.5 Sunburst is the precise edit model, for a call with the user's photos.
const BUILDER_IMAGE_EDIT_MODEL = "openai/gpt-image-2.5-sunburst";

// The vendored Cloudflare skill of a security scan. trigger.config.ts copies
// it into the worker image; the harness host reads the repo checkout.
const SECURITY_AUDIT_SKILL_DIR = join(
	TEMPLATE_ARCHIVE_DIR,
	"skills",
	"security-audit",
);

// Cache: the skill files never change while the process runs, and the harness
// host serves many scans. A failed read clears it, so the next scan reads again.
let securityAuditSkillFiles: Promise<SandboxFile[]> | null = null;

/** The skill files, read once per process; each `path` is a file name in the folder. */
function readSecurityAuditSkill(): Promise<SandboxFile[]> {
	securityAuditSkillFiles ??= (async () => {
		const names = await readdir(SECURITY_AUDIT_SKILL_DIR);
		return Promise.all(
			names.map(async (name) => ({
				content: await readFile(join(SECURITY_AUDIT_SKILL_DIR, name)),
				path: name,
			})),
		);
	})().catch((error: unknown) => {
		securityAuditSkillFiles = null;
		throw error;
	});
	return securityAuditSkillFiles;
}

/**
 * The deps without the event writer, plus the close of every client they
 * hold. Each turn adds the writer of its own path: the Trigger stream or
 * the Redis Stream of the host.
 */
export type BuilderTurnResources = {
	deps: Omit<BuilderTurnDeps, "writer">;
	/** The full turn repository on the same pool; the host recovery reads it. */
	turns: BuilderTurnsRepository;
	/** Ends the Redis clients and the pool. Call it after `writer.close()`. */
	close: () => Promise<void>;
};

/** What the harness host changes in the deps of the task. */
export type BuilderTurnDepsOptions = {
	/** The one harness of the host, which keeps sessions alive between turns. */
	harness?: BuilderHarness;
	/** Postgres connections in the pool: 1 for one task run, more for the host. */
	poolSize?: number;
};

// Shared Redis command limits: match RedisTurnLock, LlmSpendCounters, and RedisWebPageCache.
const SHARED_REDIS_COMMAND_TIMEOUT_MS = 8_000;
const SHARED_REDIS_MAX_RETRIES_PER_REQUEST = 2;
// Fixed one-minute window for Supabase Management API buckets.
const SUPABASE_RATE_WINDOW_MS = 60_000;
// Lua: increment bucket and set 60 s TTL on first hit; return PTTL when over limit, else 0.
const SUPABASE_RATE_TAKE_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
	redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
if count > tonumber(ARGV[2]) then
	return redis.call("PTTL", KEYS[1])
end
return 0
`;

/** Builds a `TurnLock` backed by the run's shared Redis client without owning its lifecycle. */
function createSharedTurnLock(redis: Redis): TurnLock {
	return {
		async acquire(projectId, turnId, ttlMs) {
			const result = await redis.set(
				turnLockRedis.key(projectId),
				turnId,
				"PX",
				ttlMs,
				"NX",
			);
			return result === "OK";
		},
		async refresh(projectId, turnId, ttlMs) {
			const result = await redis.eval(
				turnLockRedis.refreshScript,
				1,
				turnLockRedis.key(projectId),
				turnId,
				ttlMs,
			);
			return result === 1;
		},
		async release(projectId, turnId) {
			const result = await redis.eval(
				turnLockRedis.releaseScript,
				1,
				turnLockRedis.key(projectId),
				turnId,
			);
			return result === 1;
		},
		holder(projectId) {
			return redis.get(turnLockRedis.key(projectId));
		},
	};
}

/** Builds a `SupabaseRateLimiter` backed by the run's shared Redis client. */
function createSharedSupabaseRateLimiter(redis: Redis): SupabaseRateLimiter {
	return {
		async take(bucket, limitPerMinute) {
			const result = await redis.eval(
				SUPABASE_RATE_TAKE_SCRIPT,
				1,
				bucket,
				String(SUPABASE_RATE_WINDOW_MS),
				String(limitPerMinute),
			);
			return z.number().parse(result);
		},
	};
}

/** Builds a `web_fetch` page cache backed by the run's shared Redis client. */
function createSharedWebPageCache(
	redis: Redis,
	logger: Pick<Console, "warn">,
): {
	get: (url: string) => Promise<WebPage | null>;
	set: (url: string, page: WebPage) => Promise<void>;
} {
	return {
		async get(url) {
			try {
				const value = await redis.get(webPageCacheKeyOf(url));
				return value === null
					? null
					: cachedWebPageSchema.parse(JSON.parse(value));
			} catch (error) {
				// The tool reads the page from the provider instead. The message holds no page address.
				logger.warn("web-page-cache.get-failed", {
					message: getErrorMessage(error),
				});
				return null;
			}
		},
		async set(url, page) {
			try {
				await redis.set(
					webPageCacheKeyOf(url),
					JSON.stringify(page),
					"EX",
					WEB_PAGE_CACHE_TTL_SEC,
				);
			} catch (error) {
				logger.warn("web-page-cache.set-failed", {
					message: getErrorMessage(error),
				});
			}
		},
	};
}

/** The real dependencies; `logger` is the log sink of the calling process. */
export async function createBuilderTurnDeps(
	logger: BuilderTurnLogger,
	options: BuilderTurnDepsOptions = {},
): Promise<BuilderTurnResources> {
	// Fresh pool per run; `close` ends it, so a reused worker process does
	// not leak Postgres connections.
	const db = createDb({
		idleTimeoutMillis: 10_000,
		max: options.poolSize ?? 1,
	});
	// One Redis connection serves lock, spend counters, rate limiter, and page cache for the run.
	const sharedRedis = new Redis(
		createRedisConnectionOptions(env.REDIS_URL, {
			commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
			lazyConnect: true,
			maxRetriesPerRequest: SHARED_REDIS_MAX_RETRIES_PER_REQUEST,
		}),
	);
	sharedRedis.on("error", (error: unknown) => {
		logger.warn("builder-turn.redis-error", {
			message: getErrorMessage(error),
		});
	});
	const turnLock = createSharedTurnLock(sharedRedis);
	const counters = new LlmSpendCounters(sharedRedis);
	const supabaseToken = env.SUPABASE_PLATFORM_TOKEN;
	const supabaseOrganizationSlug = env.SUPABASE_PLATFORM_ORG_ID;
	// Without the platform env no client exists, and every backend tool
	// answers `failed` "SUPABASE_PLATFORM_TOKEN is not set".
	const supabaseRateLimiter =
		supabaseToken && supabaseOrganizationSlug
			? createSharedSupabaseRateLimiter(sharedRedis)
			: null;
	// Without the Exa key the turns get no `web_search` tool and no other search.
	const exaApiKey = env.EXA_API_KEY;
	// Without the Firecrawl key the turns get no `web_fetch`, `capture_site`, or `compare_clone` tool.
	const firecrawlApiKey = env.FIRECRAWL_API_KEY;
	const webPages =
		firecrawlApiKey === undefined
			? undefined
			: {
					captureSitePage: ((request, abortSignal) =>
						captureWithFirecrawl(
							firecrawlApiKey,
							request,
							abortSignal,
						)) satisfies CaptureSitePage,
					fetchPublicFile: fetchPublicBytes,
					fetchWebPage: ((url, abortSignal) =>
						fetchPageWithFirecrawl(
							firecrawlApiKey,
							url,
							abortSignal,
						)) satisfies FetchWebPage,
					pageCache: createSharedWebPageCache(sharedRedis, logger),
				};
	let closed = false;
	const close = async () => {
		if (closed) {
			return;
		}
		closed = true;
		// Quit the single shared Redis client once, then always end the Postgres pool.
		try {
			await sharedRedis.quit();
		} catch (error) {
			logger.warn("builder-turn.redis-quit-failed", {
				message: getErrorMessage(error),
			});
			sharedRedis.disconnect();
		}
		await db.$client.end();
	};
	try {
		const turns = new BuilderTurnsRepository(db);
		return { close, deps: buildDeps(turns), turns };
	} catch (error) {
		// A constructor that throws on a missing env must not leak the pool.
		await close();
		throw error;
	}

	function buildDeps(
		turns: BuilderTurnsRepository,
	): Omit<BuilderTurnDeps, "writer"> {
		const sandboxSessions = new SandboxSessionsRepository(db);
		const gitStore = new CodeStorageGitStore(env);
		const sandboxes = new VercelSandboxProvider(
			sandboxSessions,
			new CodeStorageRepoRestorer(gitStore, new AppCommitsRepository(db)),
			new ArchiveTemplateInit(TEMPLATE_ARCHIVE_DIR),
		);
		const chats = new ChatsRepository(db);
		const metering = createTriggerMetering(db);
		const credits = new CreditsService(new CreditsRepository(db));
		const settings = new ProductSettingsService(
			new ProductSettingsRepository(db, new StarterPassesRepository(db)),
		);
		const promoter = new TurnPromoter(
			turns,
			turnLock,
			createTurnTaskStarter(new TriggerTurnTaskStarter(), turns, logger),
		);
		const backends = new AppBackendsRepository(db);
		const audit = new AuditEventsRepository(db);
		const secretsRepo = new ProjectSecretsRepository(db);
		const securityScans = new SecurityScansRepository(db);
		// The process logger: the Trigger Sentry client drops `Sentry.logger` lines.
		const thumbnails = new TriggerThumbnailCaptureScheduler(logger);
		const supabase =
			supabaseToken && supabaseOrganizationSlug && supabaseRateLimiter
				? new SupabaseManagementClient({
						fetch: globalThis.fetch,
						// The agent waits on each tool call: a full bucket answers
						// `rate_limited` at once instead of a wait of up to 5 minutes.
						interactive: true,
						logger: Sentry.logger,
						organizationSlug: supabaseOrganizationSlug,
						// The ownership check reads the same row the tools resolve.
						ownsRef: async (projectId, ref) =>
							(await backends.findByProjectId(projectId))?.ref === ref,
						rateLimiter: supabaseRateLimiter,
						sleep: (ms) =>
							new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
						token: supabaseToken,
					})
				: null;

		const secretsService = new ProjectSecretsService(
			secretsRepo,
			new ProjectsRepository(db),
			audit,
			env,
		);

		const deps: Omit<BuilderTurnDeps, "writer"> = {
			// The Trigger Sentry client has no `enableLogs`, so `Sentry.logger`
			// drops lines. The process log keeps a failed audit write.
			audit: new AuditEventsService(audit, logger),
			// The wake uses the same interactive client as the backend tools.
			backendClient: supabase,
			backends,
			billingDisabled: env.GENERATION_BILLING_MODE === "off",
			caps: new ProjectCostCapsRepository(db),
			commit: commitTurnUnlessClean,
			commitDeps: {
				appCommits: new AppCommitsRepository(db),
				// The process logger: the Trigger Sentry client drops `Sentry.logger` lines.
				githubSync: new TriggerGithubSyncScheduler(
					new ProjectGithubLinksRepository(db),
					logger,
				),
				gitStore,
				putPatch: (key, text) => putSiteFile(key, text, contentTypeFor(key)),
			},
			counters,
			harness: options.harness ?? createBuilderHarness(env.V2_HARNESS),
			hostTools: new BuilderHostToolRegistry({
				audit,
				backends,
				client: supabase,
				desktopMigrations: new DesktopMigrationsRepository(db),
				imageEditModel: BUILDER_IMAGE_EDIT_MODEL,
				imageModel: BUILDER_IMAGE_MODEL,
				logger,
				metering,
				networkHosts: new ProjectNetworkHostsRepository(db),
				now: () => new Date(),
				...(exaApiKey === undefined
					? {}
					: {
							searchWeb: (request, abortSignal) =>
								searchExa(exaApiKey, request, abortSignal),
						}),
				secrets: secretsService,
				secretsRepo,
				...(webPages === undefined ? {} : { webPages }),
			}),
			insertAssistantMessage: (input) =>
				chats.insertTurnAssistantMessage(input),
			recentMessages: (chatId, limit) => chats.listRecentTexts(chatId, limit),
			lock: turnLock,
			logger,
			metering,
			mintToken: (claims) => mintLlmProxyToken(claims, env),
			model: env.V2_DEFAULT_MODEL ?? null,
			now: Date.now,
			project: new TurnProjectRepository(db),
			promoteNext: async (projectId, endedTurnId) => {
				// The row answer is TurnPromoter's own bookkeeping; the
				// runtime only needs the promotion attempted.
				await promoter.promoteNext(projectId, endedTurnId);
			},
			// The sandbox runs in the vendor cloud, so the proxy needs a
			// public URL. Local dev sets a tunnel; deployed APIs are public.
			proxyBaseUrl: llmProxyBaseUrl(),
			proxyRows: new LlmProxyRequestsRepository(db),
			// The Trigger task binds its run cost; the harness host has no price per run.
			readComputeUsdMicros: null,
			// The receipt reads it. The stop rules read `metering.reportLiveSpend`.
			// Holds are added back and checkpoint debits are not (D5).
			readBalance: async (subject) =>
				(await credits.getSettledBalance(subjectPayer(subject))).settledBalance,
			// Starter-only pools lose Exa/Firecrawl web tools to stop credit arbitrage.
			readIsPaidOwner: (subject) =>
				new PaidOwnerRepository(db).isPaidOwner(subjectPayer(subject)),
			// `ProductSettingsService.get` caches 30 s; the tick reads it.
			readV2Enabled: async () => (await settings.get()).v2BuilderEnabled,
			readDisabledModels: async () => (await settings.get()).v2DisabledModels,
			// Any URL under R2_PUBLIC_BASE_URL gives a key. TurnsService.create
			// checks the upload owner first.
			readUpload: async (url) => {
				const key = publicAssetKeyFromUrl(url);
				return key === null ? null : getObjectBytes(key);
			},
			sandboxSessions,
			sandboxes,
			securityScan: {
				insert: (scan) => securityScans.insert(scan),
				markFindingsFixed: (markInput) =>
					securityScans.markFindingsFixed(markInput),
				readAdvisors:
					supabase === null
						? null
						: (backend) => new AdvisorsService(supabase).runSecurity(backend),
				readSkillFiles: readSecurityAuditSkill,
			},
			scheduleThumbnail: (projectId, commitSha) =>
				thumbnails.schedule(projectId, commitSha),
			sessions: new BuilderSessionsRepository(db),
			syncUserSecret: async ({
				actorUserId,
				backend,
				name,
				organizationId,
				projectId,
			}) => {
				// Security: verify the encrypted row exists server-side; never expose plaintext.
				const exists =
					(await secretsService.readValue(projectId, name)) !== null;
				if (!exists) {
					return { exists: false, synced: false };
				}
				if (
					backend === null ||
					backend.status !== "active" ||
					backend.ref === null ||
					supabase === null
				) {
					return { exists: true, synced: false };
				}
				try {
					const pushed = await new BackendSecretsService({
						client: supabase,
						now: () => new Date(),
						secrets: secretsService,
						secretsRepo,
					}).push({ projectId, ref: backend.ref }, name);
					if (pushed === "synced") {
						await audit.insert({
							action: "secret.synced",
							actorUserId,
							metadata: { name, source: "request_secret" },
							organizationId,
							projectId,
							targetId: backend.id,
							targetType: "app_backend",
						});
						return { exists: true, synced: true };
					}
					return { exists: true, synced: false };
				} catch (error) {
					// A push failure keeps the secret stored in project_secrets; the agent can call set_secret later.
					logger.warn("builder-turn.secret-sync-failed", {
						message: getErrorMessage(error),
						name,
						projectId,
					});
					return { exists: true, synced: false };
				}
			},
			turns,
			// The service holds the anchor constant.
			usdMicrosPerCredit: metering.usdMicrosPerCredit,
			versions: new AppCommitsRepository(db),
		};
		return deps;
	}
}
