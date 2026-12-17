/**
 * Relays a builder turn's `ui` stream to the browser as SSE.
 * A Trigger-run turn writes D20 envelope events on the Trigger stream; a
 * host-run turn (`runner = host`) writes them on a Redis Stream. This
 * service reads the store the row names, and unwraps the events into the
 * plain AI SDK chunks `useChat` + `DefaultChatTransport` parse — one
 * `data:` frame each, `[DONE]` to end.
 * Same socket handling as `chat-stream-relay.service.ts` (hijack,
 * heartbeat every 15 s, `drain` backpressure). The reader replays from
 * the start, so the relay dedupes on the last written event id.
 */
import type { ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
	builderTurnSpecSchema,
	type CreateTurnResponse,
	type TurnDataPart,
	type TurnDoneData,
	type TurnErrorData,
	type TurnStreamPartEvent,
} from "@wandit/contracts";
import { allowedCorsWebOrigin } from "@wandit/env/cors-origins";
import { env } from "@wandit/env/server";
import type { FastifyReply, FastifyRequest } from "fastify";

import { publicAiPart } from "../../../../infrastructure/http/public-ai-response";
import {
	HOST_TURN_EVENT_READER,
	TURN_EVENT_READER,
	type TurnEventReader,
} from "../../domain/ports/turn-events";
import {
	CHAT_ACTIVE_TURN_STATUSES,
	isTerminalStatus,
} from "../../domain/turn-queue";
import {
	type BuilderTurnRow,
	BuilderTurnsRepository,
} from "../../infrastructure/persistence/builder-turns.repository";
import {
	RATE_LIMIT_STORE,
	type RateLimitStore,
	rateLimitKey,
	TURN_STREAM_BUCKET,
} from "../../presentation/http/guards/redis-rate-limit.guard";

// Same cadence as the V1 chat relay: one ignored comment keeps proxies and
// browsers from treating a quiet stream as a dead connection.
const HEARTBEAT_INTERVAL_MS = 15_000;

// Lag is logged per batch of 50 events plus once on `done`, so a healthy
// stream costs about one line per burst instead of one per event.
const LAG_LOG_BATCH_SIZE = 50;

/**
 * The response head `DefaultChatTransport` requires — the values of the
 * AI SDK's `UI_MESSAGE_STREAM_HEADERS`. Written as literals on purpose:
 * the API must not import `ai`.
 */
const UI_MESSAGE_STREAM_HEADERS = {
	"Cache-Control": "no-cache",
	Connection: "keep-alive",
	"Content-Type": "text/event-stream",
	"X-Accel-Buffering": "no",
	"X-Vercel-AI-UI-Message-Stream": "v1",
} as const;

// Row-poll cadence while the row names no event store yet.
const WAITING_POLL_MS = 2_000;

/**
 * One raw AI SDK `UIMessageChunk` a `part` envelope carries. The relay
 * writes it verbatim and never reads it, so the contract keeps it loose.
 */
type UiChunkPassThrough = TurnStreamPartEvent["data"];

/** Runs after the terminal `done` frame is written; the caller promotes. */
type OnTurnDone = (done: TurnDoneData) => void | Promise<void>;

/** Filters browser frames while internal events retain billing and provider diagnostics. */
@Injectable()
export class TurnStreamRelayService {
	private readonly logger = new Logger(TurnStreamRelayService.name);

	constructor(
		@Inject(TURN_EVENT_READER)
		private readonly turnEvents: TurnEventReader,
		@Inject(HOST_TURN_EVENT_READER)
		private readonly hostTurnEvents: TurnEventReader,
		@Inject(RATE_LIMIT_STORE)
		private readonly rateLimit: RateLimitStore,
		@Inject(BuilderTurnsRepository)
		private readonly turns: Pick<BuilderTurnsRepository, "findById">,
	) {}

	/**
	 * Open one SSE response for one turn and relay every event as plain
	 * AI SDK chunk frames. `onDone` runs after the terminal `done` frame
	 * is written — the caller uses it to free the project lock and
	 * promote the next waiting turn.
	 */
	async relay(options: {
		/**
		 * True when the reader is a member of the paying workspace or the project owner.
		 * Otherwise the `done` frame leaves out `receipt`, because it holds the spend of the payer pool.
		 */
		canReadPayerBalance: boolean;
		/** First frame: the `CreateTurnResponse`. The create route and the resume route send it. */
		first?: CreateTurnResponse;
		/** Called once with the done payload after the terminal frame. */
		onDone?: OnTurnDone;
		/** The create route passes false: its guard took no open-stream slot. */
		releaseSlot?: boolean;
		reply: FastifyReply;
		/** Carries `user` (slot key) and `headers.origin` (CORS echo). */
		request: FastifyRequest & { user?: { id: string } };
		/** The Trigger.dev run to read; null while the turn is `waiting`. */
		triggerRunId: string | null;
		/** The `builder_turns` row; polled for a run id and for terminal truth. */
		turnId: string;
	}): Promise<void> {
		const {
			canReadPayerBalance,
			first,
			onDone,
			releaseSlot = true,
			reply,
			request,
			turnId,
		} = options;
		const raw = reply.raw;
		const allowedCorsOrigin = this.allowedCorsOrigin(request);
		let closed = false;
		const abort = new AbortController();

		// `hijack()` means "Nest, do not make JSON; I will write the response myself."
		reply.hijack();
		raw.writeHead(200, {
			...UI_MESSAGE_STREAM_HEADERS,
			...(allowedCorsOrigin
				? {
						"Access-Control-Allow-Credentials": "true",
						"Access-Control-Allow-Origin": allowedCorsOrigin,
						Vary: "Origin",
					}
				: {}),
		});
		raw.flushHeaders?.();
		await this.writeComment(raw, "connected");

		// A closed browser tab or a cut aborts the stream read and frees the
		// slot. Node destroys `request.raw` once the body is read, so only the
		// response emits `close` when the browser leaves.
		const close = () => {
			closed = true;
			abort.abort();
		};
		raw.on("close", close);
		// Node emits `close` only once. A browser that left before this line
		// (in the route or in the write above) is already destroyed.
		if (raw.destroyed) {
			close();
		}
		const heartbeat = setInterval(() => {
			if (!closed) {
				void this.writeComment(raw, "heartbeat").catch((error) => {
					this.logger.warn(
						`Stopping turn stream heartbeat for turn ${turnId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
					closed = true;
					abort.abort();
				});
			}
		}, HEARTBEAT_INTERVAL_MS);

		const lagMs: number[] = [];
		// An event written before this connection opened is a replay. Its age
		// is not stream lag, so the lag line skips it.
		const openedAt = Date.now();
		// The store to read: the Trigger run id, or the turn id of a host-run
		// turn. Null while the row names neither yet.
		let source: { reader: TurnEventReader; id: string } | null =
			options.triggerRunId === null
				? null
				: { id: options.triggerRunId, reader: this.turnEvents };
		let lastSeenId: string | null = null;
		// Output chunks omit tool names, so each connection remembers the preceding input chunks.
		const toolNames = new Map<string, string>();
		let done = false;
		try {
			if (first) {
				await this.writeChunk(raw, {
					data: first,
					id: "turn-created",
					type: "data-turn-created",
				});
			}

			while (!closed && !done) {
				if (source === null) {
					const row = await this.turns.findById(turnId);
					// The API moves a queued row back to `trigger` when the host start
					// fails. `host` is final only after the host claims the row.
					if (row?.runner === "host" && row.status !== "queued") {
						source = { id: turnId, reader: this.hostTurnEvents };
					} else if (row?.triggerRunId) {
						source = { id: row.triggerRunId, reader: this.turnEvents };
					} else if (row && isTerminalStatus(row.status)) {
						// The turn settled before a run ever started (cancel).
						await this.finishFromRow(raw, row, onDone, turnId);
						done = true;
					} else if (row === null) {
						await this.endMissingRow(raw, turnId);
						done = true;
					} else {
						// A `waiting` turn waits for promotion. A queued host row
						// waits for the host claim.
						await delay(WAITING_POLL_MS, undefined, {
							signal: abort.signal,
						});
					}
					continue;
				}

				const activeRunId = source.id;
				// The reader replays from the start on every open; the browser
				// must not get a chunk twice, so events up to the last written
				// id are skipped.
				let skipping = lastSeenId !== null;
				for await (const event of source.reader.read(
					activeRunId,
					abort.signal,
				)) {
					if (closed) {
						break;
					}
					if (skipping) {
						if (event.id === lastSeenId) {
							skipping = false;
						}
						continue;
					}
					lastSeenId = event.id;
					if (event.at >= openedAt) {
						lagMs.push(Math.max(0, Date.now() - event.at));
					}

					// After a cut, the browser drops the replay chunks it has by
					// count, so one event must give the same chunks on each read.
					if (event.type === "part") {
						await this.writeChunk(raw, event.data, toolNames);
					} else if (event.type === "status") {
						await this.writeChunk(raw, {
							data: event.data,
							id: "turn-status",
							type: "data-turn-status",
						});
					} else if (event.type === "usage") {
						await this.writeChunk(raw, {
							data: event.data,
							id: "turn-usage",
							type: "data-turn-usage",
						});
					} else if (event.type === "error") {
						// Security: strip providerLabel so upstream AI vendors never appear in browser SSE logs.
						const { providerLabel: _providerLabel, ...safeError } = event.data;
						await this.writeChunk(raw, {
							data: safeError,
							id: "turn-error",
							type: "data-turn-error",
						});
						// `useChat` surfaces only an `error` chunk; the data part
						// keeps code and retryable for the UI.
						await this.writeChunk(raw, {
							errorText: safeError.message,
							type: "error",
						});
					} else {
						// Security: strip modelId from receipts, and hide the whole receipt from external collaborators.
						const { receipt, ...doneWithoutReceipt } = event.data;
						const safeDone =
							canReadPayerBalance && receipt !== undefined
								? {
										...doneWithoutReceipt,
										receipt: (() => {
											const { modelId: _modelId, ...safeReceipt } = receipt;
											return safeReceipt;
										})(),
									}
								: doneWithoutReceipt;
						await this.writeChunk(raw, {
							data: safeDone,
							id: "turn-done",
							type: "data-turn-done",
						});
						await this.writeDone(raw);
						done = true;
						this.logLag(activeRunId, lagMs);
						await this.runOnDone(onDone, turnId, event.data);
						break;
					}

					if (lagMs.length >= LAG_LOG_BATCH_SIZE) {
						this.logLag(activeRunId, lagMs);
						lagMs.length = 0;
					}
				}

				if (!closed && !done) {
					// The reader closes after 60 s of silence; a long tool call
					// is silent longer. The row says whether the turn is over.
					const row = await this.turns.findById(turnId);
					if (row === null) {
						await this.endMissingRow(raw, turnId);
						done = true;
					} else if (!CHAT_ACTIVE_TURN_STATUSES.includes(row.status)) {
						// A paused turn (`waiting_for_*`) streams no more. Its run can
						// die between the pause write and `done`, so the row ends it.
						this.logLag(activeRunId, lagMs);
						await this.finishFromRow(raw, row, onDone, turnId);
						done = true;
					} else {
						// The reopen is paced: a run that died without a terminal
						// row must not spin one DB read and one stream open per tick.
						await delay(WAITING_POLL_MS, undefined, {
							signal: abort.signal,
						});
					}
				}
			}
		} catch (error) {
			// The turn can still run, so the relay writes no error frame and
			// only closes. The browser then reopens the turn stream, as after a
			// cut. A turn that ended replays to its `done` on that reopen.
			if (!closed && !abort.signal.aborted) {
				this.logger.warn(
					`Turn stream read failed for turn ${turnId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		} finally {
			clearInterval(heartbeat);
			raw.off("close", close);
			abort.abort();
			if (!raw.destroyed) {
				raw.end();
			}
			if (releaseSlot) {
				await this.releaseStreamSlot(request);
			}
		}
	}

	/**
	 * Gives back the open-stream slot the `turn-stream` rate limit took.
	 * The relay calls it in `finally`; the controller calls it for the
	 * 204 no-active-turn path where no relay starts.
	 */
	async releaseStreamSlot(
		request: FastifyRequest & { user?: { id: string } },
	): Promise<void> {
		const userId = request.user?.id;
		if (!userId) {
			return;
		}

		try {
			await this.rateLimit.release(rateLimitKey(TURN_STREAM_BUCKET, userId));
		} catch (error) {
			// A missed release is a leaked slot, not a stuck stream: the key
			// TTL clears it.
			this.logger.warn(
				`Open-stream slot release failed for ${userId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	// Filter on every read so old events cannot leak model details through replay.
	private async writeChunk(
		raw: ServerResponse,
		chunk: TurnDataPart | UiChunkPassThrough,
		/** Tool call identifiers and names from this connection's replay. */
		toolNames?: Map<string, string>,
	): Promise<void> {
		await this.write(
			raw,
			`data: ${JSON.stringify(publicAiPart(chunk, toolNames))}\n\n`,
		);
	}

	// The terminator `DefaultChatTransport` waits for to end the read.
	private writeDone(raw: ServerResponse): Promise<void> {
		return this.write(raw, "data: [DONE]\n\n");
	}

	// A row deleted while a stream is open would otherwise poll or reopen
	// until the browser leaves; the frames give the UI a reason to stop.
	private async endMissingRow(
		raw: ServerResponse,
		turnId: string,
	): Promise<void> {
		this.logger.warn(`Turn row ${turnId} vanished while its stream was open`);
		await this.writeChunk(raw, {
			data: {
				code: "TURN_NOT_FOUND",
				message: "The turn no longer exists",
				retryable: false,
			},
			id: "turn-error",
			type: "data-turn-error",
		});
		await this.writeChunk(raw, {
			errorText: "The turn no longer exists",
			type: "error",
		});
		await this.writeDone(raw);
	}

	/**
	 * Writes `data-turn-done` plus `[DONE]` and runs `onDone` when the row
	 * — not the stream — reports the end. Covers a parked turn canceled
	 * before it ran and a run that ended without a `done` event.
	 * A failed, stalled, or stopped row first gets the error frames, in the
	 * order of the event path.
	 */
	private async finishFromRow(
		raw: ServerResponse,
		row: BuilderTurnRow,
		onDone: OnTurnDone | undefined,
		turnId: string,
	): Promise<void> {
		// The web shows the error card and Retry only from a `data-turn-error` part.
		// The stream can lose the error event after the row write, so the row gives it.
		if (
			isTerminalStatus(row.status) &&
			row.status !== "succeeded" &&
			row.status !== "canceled"
		) {
			// Retry reads the mode, so a failed `security_scan` turn retries as a scan.
			const spec = builderTurnSpecSchema
				.pick({ mode: true })
				.safeParse(row.spec);
			const error: TurnErrorData = {
				// For a stop, the runtime writes the stop code (`daily_cap`, `stopped_*`) to the row.
				code: row.failureCode ?? row.failureKind ?? row.status,
				message: row.error ?? "The build stopped before it finished.",
				mode: spec.success ? spec.data.mode : undefined,
				// Same rule as the runtime: a resend after a stop fails the same way.
				retryable: !row.status.startsWith("stopped_"),
			};
			await this.writeChunk(raw, {
				data: error,
				id: "turn-error",
				type: "data-turn-error",
			});
			await this.writeChunk(raw, {
				errorText: error.message,
				type: "error",
			});
		}
		const data: TurnDoneData = {
			status: row.status,
			// The column is nullable; the part omits the key when empty.
			...(row.outputCommitSha ? { outputCommitSha: row.outputCommitSha } : {}),
		};
		await this.writeChunk(raw, {
			data,
			id: "turn-done",
			type: "data-turn-done",
		});
		await this.writeDone(raw);
		await this.runOnDone(onDone, turnId, data);
	}

	// Promotion is retried by the task end; a failure here only delays the
	// next turn until the lock TTL lapses, so a throw becomes a warn.
	private async runOnDone(
		onDone: OnTurnDone | undefined,
		turnId: string,
		done: TurnDoneData,
	): Promise<void> {
		try {
			await onDone?.(done);
		} catch (error) {
			this.logger.warn(
				`onDone for turn ${turnId} failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	// SSE comments start with ":" and are ignored by browser code.
	private writeComment(raw: ServerResponse, comment: string): Promise<void> {
		return this.write(raw, `: ${comment}\n\n`);
	}

	// If the browser is slow, wait instead of buffering unlimited data.
	private async write(raw: ServerResponse, chunk: string): Promise<void> {
		if (raw.destroyed || raw.write(chunk)) {
			return;
		}

		// One callback removes all three listeners, so a long replay with
		// many waits does not collect `close` and `error` listeners.
		await new Promise<void>((resolve) => {
			const done = () => {
				raw.off("drain", done);
				raw.off("close", done);
				raw.off("error", done);
				resolve();
			};
			raw.once("drain", done);
			raw.once("close", done);
			raw.once("error", done);
		});
	}

	/**
	 * Structured lag line: p50 and max of `Date.now() - event.at` for the
	 * live events of the batch. The D20 trigger says Trigger streams stay
	 * until p50 lag tops 300 ms — this is the number that decision watches.
	 */
	private logLag(triggerRunId: string, lagMs: number[]): void {
		if (lagMs.length === 0) {
			return;
		}

		const sorted = [...lagMs].sort((a, b) => a - b);
		// SAFETY: `lagMs.length > 0` is checked above, so the middle index hits.
		// biome-ignore lint/style/noNonNullAssertion: index hits a real element
		const p50 = sorted[Math.floor(sorted.length / 2)]!;
		// SAFETY: the same non-empty check covers the last index.
		// biome-ignore lint/style/noNonNullAssertion: index hits a real element
		const max = sorted[sorted.length - 1]!;
		this.logger.log(
			JSON.stringify({
				count: lagMs.length,
				event: "turn_stream_lag",
				lagMaxMs: max,
				lagP50Ms: p50,
				runId: triggerRunId,
			}),
		);
	}

	// If EventSource sends cookies, CORS must echo the exact allowed origin.
	private allowedCorsOrigin(request: FastifyRequest): string | undefined {
		return allowedCorsWebOrigin(
			request.headers.origin,
			env.CORS_ORIGIN,
			env.CORS_EXTRA_ORIGINS,
		);
	}
}
