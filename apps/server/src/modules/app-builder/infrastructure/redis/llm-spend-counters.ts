/**
 * Redis dollar counters and rate limits for the V2 LLM proxy.
 * `LlmProxyService` reads them before each upstream call and adds to them
 * after each priced response. All values are integer USD micros via INCRBY,
 * so concurrent requests cannot lose spend the way a read-modify-write can.
 * The `builder-turn` runtime reads the run spend and the in-flight count,
 * and it writes the chat binding that names the turn a chat runs now.
 */
import {
	Inject,
	Injectable,
	type OnModuleDestroy,
	Optional,
} from "@nestjs/common";
import {
	type LlmProxyChatBinding,
	llmProxyChatBindingSchema,
} from "@wandit/contracts";
import { env } from "@wandit/env/server";
import Redis from "ioredis";
import { z } from "zod";

import { createRedisConnectionOptions } from "../../../../infrastructure/redis/redis-connection";

// Fixed one-minute window for the per-run request rate limit.
const RUN_RATE_WINDOW_MS = 60_000;

// 120 requests per minute per run. ESTIMATE: generous for one agent loop;
// WANDIT-181 may tighten it.
export const LLM_RUN_RATE_LIMIT_PER_MINUTE = 120;

/** Max concurrent streaming calls per run; blocks parallel burst abuse from a sandbox. */
export const MAX_IN_FLIGHT_PER_RUN = 4;

/** Conservative pre-call spend hold per in-flight call, in USD micros ($0.05). */
export const LLM_PRECALL_RESERVE_MICROS = 50_000;

// Daily per-user spend ceiling in whole USD. ESTIMATE until WANDIT-174
// replaces it with plan-aware limits.
export const LLM_PROXY_DAILY_USER_CAP_USD = 50;

// 48 h: outlives the day key so a day-boundary request still lands on it.
const USER_SPEND_TTL_SECONDS = 48 * 60 * 60;

// LIMIT: an API crash between the admit and the finish leaves the in-flight
// count and pending hold up for 15 min; a settle then waits its full window.
// Upgrade: one key per request id, so a dead request expires alone.
const IN_FLIGHT_TTL_MS = 15 * 60_000;

// A character no user id holds; it marks where the user id goes in the key.
const USER_ID_MARK = "\u0000";

// Optional Nest DI token for injecting a fake Redis client in unit specs.
const LLM_SPEND_REDIS_CLIENT = Symbol.for("app-builder.llm-spend-redis-client");

/** Minimal Redis command surface that `LlmSpendCounters` uses; specs inject a fake. */
export type LlmSpendRedisClient = Pick<Redis, "eval" | "get" | "quit" | "set">;

/**
 * The reply of `ADMIT_REQUEST_SCRIPT`: chat binding JSON, bound revoke flag,
 * window hits, run spend, user spend, concurrency-exceeded flag, cap-reserved
 * flag, reserved micros, counted-in-flight flag, and token revoke flag.
 * Redis answers are a trust boundary, so the tuple is parsed before use.
 */
const admitReplySchema = z.tuple([
	z.string().nullable(),
	z.number(),
	z.number(),
	z.string().nullable(),
	z.string().nullable(),
	z.number(),
	z.number(),
	z.number(),
	z.number(),
	z.number(),
]);

// Lua, one round trip for every check of one proxied request. A bound chat
// moves the request to the run and user of the turn that runs now. Then the
// script checks revocation BEFORE incrementing rate hits, enforces the
// per-run concurrency cap, reserves a pre-call spend hold against capMicros,
// and marks the request in flight. KEYS[1] is the chat binding key.
// LIMIT: the script builds keys from ARGV, so it runs on one Redis node, not
// on Redis Cluster. Upgrade: hash-tag every key by run id.
const ADMIT_REQUEST_SCRIPT = `
local tokenRunId = ARGV[1]
local runId = tokenRunId
local userId = ARGV[2]
local capMicros = tonumber(ARGV[14]) or -1
local binding = redis.call("GET", KEYS[1])
if binding then
	local bound = cjson.decode(binding)
	runId = bound.runId
	userId = bound.userId
	if capMicros >= 0 and bound.capUsd ~= nil then
		capMicros = math.floor(tonumber(bound.capUsd) * 1000000 + 0.5)
	end
end
local revoked = redis.call("EXISTS", ARGV[5] .. runId)
local tokenRevoked = revoked
if runId ~= tokenRunId then
	tokenRevoked = redis.call("EXISTS", ARGV[5] .. tokenRunId)
end
local runSpendRaw = redis.call("GET", ARGV[7] .. runId)
local userSpendRaw = redis.call("GET", ARGV[8] .. userId .. ARGV[9])
if revoked == 1 then
	return { binding or false, 1, 0, runSpendRaw or false, userSpendRaw or false, 0, 0, 0, 0, tokenRevoked }
end
local rateKey = ARGV[6] .. runId
local hits = redis.call("INCR", rateKey)
if hits == 1 or redis.call("PTTL", rateKey) < 0 then
	redis.call("PEXPIRE", rateKey, ARGV[3])
end
local runSpend = tonumber(runSpendRaw) or 0
local skipConcurrency = tonumber(ARGV[13]) == 1
if skipConcurrency then
	return { binding or false, 0, hits, runSpendRaw or false, userSpendRaw or false, 0, 0, 0, 0, tokenRevoked }
end
local inFlightKey = ARGV[10] .. runId
local maxInFlight = tonumber(ARGV[12]) or 0
local currentInFlight = tonumber(redis.call("GET", inFlightKey)) or 0
if currentInFlight < 0 then
	currentInFlight = 0
end
if maxInFlight > 0 and currentInFlight >= maxInFlight then
	return { binding or false, 0, hits, runSpendRaw or false, userSpendRaw or false, 1, 0, 0, 0, tokenRevoked }
end
local pendingKey = ARGV[11] .. runId
local pending = tonumber(redis.call("GET", pendingKey)) or 0
if pending < 0 then
	pending = 0
end
local reserveMicros = tonumber(ARGV[15]) or 0
local effectiveSpend = runSpend + pending
if capMicros >= 0 then
	if effectiveSpend >= capMicros or (reserveMicros > 0 and pending > 0 and effectiveSpend + reserveMicros > capMicros) then
		return { binding or false, 0, hits, runSpendRaw or false, userSpendRaw or false, 0, 1, 0, 0, tokenRevoked }
	end
end
local reserved = 0
if capMicros >= 0 and reserveMicros > 0 then
	reserved = math.min(reserveMicros, capMicros - effectiveSpend)
	if reserved > 0 then
		redis.call("INCRBY", pendingKey, reserved)
		redis.call("PEXPIRE", pendingKey, ARGV[4])
	end
end
local nextInFlight = redis.call("INCR", inFlightKey)
if nextInFlight < 1 then
	redis.call("SET", inFlightKey, 1, "PX", ARGV[4])
else
	redis.call("PEXPIRE", inFlightKey, ARGV[4])
end
return { binding or false, 0, hits, runSpendRaw or false, userSpendRaw or false, 0, 0, reserved, 1, tokenRevoked }
`;

// Lua atomic INCRBY + EXPIRE: keeps spend counters from losing their TTL across a crash.
const INCRBY_EXPIRE_SCRIPT = `
local total = redis.call("INCRBY", KEYS[1], ARGV[1])
redis.call("EXPIRE", KEYS[1], ARGV[2])
return total
`;

// Lua finish: floors inFlight at 0, deletes <= 0 keys, and releases any pending spend hold.
const FINISH_REQUEST_SCRIPT = `
local nextInFlight = redis.call("DECR", KEYS[1])
if nextInFlight <= 0 then
	redis.call("DEL", KEYS[1])
	nextInFlight = 0
end
local release = tonumber(ARGV[1]) or 0
if release > 0 then
	local nextPending = redis.call("DECRBY", KEYS[2], release)
	if nextPending <= 0 then
		redis.call("DEL", KEYS[2])
	end
end
return nextInFlight
`;

// Lua compare-and-delete: only the turn that wrote the binding removes it,
// so a late cleanup of an old turn cannot unbind the turn that runs now.
const UNBIND_CHAT_SCRIPT = `
local value = redis.call("GET", KEYS[1])
if value and cjson.decode(value).turnId == ARGV[1] then
	return redis.call("DEL", KEYS[1])
end
return 0
`;

/** Exported Lua scripts so specs can verify atomic script contracts directly. */
export const llmSpendScripts = {
	admitRequest: ADMIT_REQUEST_SCRIPT,
	finishRequest: FINISH_REQUEST_SCRIPT,
	incrbyExpire: INCRBY_EXPIRE_SCRIPT,
	unbindChat: UNBIND_CHAT_SCRIPT,
} as const;

/** Redis keys the proxy uses; exported so specs can pin their shape. */
export const llmSpendRedisKeys = {
	run: (runId: string) => `llm:spend:run:${runId}`,
	// `dayKey` is a UTC `yyyymmdd` string; one counter per user per day.
	user: (userId: string, dayKey: string) =>
		`llm:spend:user:${userId}:${dayKey}`,
	runRate: (runId: string) => `llm:rl:run:${runId}`,
	// Set while the run token could still be alive; the proxy 401s on it.
	revokedRun: (runId: string) => `llm:revoked:run:${runId}`,
	// Requests of the run that passed admission and have no row yet.
	inFlight: (runId: string) => `llm:inflight:run:${runId}`,
	// Pre-call spend holds in USD micros for in-flight requests of the run.
	pending: (runId: string) => `llm:pending:run:${runId}`,
	// The turn the chat runs now; see `llmProxyChatBindingSchema`.
	chat: (chatId: string) => `llm:chat:${chatId}`,
};

/** The token claims `admitRequest` starts from. */
export type LlmRequestToken = {
	runId: string;
	userId: string;
	/** The chat claim of the token; null on a token minted before it existed. */
	chatId: string | null;
	/** Optional per-run spend ceiling in USD micros for atomic reservation checks. */
	capMicros?: number;
	/** Optional pre-call hold in USD micros; 0 or absent skips the hold. */
	reserveMicros?: number;
	/** True for `count_tokens` calls so they skip the concurrent in-flight cap and hold. */
	skipConcurrency?: boolean;
};

/** What the proxy reads before it forwards one request. */
export type LlmRequestAdmission = {
	/**
	 * The turn the token's chat runs now, or null. When set, the other fields
	 * belong to its run and user, and the request is billed to that turn.
	 */
	binding: LlmProxyChatBinding | null;
	/** True when the turn ended and its run token is dead. */
	revoked: boolean;
	/** True when the token's own `runId` is explicitly revoked in Redis. */
	tokenRevoked?: boolean;
	/** Requests of the run in the current one-minute window, this one included. */
	rateHits: number;
	/** Run spend so far, in USD micros. */
	runSpendMicros: number;
	/** User spend today (UTC day of `dayKey`), in USD micros. */
	userSpendMicros: number;
	/** True when the run reached `MAX_IN_FLIGHT_PER_RUN` concurrent calls. */
	concurrencyExceeded?: boolean;
	/** True when run spend plus pending holds already fills `capMicros`. */
	capReservedExceeded?: boolean;
	/** Pre-call hold reserved for this request in USD micros; release in `finishRequest`. */
	reservedMicros?: number;
	/** True when `inFlight` was incremented and must be released in `finishRequest`. */
	countedInFlight?: boolean;
};

/**
 * The counter operations the proxy needs. `LlmSpendCounters` is the Redis
 * implementation; `FakeLlmSpendCounters` fakes it in specs.
 */
export interface LlmSpendCounterStore {
	// Adds micros to the run counter and refreshes its TTL. Returns the sum.
	addRunSpend(
		runId: string,
		usdMicros: number,
		ttlSeconds: number,
	): Promise<number>;
	// Adds micros to the user's day counter. Returns the sum.
	addUserSpend(
		userId: string,
		dayKey: string,
		usdMicros: number,
	): Promise<number>;
	// Run spend so far in micros; 0 when no row exists.
	readRunSpend(runId: string): Promise<number>;
	// One round trip before a request: follows the chat binding, checks
	// revocation before rate hits, enforces concurrency and spend holds, and
	// marks the request in flight. Every counted admit needs one `finishRequest`.
	admitRequest(
		token: LlmRequestToken,
		dayKey: string,
	): Promise<LlmRequestAdmission>;
	// Ends the in-flight mark and releases any reserved spend hold of one request.
	finishRequest(runId: string, reservedMicros?: number): Promise<void>;
	// Admitted requests of the run without a row yet; 0 when none.
	readInFlight(runId: string): Promise<number>;
	// Points the chat at the turn that runs now, for `ttlSeconds`.
	bindChat(
		chatId: string,
		binding: LlmProxyChatBinding,
		ttlSeconds: number,
	): Promise<void>;
	// Removes the chat binding when it still names `turnId`.
	unbindChat(chatId: string, turnId: string): Promise<void>;
	// Kills the run's proxy token before its natural expiry: the turn ended.
	// `ttlSeconds` must cover the token's remaining life.
	revokeRun(runId: string, ttlSeconds: number): Promise<void>;
}

/** Redis implementation of the spend counters. */
@Injectable()
export class LlmSpendCounters implements LlmSpendCounterStore, OnModuleDestroy {
	private readonly redis: LlmSpendRedisClient;

	constructor(
		@Optional()
		@Inject(LLM_SPEND_REDIS_CLIENT)
		redis?: LlmSpendRedisClient,
	) {
		this.redis =
			redis ??
			new Redis(
				createRedisConnectionOptions(env.REDIS_URL, {
					commandTimeout: 8_000,
					lazyConnect: true,
					maxRetriesPerRequest: 2,
				}),
			);
	}

	async onModuleDestroy() {
		await this.redis.quit();
	}

	async addRunSpend(
		runId: string,
		usdMicros: number,
		ttlSeconds: number,
	): Promise<number> {
		const key = llmSpendRedisKeys.run(runId);
		const total = await this.redis.eval(
			INCRBY_EXPIRE_SCRIPT,
			1,
			key,
			String(usdMicros),
			String(ttlSeconds),
		);
		return z.number().parse(total);
	}

	async addUserSpend(
		userId: string,
		dayKey: string,
		usdMicros: number,
	): Promise<number> {
		const key = llmSpendRedisKeys.user(userId, dayKey);
		const total = await this.redis.eval(
			INCRBY_EXPIRE_SCRIPT,
			1,
			key,
			String(usdMicros),
			String(USER_SPEND_TTL_SECONDS),
		);
		return z.number().parse(total);
	}

	async readRunSpend(runId: string): Promise<number> {
		return this.readNumber(llmSpendRedisKeys.run(runId));
	}

	async admitRequest(
		token: LlmRequestToken,
		dayKey: string,
	): Promise<LlmRequestAdmission> {
		// The user id sits in the middle of the user key: the script joins the
		// part before it, the user id, and the part after it.
		const [userKeyHead, userKeyTail] = llmSpendRedisKeys
			.user(USER_ID_MARK, dayKey)
			.split(USER_ID_MARK);
		// One script, one round trip: Redis runs in another region than the
		// API, so each serial call costs one more network round trip.
		const reply = await this.redis.eval(
			ADMIT_REQUEST_SCRIPT,
			1,
			// A token without a chat reads a key that is never written.
			llmSpendRedisKeys.chat(token.chatId ?? "none"),
			token.runId,
			token.userId,
			String(RUN_RATE_WINDOW_MS),
			String(IN_FLIGHT_TTL_MS),
			llmSpendRedisKeys.revokedRun(""),
			llmSpendRedisKeys.runRate(""),
			llmSpendRedisKeys.run(""),
			userKeyHead ?? "",
			userKeyTail ?? "",
			llmSpendRedisKeys.inFlight(""),
			llmSpendRedisKeys.pending(""),
			String(MAX_IN_FLIGHT_PER_RUN),
			token.skipConcurrency ? "1" : "0",
			token.capMicros === undefined ? "-1" : String(token.capMicros),
			String(token.reserveMicros ?? 0),
		);
		const [
			binding,
			revoked,
			rateHits,
			runSpend,
			userSpend,
			concurrencyExceeded,
			capReservedExceeded,
			reservedMicros,
			countedInFlight,
			tokenRevoked,
		] = admitReplySchema.parse(reply);
		return {
			binding:
				binding === null
					? null
					: llmProxyChatBindingSchema.parse(JSON.parse(binding)),
			capReservedExceeded: capReservedExceeded === 1,
			concurrencyExceeded: concurrencyExceeded === 1,
			countedInFlight: countedInFlight === 1,
			rateHits,
			reservedMicros,
			revoked: revoked === 1,
			runSpendMicros: runSpend === null ? 0 : Number(runSpend),
			tokenRevoked: tokenRevoked === 1,
			userSpendMicros: userSpend === null ? 0 : Number(userSpend),
		};
	}

	async finishRequest(runId: string, reservedMicros = 0): Promise<void> {
		await this.redis.eval(
			FINISH_REQUEST_SCRIPT,
			2,
			llmSpendRedisKeys.inFlight(runId),
			llmSpendRedisKeys.pending(runId),
			String(Math.max(0, Math.trunc(reservedMicros))),
		);
	}

	async readInFlight(runId: string): Promise<number> {
		return this.readNumber(llmSpendRedisKeys.inFlight(runId));
	}

	async bindChat(
		chatId: string,
		binding: LlmProxyChatBinding,
		ttlSeconds: number,
	): Promise<void> {
		await this.redis.set(
			llmSpendRedisKeys.chat(chatId),
			JSON.stringify(binding),
			"EX",
			ttlSeconds,
		);
	}

	async unbindChat(chatId: string, turnId: string): Promise<void> {
		await this.redis.eval(
			UNBIND_CHAT_SCRIPT,
			1,
			llmSpendRedisKeys.chat(chatId),
			turnId,
		);
	}

	async revokeRun(runId: string, ttlSeconds: number): Promise<void> {
		// The value carries nothing; the key's existence is the revocation.
		await this.redis.set(
			llmSpendRedisKeys.revokedRun(runId),
			"1",
			"EX",
			ttlSeconds,
		);
	}

	// A missing key reads as 0; the stored value is a decimal string.
	private async readNumber(key: string): Promise<number> {
		const value = await this.redis.get(key);
		return value === null ? 0 : Number(value);
	}
}
