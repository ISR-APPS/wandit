import { describe, expect, it, vi } from "vitest";

import {
	LLM_PRECALL_RESERVE_MICROS,
	LlmSpendCounters,
	llmSpendRedisKeys,
	llmSpendScripts,
	MAX_IN_FLIGHT_PER_RUN,
} from "./llm-spend-counters";

type StoredEntry = {
	value: string;
	ttlMs: number | null;
};

/**
 * In-memory Redis harness that executes the exact `LlmSpendCounters` Lua
 * scripts' command semantics and rejects raw non-atomic `decr`/`incrby` calls.
 */
function createScriptRedisHarness() {
	const store = new Map<string, StoredEntry>();
	const calls: { kind: string; keys: string[]; args: string[] }[] = [];

	const getNum = (key: string): number => {
		const raw = store.get(key)?.value;
		return raw === undefined ? 0 : Number(raw);
	};

	const setVal = (key: string, value: string, ttlMs: number | null) => {
		store.set(key, { ttlMs, value });
	};

	const evalScript = async (
		script: string,
		numKeys: number,
		...rest: (string | number | Buffer)[]
	): Promise<unknown> => {
		const strings = rest.map((part) => String(part));
		const keys = strings.slice(0, numKeys);
		const argv = strings.slice(numKeys);

		if (script === llmSpendScripts.incrbyExpire) {
			calls.push({ args: argv, keys, kind: "incrbyExpire" });
			const key = keys[0] ?? "";
			const next = getNum(key) + Number(argv[0] ?? "0");
			const ttlSec = Number(argv[1] ?? "0");
			setVal(key, String(next), ttlSec * 1000);
			return next;
		}

		if (script === llmSpendScripts.finishRequest) {
			calls.push({ args: argv, keys, kind: "finishRequest" });
			const inFlightKey = keys[0] ?? "";
			const pendingKey = keys[1] ?? "";
			let nextInFlight = getNum(inFlightKey) - 1;
			if (nextInFlight <= 0) {
				store.delete(inFlightKey);
				nextInFlight = 0;
			} else {
				const existing = store.get(inFlightKey);
				setVal(inFlightKey, String(nextInFlight), existing?.ttlMs ?? null);
			}
			const release = Number(argv[0] ?? "0");
			if (release > 0) {
				const nextPending = getNum(pendingKey) - release;
				if (nextPending <= 0) {
					store.delete(pendingKey);
				} else {
					const existing = store.get(pendingKey);
					setVal(pendingKey, String(nextPending), existing?.ttlMs ?? null);
				}
			}
			return nextInFlight;
		}

		if (script === llmSpendScripts.admitRequest) {
			calls.push({ args: argv, keys, kind: "admitRequest" });
			const chatKey = keys[0] ?? "";
			const tokenRunId = argv[0] ?? "";
			let runId = tokenRunId;
			let userId = argv[1] ?? "";
			const rateWindowMs = Number(argv[2] ?? "0");
			const inFlightTtlMs = Number(argv[3] ?? "0");
			const revokedPrefix = argv[4] ?? "";
			const ratePrefix = argv[5] ?? "";
			const runSpendPrefix = argv[6] ?? "";
			const userHead = argv[7] ?? "";
			const userTail = argv[8] ?? "";
			const inFlightPrefix = argv[9] ?? "";
			const pendingPrefix = argv[10] ?? "";
			const maxInFlight = Number(argv[11] ?? "0");
			const skipConcurrency = Number(argv[12] ?? "0") === 1;
			let capMicros = Number(argv[13] ?? "-1");
			const reserveMicros = Number(argv[14] ?? "0");

			const bindingRaw = store.get(chatKey)?.value ?? null;
			if (bindingRaw !== null) {
				const parsed: { runId: string; userId: string; capUsd?: number } =
					JSON.parse(bindingRaw);
				runId = parsed.runId;
				userId = parsed.userId;
				if (capMicros >= 0 && parsed.capUsd !== undefined) {
					capMicros = Math.round(parsed.capUsd * 1_000_000);
				}
			}

			const revoked = store.has(`${revokedPrefix}${runId}`) ? 1 : 0;
			const tokenRevoked =
				runId === tokenRunId
					? revoked
					: store.has(`${revokedPrefix}${tokenRunId}`)
						? 1
						: 0;
			const runSpendRaw = store.get(`${runSpendPrefix}${runId}`)?.value ?? null;
			const userSpendRaw =
				store.get(`${userHead}${userId}${userTail}`)?.value ?? null;

			if (revoked === 1) {
				return [
					bindingRaw,
					1,
					0,
					runSpendRaw,
					userSpendRaw,
					0,
					0,
					0,
					0,
					tokenRevoked,
				];
			}

			const rateKey = `${ratePrefix}${runId}`;
			const hits = getNum(rateKey) + 1;
			const prevRateTtl = store.get(rateKey)?.ttlMs ?? -1;
			setVal(
				rateKey,
				String(hits),
				hits === 1 || prevRateTtl < 0 ? rateWindowMs : prevRateTtl,
			);

			if (skipConcurrency) {
				return [
					bindingRaw,
					0,
					hits,
					runSpendRaw,
					userSpendRaw,
					0,
					0,
					0,
					0,
					tokenRevoked,
				];
			}

			const inFlightKey = `${inFlightPrefix}${runId}`;
			const currentInFlight = Math.max(0, getNum(inFlightKey));
			if (maxInFlight > 0 && currentInFlight >= maxInFlight) {
				return [
					bindingRaw,
					0,
					hits,
					runSpendRaw,
					userSpendRaw,
					1,
					0,
					0,
					0,
					tokenRevoked,
				];
			}

			const pendingKey = `${pendingPrefix}${runId}`;
			const pending = Math.max(0, getNum(pendingKey));
			const runSpend = runSpendRaw === null ? 0 : Number(runSpendRaw);
			const effectiveSpend = runSpend + pending;
			if (capMicros >= 0) {
				if (
					effectiveSpend >= capMicros ||
					(reserveMicros > 0 &&
						pending > 0 &&
						effectiveSpend + reserveMicros > capMicros)
				) {
					return [
						bindingRaw,
						0,
						hits,
						runSpendRaw,
						userSpendRaw,
						0,
						1,
						0,
						0,
						tokenRevoked,
					];
				}
			}

			let reserved = 0;
			if (capMicros >= 0 && reserveMicros > 0) {
				reserved = Math.min(reserveMicros, capMicros - effectiveSpend);
				if (reserved > 0) {
					setVal(pendingKey, String(pending + reserved), inFlightTtlMs);
				}
			}

			const nextInFlight = Math.max(1, getNum(inFlightKey) + 1);
			setVal(inFlightKey, String(nextInFlight), inFlightTtlMs);
			return [
				bindingRaw,
				0,
				hits,
				runSpendRaw,
				userSpendRaw,
				0,
				0,
				reserved,
				1,
				tokenRevoked,
			];
		}

		throw new Error(`Unexpected script: ${script}`);
	};

	// Bare vi.fn()s satisfy ioredis generic overload signatures without a cast.
	const evalFn = vi.fn().mockImplementation(evalScript);
	const getFn = vi
		.fn()
		.mockImplementation(async (key: string) => store.get(key)?.value ?? null);
	const quitFn = vi.fn().mockImplementation(async () => "OK");
	const setFn = vi
		.fn()
		.mockImplementation(
			async (
				key: string,
				value: string,
				_mode?: string,
				ttlSeconds?: number,
			) => {
				setVal(key, value, ttlSeconds === undefined ? null : ttlSeconds * 1000);
				return "OK";
			},
		);
	const client = {
		eval: evalFn,
		get: getFn,
		quit: quitFn,
		set: setFn,
	};

	return {
		calls,
		counters: new LlmSpendCounters(client),
		store,
	};
}

describe("LlmSpendCounters", () => {
	it("checks revocation before incrementing rate hits in Lua and does not touch rate or inFlight", async () => {
		// Verify the actual Lua script places the revoked return before rate INCR.
		const revokeReturnIndex = llmSpendScripts.admitRequest.indexOf(
			"if revoked == 1 then",
		);
		const rateIncrIndex = llmSpendScripts.admitRequest.indexOf(
			'redis.call("INCR", rateKey)',
		);
		expect(revokeReturnIndex).toBeGreaterThan(-1);
		expect(rateIncrIndex).toBeGreaterThan(revokeReturnIndex);

		const { counters, store } = createScriptRedisHarness();
		await counters.revokeRun("run_revoked", 3600);

		const admission = await counters.admitRequest(
			{ chatId: null, runId: "run_revoked", userId: "user_1" },
			"20261213",
		);

		expect(admission.revoked).toBe(true);
		expect(admission.rateHits).toBe(0);
		expect(admission.countedInFlight).toBe(false);
		expect(store.has(llmSpendRedisKeys.runRate("run_revoked"))).toBe(false);
		expect(store.has(llmSpendRedisKeys.inFlight("run_revoked"))).toBe(false);
	});

	it("enforces MAX_IN_FLIGHT_PER_RUN while allowing count_tokens with skipConcurrency", async () => {
		const { counters } = createScriptRedisHarness();
		const token = { chatId: null, runId: "run_burst", userId: "user_1" };

		for (let i = 0; i < MAX_IN_FLIGHT_PER_RUN; i++) {
			const admitted = await counters.admitRequest(token, "20261213");
			expect(admitted.concurrencyExceeded).toBe(false);
			expect(admitted.countedInFlight).toBe(true);
		}
		expect(await counters.readInFlight("run_burst")).toBe(
			MAX_IN_FLIGHT_PER_RUN,
		);

		const blocked = await counters.admitRequest(token, "20261213");
		expect(blocked.concurrencyExceeded).toBe(true);
		expect(blocked.countedInFlight).toBe(false);
		expect(await counters.readInFlight("run_burst")).toBe(
			MAX_IN_FLIGHT_PER_RUN,
		);

		// count_tokens passes skipConcurrency so it is never blocked by streaming slots.
		const countTokens = await counters.admitRequest(
			{ ...token, skipConcurrency: true },
			"20261213",
		);
		expect(countTokens.concurrencyExceeded).toBe(false);
		expect(countTokens.countedInFlight).toBe(false);
		expect(await counters.readInFlight("run_burst")).toBe(
			MAX_IN_FLIGHT_PER_RUN,
		);
	});

	it("floors inFlight at 0 and deletes the key on finishRequest to prevent negative values", async () => {
		// Verify the actual Lua finish script floors <= 0 and deletes the key.
		expect(llmSpendScripts.finishRequest).toContain(
			"if nextInFlight <= 0 then",
		);
		expect(llmSpendScripts.finishRequest).toContain(
			'redis.call("DEL", KEYS[1])',
		);

		const { counters, store } = createScriptRedisHarness();
		// Simulates finishRequest arriving after TTL expiry or restart when key is absent.
		await counters.finishRequest("run_expired", LLM_PRECALL_RESERVE_MICROS);

		expect(await counters.readInFlight("run_expired")).toBe(0);
		expect(store.has(llmSpendRedisKeys.inFlight("run_expired"))).toBe(false);
		expect(store.has(llmSpendRedisKeys.pending("run_expired"))).toBe(false);
	});

	it("reserves pre-call spend holds against capMicros and releases them on finishRequest", async () => {
		const { counters, store } = createScriptRedisHarness();
		const token = {
			capMicros: 100_000,
			chatId: null,
			reserveMicros: 50_000,
			runId: "run_cap",
			userId: "user_1",
		};

		const first = await counters.admitRequest(token, "20261213");
		const second = await counters.admitRequest(token, "20261213");
		const third = await counters.admitRequest(token, "20261213");

		expect(first).toMatchObject({
			capReservedExceeded: false,
			countedInFlight: true,
			reservedMicros: 50_000,
		});
		expect(second).toMatchObject({
			capReservedExceeded: false,
			countedInFlight: true,
			reservedMicros: 50_000,
		});
		// Two 50k holds fill the 100k cap, blocking a third parallel burst before either finishes.
		expect(third).toMatchObject({
			capReservedExceeded: true,
			countedInFlight: false,
			reservedMicros: 0,
		});
		expect(store.get(llmSpendRedisKeys.pending("run_cap"))?.value).toBe(
			"100000",
		);

		// First call settles with actual cost 20k and releases its 50k hold.
		await counters.addRunSpend("run_cap", 20_000, 3600);
		await counters.finishRequest("run_cap", first.reservedMicros);
		expect(store.get(llmSpendRedisKeys.pending("run_cap"))?.value).toBe(
			"50000",
		);

		// Second call finishes with actual cost 20k and releases the last 50k hold.
		await counters.addRunSpend("run_cap", 20_000, 3600);
		await counters.finishRequest("run_cap", second.reservedMicros);
		expect(store.has(llmSpendRedisKeys.pending("run_cap"))).toBe(false);

		// Remaining cap is 60k, so a new call is admitted again.
		const fourth = await counters.admitRequest(token, "20261213");
		expect(fourth.capReservedExceeded).toBe(false);
		expect(fourth.reservedMicros).toBe(50_000);
	});

	it("updates run and user spend with atomic Lua INCRBY + EXPIRE", async () => {
		expect(llmSpendScripts.incrbyExpire).toContain(
			'redis.call("INCRBY", KEYS[1], ARGV[1])',
		);
		expect(llmSpendScripts.incrbyExpire).toContain(
			'redis.call("EXPIRE", KEYS[1], ARGV[2])',
		);

		const { calls, counters, store } = createScriptRedisHarness();
		expect(await counters.addRunSpend("run_1", 12_345, 3600)).toBe(12_345);
		expect(await counters.addUserSpend("user_1", "20261213", 12_345)).toBe(
			12_345,
		);

		expect(calls.map((call) => call.kind)).toEqual([
			"incrbyExpire",
			"incrbyExpire",
		]);
		expect(store.get(llmSpendRedisKeys.run("run_1"))).toEqual({
			ttlMs: 3_600_000,
			value: "12345",
		});
	});
});
