/**
 * The turn event stream of a host-run turn, on a Redis Stream (D20 option
 * B, for the `host` runner only). The harness host writes it through
 * `RedisTurnEventWriter`; the API relay reads it through
 * `RedisTurnEventReader` when the turn row names `runner = host`. A
 * Trigger-run turn keeps the Trigger.dev stream `ui`.
 */
import { Injectable, Logger, Optional } from "@nestjs/common";
import { type TurnStreamEvent, turnStreamEventSchema } from "@wandit/contracts";
import { env } from "@wandit/env/server";
import Redis from "ioredis";

import { createRedisConnectionOptions } from "../../../../infrastructure/redis/redis-connection";
import type {
	TurnEventReader,
	TurnEventWriter,
	TurnStreamEventInput,
} from "../../domain/ports/turn-events";

// 1 h after the last append, so the Redis memory and RDB dump stay small.
// A live turn appends a status heartbeat at least every 30 s. So only the
// stream of a finished turn expires. After the end, only a reopen soon
// after a cut replays it. A reload shows the turn from the message rows.
// LIMIT: a reopen more than 1 h after the end finds no stream. The relay
// then ends it from the row after a 60 s idle read. Upgrade: when the key
// does not exist, the relay reads the row at once.
const STREAM_TTL_SECONDS = 60 * 60;
// The field of each stream entry; the value is one event as JSON.
const EVENT_FIELD = "event";
// Approximate entry cap on each turn event stream. A full build turn writes
// 15,000 to 30,000 events, and the key expires 1 h after the last append.
// An entry uses about 300 bytes in Redis, so a full stream holds about 15 MB.
// LIMIT: a turn past 50,000 events loses its oldest entries, so a reopen
// replays from the middle and the browser chunk-count skip can fail.
// Upgrade: resume the browser from a stream cursor, not a chunk count.
const STREAM_MAX_LEN = "50000";
// Most events that one MULTI appends. One round trip carries the whole batch,
// so a fast model burst does not wait one round trip per event.
const MAX_BATCH_EVENTS = 500;
// Queued events at which `write` waits for the queue to drain. The harness
// stream loop then slows down, and no event is dropped.
const MAX_QUEUED_EVENTS = 5_000;
// Valid Redis Stream cursor (`<ms>-<seq>` or `<ms>`). Rejects `$` and invalid input.
const STREAM_CURSOR_PATTERN = /^\d+(?:-\d+)?$/;
// 5 s per blocking read: the reader checks its abort signal between reads.
const READ_BLOCK_MS = 5_000;
// 500 entries per XREAD. A long turn replays in pages, so one reopen never
// holds the whole stream in memory.
const READ_BATCH_SIZE = 500;
// 60 s without an event ends one read, the same as the Trigger reader; the
// relay then checks the row and opens a new read.
const READ_IDLE_LIMIT_MS = 60_000;
// The ioredis error message when `commandTimeout` passes without a reply.
const COMMAND_TIMEOUT = "Command timed out";

/** Redis key of one turn's event stream. */
export function turnEventsKey(turnId: string): string {
	return `builder:turn:${turnId}:events`;
}

/** The pipeline calls of one append; the spec passes a fake. */
export type TurnEventsWriteChain = {
	xadd(
		key: string,
		maxlen: "MAXLEN",
		approx: "~",
		limit: string,
		id: "*",
		field: string,
		value: string,
	): TurnEventsWriteChain;
	expire(key: string, seconds: number): TurnEventsWriteChain;
	exec(): Promise<unknown>;
};

/** The client calls the writer makes; an ioredis client fits it. */
export type TurnEventsWriteClient = { multi(): TurnEventsWriteChain };

/** One queued append: the stream key, the turn id for logs, and the event as JSON. */
type QueuedTurnEvent = { key: string; turnId: string; eventJson: string };

/**
 * `TurnEventWriter` of the harness host. The host makes one writer for each
 * turn run, and recovery makes one for each append. `write` stamps `id`
 * (1-based write order) and `at`, then queues the event. One drain loop
 * appends the queue in batches of up to 500 events per MULTI, in write
 * order. At 5,000 queued events `write` waits for the drain, so a burst
 * slows the caller and never drops an event. `close` waits for the queue.
 */
export class RedisTurnEventWriter implements TurnEventWriter {
	private readonly logger = new Logger(RedisTurnEventWriter.name);
	private sequence: number;
	private queue: QueuedTurnEvent[] = [];
	// The running drain loop. A resolved promise when no drain runs.
	private drain: Promise<void> = Promise.resolve();
	private isDraining = false;
	private isClosed = false;

	constructor(
		private readonly redis: TurnEventsWriteClient,
		private readonly now: () => number = Date.now,
		/**
		 * Entries already in the stream. The host recovery appends after a
		 * dead writer; the relay skips a replay up to its last id, so ids
		 * must keep growing.
		 */
		sequenceStart = 0,
	) {
		this.sequence = sequenceStart;
	}

	async write(turnId: string, event: TurnStreamEventInput): Promise<void> {
		if (this.isClosed) {
			this.logger.warn(`Dropping ${event.type} for turn ${turnId}: closed`);
			return;
		}
		this.sequence += 1;
		const stamped: TurnStreamEvent = {
			...event,
			at: this.now(),
			id: String(this.sequence),
		};
		this.queue.push({
			key: turnEventsKey(turnId),
			turnId,
			eventJson: JSON.stringify(stamped),
		});
		if (!this.isDraining) {
			this.isDraining = true;
			this.drain = this.drainQueue();
		}
		// Backpressure: a dropped part breaks the AI SDK stream in the browser,
		// so the caller waits for Redis instead.
		if (this.queue.length >= MAX_QUEUED_EVENTS) {
			await this.drain;
		}
	}

	/** Waits until every queued append reached Redis. */
	async close(): Promise<void> {
		this.isClosed = true;
		await this.drain;
	}

	// Appends the queue in batches until it is empty. A write during a batch
	// joins the next batch, so the stream keeps the write order.
	private async drainQueue(): Promise<void> {
		try {
			while (this.queue.length > 0) {
				await this.appendBatch(this.queue.splice(0, MAX_BATCH_EVENTS));
			}
		} finally {
			this.isDraining = false;
		}
	}

	// Never rejects: nobody awaits the drain between writes, so a rejection
	// would be unhandled and stop the host process.
	private async appendBatch(batch: QueuedTurnEvent[]): Promise<void> {
		try {
			const chain = this.redis.multi();
			const keys = new Set<string>();
			for (const entry of batch) {
				chain.xadd(
					entry.key,
					"MAXLEN",
					"~",
					STREAM_MAX_LEN,
					"*",
					EVENT_FIELD,
					entry.eventJson,
				);
				keys.add(entry.key);
			}
			for (const key of keys) {
				chain.expire(key, STREAM_TTL_SECONDS);
			}
			await chain.exec();
		} catch (error) {
			// A lost batch is a gap in the browser stream, not a lost turn:
			// the row and the message row keep the truth.
			const turnIds = [...new Set(batch.map((entry) => entry.turnId))];
			this.logger.warn(
				`Turn event append failed for ${batch.length} events of turns ${turnIds.join(", ")}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
}

/** The calls one read makes; an ioredis client fits it, the spec fakes it. */
export type TurnEventsReadClient = {
	xread(
		count: "COUNT",
		entries: number,
		block: "BLOCK",
		milliseconds: number,
		streams: "STREAMS",
		key: string,
		id: string,
	): Promise<[key: string, items: [id: string, fields: string[]][]][] | null>;
	disconnect(): void;
};

/** A Redis client for one blocking read: it holds its connection. */
function createReadClient(): TurnEventsReadClient {
	return new Redis(
		createRedisConnectionOptions(env.REDIS_URL, {
			commandTimeout: READ_BLOCK_MS + 5_000,
			maxRetriesPerRequest: 2,
		}),
	);
}

/**
 * `TurnEventReader` for host-run turns; the id is the turn id. It replays
 * from `fromCursor` (or `"0"` when absent or invalid), then follows live.
 * It ends after 60 s without an event, after a `done` event, or on abort.
 */
@Injectable()
export class RedisTurnEventReader implements TurnEventReader {
	private readonly logger = new Logger(RedisTurnEventReader.name);

	constructor(
		@Optional()
		private readonly createClient: () => TurnEventsReadClient = createReadClient,
	) {}

	async *read(
		turnId: string,
		signal: AbortSignal,
		/** Optional Redis Stream cursor (`<ms>-<seq>`) to resume after; falls back to `"0"` when invalid. */
		fromCursor?: string,
	): AsyncIterable<TurnStreamEvent> {
		let client = this.createClient();
		let cursor =
			fromCursor !== undefined && STREAM_CURSOR_PATTERN.test(fromCursor)
				? fromCursor
				: "0";
		let idleSince = Date.now();
		try {
			while (!signal.aborted && Date.now() - idleSince < READ_IDLE_LIMIT_MS) {
				let reply: Awaited<ReturnType<TurnEventsReadClient["xread"]>>;
				try {
					reply = await client.xread(
						"COUNT",
						READ_BATCH_SIZE,
						"BLOCK",
						READ_BLOCK_MS,
						"STREAMS",
						turnEventsKey(turnId),
						cursor,
					);
				} catch (error) {
					// Local Redis 8.8 ended a 5 s BLOCK after 30 s and more, so the
					// client timeout fired. The read goes on from the same cursor.
					if (!(error instanceof Error && error.message === COMMAND_TIMEOUT)) {
						throw error;
					}
					client.disconnect();
					client = this.createClient();
					continue;
				}
				const rows = reply?.[0]?.[1] ?? [];
				for (const [id, fields] of rows) {
					cursor = id;
					idleSince = Date.now();
					const event = this.parse(turnId, fields);
					if (event === null) {
						continue;
					}
					yield event;
					if (event.type === "done") {
						return;
					}
				}
			}
		} finally {
			client.disconnect();
		}
	}

	// One bad entry is skipped with a warn; it must not end the relay.
	private parse(turnId: string, fields: string[]): TurnStreamEvent | null {
		const index = fields.indexOf(EVENT_FIELD);
		const payload = index >= 0 ? fields[index + 1] : undefined;
		let json: unknown;
		try {
			json = payload === undefined ? undefined : JSON.parse(payload);
		} catch {
			// Not JSON: the schema parse below refuses it and logs the drop.
			json = undefined;
		}
		const parsed = turnStreamEventSchema.safeParse(json);
		if (!parsed.success) {
			this.logger.warn(`Dropping a malformed turn event of turn ${turnId}`);
			return null;
		}
		return parsed.data;
	}
}
