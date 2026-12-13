import { describe, expect, it } from "vitest";

import {
	RedisTurnEventReader,
	RedisTurnEventWriter,
	type TurnEventsReadClient,
	type TurnEventsWriteChain,
	type TurnEventsWriteClient,
	turnEventsKey,
} from "./redis-turn-events";

/** A `multi()` fake that records each XADD and EXPIRE in call order. */
function fakeMulti() {
	const appended: {
		key: string;
		maxlen: string;
		approx: string;
		limit: string;
		event: string;
	}[] = [];
	const expired: string[] = [];
	const redis: TurnEventsWriteClient = {
		multi: () => {
			const pending: (() => void)[] = [];
			const chain: TurnEventsWriteChain = {
				exec: async () => {
					for (const step of pending) step();
					return [];
				},
				expire: (key) => {
					pending.push(() => expired.push(key));
					return chain;
				},
				xadd: (key, maxlen, approx, limit, _id, _field, event) => {
					pending.push(() =>
						appended.push({ approx, event, key, limit, maxlen }),
					);
					return chain;
				},
			};
			return chain;
		},
	};
	return { appended, expired, redis };
}

describe("RedisTurnEventWriter", () => {
	it("stamps ids in write order and appends with MAXLEN ~ 2000", async () => {
		const { appended, expired, redis } = fakeMulti();
		const writer = new RedisTurnEventWriter(redis, () => 1_000);

		await writer.write("turn-1", {
			data: { phase: "running" },
			type: "status",
		});
		await writer.write("turn-1", {
			data: { status: "succeeded" },
			type: "done",
		});
		await writer.close();

		expect(appended.map((entry) => JSON.parse(entry.event))).toEqual([
			{ at: 1_000, data: { phase: "running" }, id: "1", type: "status" },
			{ at: 1_000, data: { status: "succeeded" }, id: "2", type: "done" },
		]);
		expect(appended[0]).toMatchObject({
			approx: "~",
			key: turnEventsKey("turn-1"),
			limit: "2000",
			maxlen: "MAXLEN",
		});
		expect(expired).toEqual([turnEventsKey("turn-1"), turnEventsKey("turn-1")]);
	});

	it("continues the ids after the entries a dead writer left", async () => {
		const { appended, redis } = fakeMulti();
		const writer = new RedisTurnEventWriter(redis, () => 1_000, 7);

		await writer.write("turn-1", { data: { status: "failed" }, type: "done" });
		await writer.close();

		expect(JSON.parse(appended[0]?.event ?? "{}").id).toBe("8");
	});

	it("drops a write after close", async () => {
		const { appended, redis } = fakeMulti();
		const writer = new RedisTurnEventWriter(redis);
		await writer.close();

		await writer.write("turn-1", { data: { status: "failed" }, type: "done" });

		expect(appended).toHaveLength(0);
	});

	it("drops non-terminal writes past the 500-entry queue cap but still writes done", async () => {
		let releaseFirst: (() => void) | undefined;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const appendedJson: string[] = [];
		let firstCall = true;
		const redis: TurnEventsWriteClient = {
			multi: () => {
				let eventJson = "";
				const chain: TurnEventsWriteChain = {
					exec: async () => {
						if (firstCall) {
							firstCall = false;
							await firstGate;
						}
						appendedJson.push(eventJson);
						return [];
					},
					expire: () => chain,
					xadd: (_key, _maxlen, _approx, _limit, _id, _field, event) => {
						eventJson = event;
						return chain;
					},
				};
				return chain;
			},
		};
		const writer = new RedisTurnEventWriter(redis, () => 1_000);

		for (let i = 0; i < 510; i += 1) {
			await writer.write("turn-1", {
				data: { phase: "running" },
				type: "status",
			});
		}
		await writer.write("turn-1", {
			data: { status: "succeeded" },
			type: "done",
		});
		releaseFirst?.();
		await writer.close();

		// 500 queued status writes + 1 terminal done write; the extra 10 dropped.
		expect(appendedJson).toHaveLength(501);
		expect(appendedJson.at(-1)).toContain('"type":"done"');
	});
});

/** A read client that answers each XREAD with the next scripted batch. */
function fakeReadClient(batches: [string, string[]][][]): TurnEventsReadClient {
	return {
		disconnect: () => undefined,
		xread: async () => {
			const rows = batches.shift();
			return rows === undefined ? null : [["key", rows]];
		},
	};
}

const statusEvent = JSON.stringify({
	at: 1,
	data: { phase: "running" },
	id: "1",
	type: "status",
});
const doneEvent = JSON.stringify({
	at: 2,
	data: { status: "succeeded" },
	id: "2",
	type: "done",
});

describe("RedisTurnEventReader", () => {
	it("replays the events, skips a bad entry, and ends at done", async () => {
		const reader = new RedisTurnEventReader(() =>
			fakeReadClient([
				[
					["1-0", ["event", statusEvent]],
					["2-0", ["event", "not json"]],
				],
				[["3-0", ["event", doneEvent]]],
			]),
		);

		const types: string[] = [];
		for await (const event of reader.read(
			"turn-1",
			new AbortController().signal,
		)) {
			types.push(event.type);
		}

		expect(types).toEqual(["status", "done"]);
	});

	it("goes on from the same cursor on a new client after a command timeout", async () => {
		const cursors: string[] = [];
		const timingOut: TurnEventsReadClient = {
			disconnect: () => undefined,
			xread: async (_count, _entries, _block, _ms, _streams, _key, id) => {
				cursors.push(id);
				if (id === "0") {
					return [["key", [["1-0", ["event", statusEvent]]]]];
				}
				throw new Error("Command timed out");
			},
		};
		const clients = [
			timingOut,
			{
				disconnect: () => undefined,
				xread: async (
					_count: "COUNT",
					_entries: number,
					_block: "BLOCK",
					_ms: number,
					_streams: "STREAMS",
					_key: string,
					id: string,
				): ReturnType<TurnEventsReadClient["xread"]> => {
					cursors.push(id);
					return [["key", [["2-0", ["event", doneEvent]]]]];
				},
			},
		];
		const reader = new RedisTurnEventReader(() => {
			const next = clients.shift();
			if (next === undefined) {
				throw new Error("no more clients");
			}
			return next;
		});

		const types: string[] = [];
		for await (const event of reader.read(
			"turn-1",
			new AbortController().signal,
		)) {
			types.push(event.type);
		}

		expect(types).toEqual(["status", "done"]);
		expect(cursors).toEqual(["0", "1-0", "1-0"]);
	});

	it("ends at once when the signal is aborted", async () => {
		const reader = new RedisTurnEventReader(() =>
			fakeReadClient([[["1-0", ["event", statusEvent]]]]),
		);
		const controller = new AbortController();
		controller.abort();

		const types: string[] = [];
		for await (const event of reader.read("turn-1", controller.signal)) {
			types.push(event.type);
		}

		expect(types).toEqual([]);
	});

	it.each([
		{
			expected: "1700000000000-5",
			fromCursor: "1700000000000-5",
			label: "valid stream id",
		},
		{ expected: "0", fromCursor: "$", label: "invalid $ cursor" },
		{ expected: "0", fromCursor: "not-a-cursor", label: "malformed cursor" },
	])("starts xread at $expected for $label", async ({
		expected,
		fromCursor,
	}) => {
		const cursors: string[] = [];
		const reader = new RedisTurnEventReader(() => ({
			disconnect: () => undefined,
			xread: async (_count, _entries, _block, _ms, _streams, _key, id) => {
				cursors.push(id);
				return [["key", [["1700000000001-0", ["event", doneEvent]]]]];
			},
		}));

		const types: string[] = [];
		for await (const event of reader.read(
			"turn-1",
			new AbortController().signal,
			fromCursor,
		)) {
			types.push(event.type);
		}

		expect(cursors).toEqual([expected]);
		expect(types).toEqual(["done"]);
	});
});
