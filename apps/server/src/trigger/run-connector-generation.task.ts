/**
 * Background connector generation — runs on Trigger.dev, NOT inside Nest.
 *
 * The whole job in one sentence: read the attempt row the chat agent's
 * generation intercept queued, replay the exact MCP tool call (e.g.
 * Higgsfield generate_video) with the user's own OAuth token, wait for the
 * provider — minutes, far past the API process's 5-minute undici ceiling —
 * extract the media URLs from the result, and settle the row. The chat card
 * follows this run over Trigger Realtime and reads the row when it settles.
 *
 * No NestJS imports of the framework runtime here on purpose: the Trigger
 * CLI bundles this file on its own; the Nest DI container does not exist in
 * this process. The mcp-connectors classes are constructed by hand — their
 * decorators are inert metadata outside Nest.
 */
// MUST be first: raises undici's 5-minute idle timeouts to an hour so the
// long silent generate call is not killed mid-flight.
import "./undici-timeouts";

import {
	type CallToolResult,
	createMCPClient,
	type MCPClient,
} from "@ai-sdk/mcp";
import { logger, metadata, task, wait } from "@trigger.dev/sdk";
import { and, createDb, eq, inArray } from "@wandit/db";
import { connectorGenerationAttempts } from "@wandit/db/schema/connector-generation-attempts";

import {
	captureGenerationCompleted,
	captureGenerationFailed,
	machineFailureReason,
} from "../infrastructure/analytics/generation-events";
import {
	type AiErrorContext,
	captureAiError,
	classifyAiError,
	classifyMcpResult,
	type NormalizedAiError,
	renderAiErrorSentence,
} from "../modules/ai-errors/domain";
import { extractMediaUrls } from "../modules/connector-generations/domain/extract-media-urls";
import {
	followDeadlineFor,
	statusToolFor,
} from "../modules/connector-generations/domain/provider-job-follow";
import {
	type ConnectorGenerationReservations,
	captureConnectorGenerationResult,
	createConnectorGenerationBilling,
	finalizeConnectorGenerationBilling,
	hasTerminalConnectorGenerationReplay,
	recordConnectorSubmitReceipt,
} from "../modules/mcp-connectors/application/services/connector-generation-billing";
import { McpConnectionsService } from "../modules/mcp-connectors/application/services/mcp-connections.service";
import { connectorGatewayCaptures } from "../modules/mcp-connectors/domain/connector-generation-metering";
import { McpDcrClient } from "../modules/mcp-connectors/infrastructure/oauth/mcp-dcr.client";
import { McpConnectionsRepository } from "../modules/mcp-connectors/infrastructure/persistence/mcp-connections.repository";
import { McpConnectorsRepository } from "../modules/mcp-connectors/infrastructure/persistence/mcp-connectors.repository";
import { triggerAnalytics } from "./init";
import { createTriggerMetering } from "./metering.runtime";
import { recoverSettledConnectorCompletion } from "./settled-completion-recovery";

export type RunConnectorGenerationPayload = {
	// Prompt-refined arguments produced AFTER the reservation (reserve-before-
	// refine): the claim persists them on the attempt row as the durable record
	// of what was sent. Absent for payloads queued before this field existed.
	args?: Record<string, unknown>;
	attemptId: string;
	billing: ConnectorGenerationReservations;
	billingMode: "enforce" | "off";
	// Read by the shared tasks.onFailure hook to attribute Sentry events.
	userId?: string;
};

// LIMIT: the platform pays the machine time of this run. That is the first minute and
// one short wake for each later poll, about $0.003 for each generation.
// Upgrade: bill the run cost from usage.getCurrent() on the connector event.
/** Trigger task. mcp-chat-tools.service.ts enqueues it after the API reserves the connector holds. */
export const runConnectorGenerationTask = task({
	id: "run-connector-generation",
	// maxDuration counts machine time and not the Trigger waits, so it does not limit the wall time.
	// Wall time is the queue delay, the submit call, followDeadlineFor, and settlement.
	// That sum must stay below the stale-row windows in connector-generations.repository.ts:
	// 25 min of follow against 38 min, and 50 min of Personal Clipper follow against 68 min.
	maxDuration: 3600,
	retry: { maxAttempts: 1 },
	run: async (payload: RunConnectorGenerationPayload, { ctx, signal }) => {
		// Fresh pool per run; ended in `finally` so the worker process can be
		// reused without leaking Postgres connections.
		// Idle sockets close before a checkpointed wait, so a restored run opens new ones.
		const db = createDb({ idleTimeoutMillis: 10_000 });
		let client: MCPClient | undefined;
		// Only the run that WON the claim may settle the row on error — a
		// duplicate run losing the race must not fail the live attempt.
		let claimed = false;
		let claimedAttempt:
			| {
					chatId: string | null;
					connectorSlug: string;
					organizationId: string | null;
					/** The owner of another user's personal pool that pays; else null. */
					payerUserId: string | null;
					toolName: string;
					userId: string;
			  }
			| undefined;
		let providerCompleted = false;
		let submitResultCaptureFailed = false;
		// Provider job id persisted with the submit receipt: proof the provider
		// accepted work even when this run later loses track of it.
		let providerJobId: string | null = null;
		let completionCheckpointed = false;
		const generationBilling = createConnectorGenerationBilling({
			// Reservations were created by the API before this task was enqueued.
			// Their null/non-null event ids preserve that queue-time billing mode.
			isBillingDisabled: () => true,
			meteringService: createTriggerMetering(db),
		});

		try {
			const [attempt] = await db
				.select()
				.from(connectorGenerationAttempts)
				.where(eq(connectorGenerationAttempts.id, payload.attemptId))
				.limit(1);

			if (!attempt) {
				throw new Error(
					`Connector generation attempt ${payload.attemptId} not found`,
				);
			}

			if (attempt.status === "succeeded") {
				logger.info(
					`Attempt ${attempt.id} already succeeded; duplicate run skipped`,
				);

				return { skipped: true };
			}

			if (attempt.status === "failed") {
				logger.info(
					`Attempt ${attempt.id} already failed; refunded attempt cannot be replayed`,
				);
				return { skipped: true };
			}

			// Atomically claim queued work — concurrent duplicate runs cannot
			// both call the provider (a generation costs the user credits).
			const [claim] = await db
				.update(connectorGenerationAttempts)
				.set({
					...(payload.args ? { args: payload.args } : {}),
					completedAt: null,
					error: null,
					startedAt: new Date(),
					status: "running",
					triggerRunId: ctx.run.id,
				})
				.where(
					and(
						eq(connectorGenerationAttempts.id, attempt.id),
						eq(connectorGenerationAttempts.status, "queued"),
					),
				)
				.returning({ id: connectorGenerationAttempts.id });

			if (!claim) {
				throw new Error(
					`Attempt ${attempt.id} is already being run by another task`,
				);
			}
			claimed = true;
			claimedAttempt = {
				chatId: attempt.chatId,
				connectorSlug: attempt.connectorSlug,
				organizationId: attempt.organizationId,
				payerUserId: attempt.payerUserId,
				toolName: attempt.toolName,
				userId: attempt.userId,
			};
			// A terminal replay proves provider work already completed in an older
			// delivery. Reject the payload below, but never refund that prior work.
			providerCompleted = hasTerminalConnectorGenerationReplay(payload.billing);
			assertBillingPayload(payload.billing, payload.billingMode, attempt.id);

			// Still "queued" for the card: the provider has not accepted a job
			// yet — announcing "generating" here would make the chip move
			// backwards when the first status poll reports the provider's own
			// queued state.
			metadata.set("stage", "queued");

			// Hand-wired mcp-connectors services (no Nest DI in this process).
			const connectorsRepository = new McpConnectorsRepository(db);
			const connectionsService = new McpConnectionsService(
				connectorsRepository,
				new McpConnectionsRepository(db),
				new McpDcrClient(),
			);

			const connector = await connectorsRepository.findEnabledBySlug(
				attempt.connectorSlug,
			);
			if (!connector?.mcpServerUrl) {
				throw new Error(
					`Connector ${attempt.connectorSlug} is not available on this server`,
				);
			}

			const accessToken = await connectionsService.getValidAccessToken(
				attempt.userId,
				attempt.connectorSlug,
			);

			// Fresh session per run — the API's in-memory session cache does not
			// exist here, and one cold handshake per generation is fine.
			client = await createMCPClient({
				transport: {
					headers: { Authorization: `Bearer ${accessToken}` },
					terminateSessionOnClose: false,
					type: "http",
					url: connector.mcpServerUrl,
				},
			});

			logger.info(
				`Calling ${attempt.connectorSlug}/${attempt.toolName} for attempt ${attempt.id}`,
			);

			// The blocking provider call — the whole reason this runs here.
			const result = await client.callTool({
				arguments: (payload.args ?? attempt.args ?? {}) as Record<
					string,
					unknown
				>,
				name: attempt.toolName,
				options: { signal },
			});
			try {
				providerCompleted =
					(await captureConnectorGenerationResult(
						generationBilling,
						payload.billing,
						result,
					)) || providerCompleted;
			} catch (captureError) {
				// Preserve the provider result in the redacted AI error context while
				// leaving both holds open.
				// Refunding after provider evidence failed to persist could create a
				// free-generation race; the stale sweep remains the backstop.
				submitResultCaptureFailed = true;
				logger.error(
					`Connector submit-result capture failed for attempt ${payload.attemptId}`,
					{ error: captureError },
				);

				if (isMcpToolError(result)) {
					const normalized = requireAiClassification(
						captureError,
						connectorAiContext(attempt.connectorSlug, attempt.toolName),
					);
					normalized.raw.cause = result;
					throw attachConnectorFailure(
						new ProviderResultCaptureError(
							"Connector submit-result capture failed",
							{ cause: captureError },
						),
						normalized,
					);
				}

				throw captureError;
			}

			// MCP reports tool failures as a RESULT with isError, not a thrown
			// error — settling that as "succeeded" would show a dead card.
			if (isMcpToolError(result)) {
				const normalized = requireMcpClassification(
					result,
					connectorAiContext(attempt.connectorSlug, attempt.toolName),
				);

				logger.warn(
					"Connector generation submit was rejected by the provider",
					{
						kind: normalized.kind,
					},
				);

				if (
					normalized.kind !== "connector_rejected" ||
					normalized.providerMessage !== null
				) {
					throw attachConnectorFailure(
						new ProviderSubmitRejectedError(renderAiErrorSentence(normalized)),
						normalized,
						result,
					);
				}

				throw attachConnectorFailure(
					new ProviderUnknownSubmitError(renderAiErrorSentence(normalized)),
					normalized,
					result,
				);
			}

			// Higgsfield can answer a generate call with a plan QUESTION instead
			// of a job ("unlim_choice": use the unlimited allowance or paid
			// credits?). Nothing was submitted — settling that as "succeeded with
			// no media" reads as "nothing happened". Fail honestly with the
			// provider's own question so the card explains itself and the holds
			// are refunded.
			if (isUnlimChoiceReceipt(result)) {
				const normalized = requireMcpClassification(
					result,
					connectorAiContext(attempt.connectorSlug, attempt.toolName),
				);
				throw attachConnectorFailure(
					new ProviderJobFailedError(renderAiErrorSentence(normalized)),
					normalized,
					result,
				);
			}

			// The provider accepted the call — from here on the render is the
			// provider's work; the follow loop overwrites this with the
			// provider's own state string on every poll.
			metadata.set("stage", "generating");

			// Durable receipt BEFORE following: a timeout below must never read as
			// "the provider did nothing" once the job id is on disk.
			providerJobId = await recordConnectorSubmitReceipt(
				generationBilling,
				payload.billing,
				{
					connectorSlug: attempt.connectorSlug,
					plan: {
						childOperation: payload.billing.child?.operation,
						childUnits: payload.billing.child?.units,
					},
					referenceId: attempt.id,
					result,
				},
			);

			const providerResults: unknown[] = [result];
			let media = extractMediaUrls(result);

			// Higgsfield's generate tools are SUBMIT-style: they return a job
			// receipt in ~1s while the provider renders for minutes — and that
			// receipt can embed catalog demo media that is NOT the render. So
			// whenever the receipt exposes a followable job id, the job's own
			// final payload is the only trusted media source; the immediate
			// result only counts for genuinely synchronous tools (nothing to
			// follow). Status checks stay server-side in this background run;
			// the browser stays push-only via Realtime.
			try {
				logger.info(
					`Following the provider job behind ${attempt.toolName} (immediate media: ${media.length})`,
					{ result: safeJsonPreview(result) },
				);

				const followed = await followProviderJob(
					client,
					attempt.connectorSlug,
					attempt.toolName,
					result,
					signal,
					// A Trigger wait frees the machine during the provider render.
					(ms) => wait.for({ seconds: ms / 1000 }),
					async (providerResult) => {
						providerCompleted =
							(await captureConnectorGenerationResult(
								generationBilling,
								payload.billing,
								providerResult,
							)) || providerCompleted;
					},
				);
				if (followed) {
					providerResults.push(followed);
					const followedMedia = extractMediaUrls(followed);
					media = followedMedia.length > 0 ? followedMedia : [];
				}
			} catch (error) {
				// A definitive provider outcome (job failed/nsfw, follow timed
				// out) or a cancellation must fail the run even when the receipt
				// carried media — that media is echo/garnish, not the render.
				if (
					media.length === 0 ||
					error instanceof ProviderJobFailedError ||
					signal.aborted
				) {
					throw error;
				}
				// Infrastructure-style follow error (listTools hiccup, transient
				// status failure) on a receipt that DID have media: fall back to
				// what the tool itself returned.
				logger.warn(
					`Following the provider job failed; keeping the immediate result media: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}

			providerCompleted = true;
			metadata.set("stage", "settling");

			// Reuse the existing media column as a provider-completion checkpoint.
			// The status remains running, so the card cannot publish these URLs until
			// billing settles. API/worker recovery can finish this exact output after
			// a process crash without invoking the provider again.
			const [checkpoint] = await db
				.update(connectorGenerationAttempts)
				.set({ media })
				.where(
					and(
						eq(connectorGenerationAttempts.id, attempt.id),
						eq(connectorGenerationAttempts.status, "running"),
						eq(connectorGenerationAttempts.triggerRunId, ctx.run.id),
					),
				)
				.returning({ id: connectorGenerationAttempts.id });

			if (!checkpoint) {
				throw new Error(
					`Connector attempt ${attempt.id} lost its completion checkpoint transition`,
				);
			}
			completionCheckpointed = true;

			await finalizeConnectorGenerationBilling(
				generationBilling,
				payload.billing,
				connectorGatewayCaptures(providerResults),
				{
					childUnits: deliveredConnectorChildUnits(
						payload.billing,
						media.length,
					),
				},
			);

			const [completed] = await db
				.update(connectorGenerationAttempts)
				.set({
					completedAt: new Date(),
					media,
					status: "succeeded",
				})
				.where(
					and(
						eq(connectorGenerationAttempts.id, attempt.id),
						eq(connectorGenerationAttempts.status, "running"),
						eq(connectorGenerationAttempts.triggerRunId, ctx.run.id),
					),
				)
				.returning({ id: connectorGenerationAttempts.id });

			if (!completed) {
				const [current] = await db
					.select({
						media: connectorGenerationAttempts.media,
						status: connectorGenerationAttempts.status,
					})
					.from(connectorGenerationAttempts)
					.where(eq(connectorGenerationAttempts.id, attempt.id))
					.limit(1);
				const replay = recoverSettledConnectorCompletion(
					attempt.id,
					current ?? null,
				);

				logger.warn(
					`Attempt ${attempt.id} was already finalized after billing settlement`,
				);
				return replay;
			}

			captureGenerationCompleted(
				triggerAnalytics,
				attempt.userId,
				"connector",
				null,
				completed.id,
			);
			metadata.set("stage", "done");

			logger.info(
				`Attempt ${attempt.id} succeeded with ${media.length} media URL(s)`,
			);

			return { mediaCount: media.length };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);

			if (claimed) {
				let durableCheckpoint = completionCheckpointed;

				if (!durableCheckpoint) {
					try {
						durableCheckpoint = await hasCompletionCheckpoint(
							db,
							payload.attemptId,
						);
					} catch (checkpointError) {
						logger.error(
							`Connector completion checkpoint lookup failed for ${payload.attemptId}`,
							{ error: checkpointError },
						);
					}
				}

				if (durableCheckpoint) {
					const context = connectorAiContext(
						claimedAttempt?.connectorSlug,
						claimedAttempt?.toolName,
					);
					const normalized = classifyConnectorTaskFailure(error, context);
					normalized.sentryEventId = captureAiError(error, normalized, {
						...(claimedAttempt?.chatId
							? { chatId: claimedAttempt.chatId }
							: {}),
						generationId: payload.attemptId,
						refunded: null,
						route: "mcp",
						surface: "connector",
						...(claimedAttempt?.toolName
							? { toolName: claimedAttempt.toolName }
							: {}),
						...(claimedAttempt?.userId
							? { userId: claimedAttempt.userId }
							: payload.userId
								? { userId: payload.userId }
								: {}),
					});
					// Keep the row running: the metering sweep or the next card poll
					// replays settlement from the checkpoint and publishes it.
					logger.error(
						`Connector attempt ${payload.attemptId} failed after its completion checkpoint; recovery will finish it`,
						{ error },
					);
					throw error;
				}

				let refunded: boolean | null = providerCompleted ? false : null;

				if (
					!providerCompleted &&
					claimedAttempt &&
					providerJobId !== null &&
					!isProviderVerdict(error)
				) {
					// The provider accepted job `providerJobId` and never reported a
					// verdict (follow timeout, unreadable status): the work most likely
					// ran on the user's subscription. Close the holds as a zero-unit
					// settlement on top of the persisted receipt instead of a refund
					// that would claim nothing happened.
					try {
						await finalizeConnectorGenerationBilling(
							generationBilling,
							payload.billing,
							[],
							{ childUnits: payload.billing.child ? 0 : undefined },
						);
						providerCompleted = true;
						refunded = false;
					} catch (settleError) {
						logger.error(
							`Provider-accepted settlement failed for attempt ${payload.attemptId}`,
							{ error: settleError },
						);
					}
				}

				if (
					!providerCompleted &&
					!submitResultCaptureFailed &&
					claimedAttempt
				) {
					try {
						await generationBilling.refund(
							{
								actorUserId: claimedAttempt.userId,
								...(claimedAttempt.organizationId
									? { organizationId: claimedAttempt.organizationId }
									: {}),
								...(claimedAttempt.payerUserId
									? { payerUserId: claimedAttempt.payerUserId }
									: {}),
							},
							payload.attemptId,
							payload.billing.child?.operation,
						);
						refunded = true;
					} catch (refundError) {
						logger.error(
							`Connector metering refund failed for attempt ${payload.attemptId}`,
							{ error: refundError },
						);
					}
				}

				const context = connectorAiContext(
					claimedAttempt?.connectorSlug,
					claimedAttempt?.toolName,
					refunded,
				);
				const normalized = classifyConnectorTaskFailure(error, context);
				normalized.sentryEventId = captureAiError(error, normalized, {
					...(claimedAttempt?.chatId ? { chatId: claimedAttempt.chatId } : {}),
					generationId: payload.attemptId,
					refunded,
					route: "mcp",
					surface: "connector",
					...(claimedAttempt?.toolName
						? { toolName: claimedAttempt.toolName }
						: {}),
					...(claimedAttempt?.userId
						? { userId: claimedAttempt.userId }
						: payload.userId
							? { userId: payload.userId }
							: {}),
				});

				const [failed] = await db
					.update(connectorGenerationAttempts)
					.set({
						completedAt: new Date(),
						error: renderAiErrorSentence(normalized),
						failureKind: normalized.kind,
						failureProvider: normalized.provider,
						failureProviderMessage: normalized.providerMessage,
						failureRequestId: normalized.requestId,
						failureSource: normalized.source,
						sentryEventId: normalized.sentryEventId,
						status: "failed",
					})
					.where(
						and(
							eq(connectorGenerationAttempts.id, payload.attemptId),
							eq(connectorGenerationAttempts.triggerRunId, ctx.run.id),
							inArray(connectorGenerationAttempts.status, [
								"queued",
								"running",
							]),
						),
					)
					.returning({ id: connectorGenerationAttempts.id });

				if (failed && claimedAttempt) {
					captureGenerationFailed(
						triggerAnalytics,
						claimedAttempt.userId,
						"connector",
						null,
						failed.id,
						machineFailureReason(error),
					);
				}
			} else {
				const context = connectorAiContext();
				const normalized = classifyConnectorTaskFailure(error, context);
				captureAiError(error, normalized, {
					generationId: payload.attemptId,
					refunded: null,
					route: "mcp",
					surface: "connector",
					...(payload.userId ? { userId: payload.userId } : {}),
				});
			}

			if (error instanceof ProviderSubmitRejectedError) {
				return {
					mediaCount: 0,
					outcome: "provider_rejected",
					reason: message,
				};
			}

			throw error;
		} finally {
			await client?.close().catch(() => undefined);
			await db.$client.end();
		}
	},
});

async function hasCompletionCheckpoint(
	db: ReturnType<typeof createDb>,
	attemptId: string,
): Promise<boolean> {
	const [attempt] = await db
		.select({
			media: connectorGenerationAttempts.media,
			status: connectorGenerationAttempts.status,
		})
		.from(connectorGenerationAttempts)
		.where(eq(connectorGenerationAttempts.id, attemptId))
		.limit(1);

	return (
		attempt?.media !== null &&
		(attempt?.status === "running" || attempt?.status === "succeeded")
	);
}

function deliveredConnectorChildUnits(
	billing: ConnectorGenerationReservations,
	mediaCount: number,
): number | undefined {
	if (!billing.child) {
		return undefined;
	}

	if (billing.child.operation === "video") {
		return 1;
	}

	return Math.min(billing.child.units, mediaCount);
}

function assertBillingPayload(
	billing: ConnectorGenerationReservations,
	billingMode: "enforce" | "off",
	attemptId: string,
): void {
	if (hasTerminalConnectorGenerationReplay(billing)) {
		throw new Error(
			`Connector billing for attempt ${attemptId} is already terminal`,
		);
	}

	if (
		billing.connector.operation !== "connector" ||
		billing.connector.referenceId !== attemptId ||
		billing.connector.units !== 1
	) {
		throw new Error(
			`Invalid connector billing payload for attempt ${attemptId}`,
		);
	}

	if (
		billing.child &&
		(billing.child.referenceId !== attemptId ||
			!(["image", "video"] as const).includes(billing.child.operation))
	) {
		throw new Error(`Invalid connector child billing for attempt ${attemptId}`);
	}

	if (
		billing.connector.eventId === null &&
		billing.child?.eventId !== null &&
		billing.child?.eventId !== undefined
	) {
		throw new Error(
			`Connector child billing cannot outlive its parent for attempt ${attemptId}`,
		);
	}

	if (
		billingMode === "enforce" &&
		(billing.connector.eventId === null || billing.child?.eventId === null)
	) {
		throw new Error(
			`Enforced connector billing is missing an event for attempt ${attemptId}`,
		);
	}

	if (
		billingMode === "off" &&
		(billing.connector.eventId !== null ||
			(billing.child !== undefined && billing.child.eventId !== null))
	) {
		throw new Error(
			`Billing-off connector attempt ${attemptId} unexpectedly has a hold`,
		);
	}
}

// How the provider job is followed. The status checks live INSIDE this
// background task — the chat stream, the model, and the browser never poll.
// Most image jobs end in the first minute, so the loop polls fast in that window.
const FOLLOW_FAST_POLL_INTERVAL_MS = 5_000;
const FOLLOW_FAST_POLL_WINDOW_MS = 60_000;
// A Trigger wait above 5 s checkpoints, so the machine does not bill during the wait.
const FOLLOW_SLOW_POLL_INTERVAL_MS = 30_000;
// A status-endpoint hiccup (gateway 5xx, "Something went wrong. Please try
// again.") has the same shape as a job verdict. A hiccup heals on the next
// poll, and a verdict repeats. One bad poll must not sink (and refund) a job
// that still renders. One minute of continuous errors makes the job's fate unknown.
const STATUS_ERROR_WINDOW_MS = 60_000;
const ID_KEY_PATTERN =
	/(^|_)(job_set|jobset|job|generation|request|task)?_?ids?$/i;
const FAILED_STATE_PATTERN = /fail|error|cancel|nsfw|moderat/i;
const SETTLED_STATE_PATTERN = /complete|success|done|finish/i;
const IN_FLIGHT_STATE_PATTERN =
	/queue|pend|process|progress|run|generat|render|wait|start/i;
// A job set can read "completed" while a sibling item (the actual video) is
// still rendering, or before the media URL propagates into the payload —
// keep polling for this long after every state looks settled but no media
// has appeared, then settle honestly.
const SETTLE_GRACE_MS = 90_000;

/** The provider itself decided the job's fate (failed/moderated/timed out)
    — never masked by receipt-media fallbacks, unlike transient follow
    errors. `verdict` separates a provider-reported failure (refundable) from
    a fate this run could not read (timeout, unreadable status). */
class ProviderJobFailedError extends Error {
	constructor(
		message: string,
		readonly verdict: boolean = true,
	) {
		super(message);
	}
}

/** Expected submit-time refusal: fail/refund the row without failing the run. */
class ProviderSubmitRejectedError extends ProviderJobFailedError {}

class ProviderSubmitError extends Error {}

/** Unknown provider refusal: raw diagnostics stay in the redacted AI error context. */
class ProviderUnknownSubmitError extends ProviderSubmitError {}

/** Capture uncertainty must fail the run while stale recovery owns both holds. */
class ProviderResultCaptureError extends ProviderSubmitError {}

type ClassifiedConnectorFailure = Error & {
	mcpResult?: unknown;
	normalizedAiError?: NormalizedAiError;
};

function connectorAiContext(
	connectorSlug = "higgsfield",
	toolName?: string,
	refunded?: boolean | null,
): AiErrorContext {
	return {
		connectorSlug,
		...(refunded === undefined ? {} : { refunded }),
		route: "mcp",
		surface: "connector",
		...(toolName ? { toolName } : {}),
	};
}

function requireAiClassification(
	error: unknown,
	context: AiErrorContext,
): NormalizedAiError {
	return (
		classifyAiError(error, context) ??
		(classifyAiError(
			new Error("Connector generation failed"),
			context,
		) as NormalizedAiError)
	);
}

function requireMcpClassification(
	result: unknown,
	context: AiErrorContext,
): NormalizedAiError {
	return (
		classifyMcpResult(result, context) ??
		requireAiClassification(
			new Error("MCP result could not be classified"),
			context,
		)
	);
}

function attachConnectorFailure<T extends Error>(
	error: T,
	normalized: NormalizedAiError,
	mcpResult?: unknown,
): T {
	const classified = error as T & ClassifiedConnectorFailure;
	classified.normalizedAiError = normalized;
	if (mcpResult !== undefined) classified.mcpResult = mcpResult;
	return error;
}

function classifyConnectorTaskFailure(
	error: unknown,
	context: AiErrorContext,
): NormalizedAiError {
	const classified =
		error instanceof Error ? (error as ClassifiedConnectorFailure) : null;
	if (classified?.mcpResult !== undefined) {
		return requireMcpClassification(classified.mcpResult, context);
	}

	if (classified?.normalizedAiError) {
		const refunded = context.refunded ?? classified.normalizedAiError.refunded;
		return {
			...classified.normalizedAiError,
			refunded,
			retryable:
				classified.normalizedAiError.kind === "connector_rejected"
					? classified.normalizedAiError.providerMessage === null &&
						refunded === true
					: classified.normalizedAiError.retryable,
		};
	}

	return requireAiClassification(error, context);
}

function isProviderVerdict(error: unknown): boolean {
	return error instanceof ProviderJobFailedError && error.verdict;
}

/**
 * Follow a submit-style generation to completion via the connector's own
 * status tool. Heuristic by necessity (each provider names its ids freely):
 * id-looking strings from the submit receipt are matched against the status
 * tool's input schema properties. Returns the final status result, or null
 * when the receipt exposes nothing to follow (caller settles with whatever
 * the immediate result contained).
 */
async function followProviderJob(
	client: MCPClient,
	connectorSlug: string,
	submittedToolName: string,
	submitResult: unknown,
	signal: AbortSignal,
	/** Waits between two status polls. The task passes a Trigger wait. */
	sleep: (ms: number) => Promise<void>,
	onResult: (result: unknown) => Promise<void>,
): Promise<unknown | null> {
	const statusRoute = statusToolFor(connectorSlug, submittedToolName);
	const isPersonalClipperRoute =
		statusRoute.toolName === "personal_clipper_status" &&
		statusRoute.idProperty === "row_id";
	const cannotFollow = (): null => {
		if (isPersonalClipperRoute) {
			const failureResult = {
				cannotFollow: true,
				state: "processing",
			};
			const normalized = requireMcpClassification(
				failureResult,
				connectorAiContext(connectorSlug, submittedToolName),
			);
			throw attachConnectorFailure(
				new ProviderJobFailedError(
					"Higgsfield accepted the clipping job but Wandit could not follow it. Check your Higgsfield account for the clips.",
					false,
				),
				normalized,
				failureResult,
			);
		}

		return null;
	};

	const ids = collectIdCandidates(submitResult);
	if (ids.size === 0) return cannotFollow();

	const definitions = await client.listTools();
	const statusTool = definitions.tools.find(
		(tool) => tool.name === statusRoute.toolName,
	);
	if (!statusTool) return cannotFollow();

	const schemaProperties = Object.keys(
		(statusTool.inputSchema as { properties?: Record<string, unknown> })
			?.properties ?? {},
	);
	const argumentsValue: Record<string, unknown> = {};

	if (statusRoute.idProperty) {
		const exactId = ids.get(statusRoute.idProperty.toLowerCase());
		if (exactId === undefined) return cannotFollow();
		argumentsValue[statusRoute.idProperty] = exactId;
	} else {
		for (const property of schemaProperties) {
			const match = ids.get(property.toLowerCase());
			if (match !== undefined) argumentsValue[property] = match;
		}

		if (Object.keys(argumentsValue).length === 0) {
			// No exact key match: pair the first id with the first id-shaped prop.
			const fallbackProperty = schemaProperties.find((property) =>
				/ids?$/i.test(property),
			);
			const firstId = [...ids.values()][0];
			if (!fallbackProperty || firstId === undefined) return null;
			argumentsValue[fallbackProperty] = firstId;
		}
	}

	logger.info(`Following provider job via ${statusRoute.toolName}`, {
		arguments: argumentsValue,
	});

	const followStartedAt = Date.now();
	const deadline = followStartedAt + followDeadlineFor(submittedToolName);
	let settledSince: number | null = null;
	let lastSettledStatus: unknown = null;
	let lastMediaStatus: unknown = null;
	let consecutiveStatusErrors = 0;
	// Time of the first error in the current series of status errors. A good poll clears it.
	let statusErrorsSince: number | null = null;

	while (Date.now() < deadline) {
		const intervalMs =
			Date.now() - followStartedAt < FOLLOW_FAST_POLL_WINDOW_MS
				? FOLLOW_FAST_POLL_INTERVAL_MS
				: FOLLOW_SLOW_POLL_INTERVAL_MS;
		await sleep(intervalMs);
		// A Trigger wait takes no abort signal, so the loop reads the signal after the wait.
		if (signal.aborted) throw new Error("Aborted");

		let status: CallToolResult | null = null;
		// Message of a thrown poll. A restore after a checkpoint can drop a socket, so a throw is a status error.
		let thrownPollError: string | null = null;
		try {
			status = await client.callTool({
				arguments: argumentsValue,
				name: statusRoute.toolName,
				options: { signal },
			});
		} catch (error) {
			if (signal.aborted) throw error;
			thrownPollError = error instanceof Error ? error.message : String(error);
		}
		if (status !== null) await onResult(status);

		if (status === null || isMcpToolError(status)) {
			statusErrorsSince ??= Date.now();
			consecutiveStatusErrors += 1;
			const errorText =
				status === null ? thrownPollError : mcpErrorText(status);

			if (Date.now() - statusErrorsSince < STATUS_ERROR_WINDOW_MS) {
				logger.warn("Provider status poll errored — retrying", {
					consecutiveStatusErrors,
					error: errorText,
				});
				continue;
			}

			// A minute of back-to-back errors means the job's fate cannot be
			// read: fail hard with verdict false. Never fall through to the receipt-
			// media fallback here — the receipt can embed catalog garnish that
			// is not the render, and settling on it would charge the user for
			// media they never got.
			const failureResult = {
				consecutiveStatusErrors,
				// The last MCP error result, or the message of the last thrown poll.
				result: status ?? thrownPollError,
				// The classifier reads verdict false as a timeout. Slow polls give fewer than its 12 errors.
				verdict: false,
			};
			const normalized = requireMcpClassification(
				failureResult,
				connectorAiContext(connectorSlug, submittedToolName),
			);
			throw attachConnectorFailure(
				new ProviderJobFailedError(renderAiErrorSentence(normalized), false),
				normalized,
				failureResult,
			);
		}
		statusErrorsSince = null;
		consecutiveStatusErrors = 0;

		// A payload can carry SEVERAL states at once (a job set lists every
		// item) — deciding on the first one settles while a sibling item, the
		// actual video, is still rendering.
		const states = findStateStrings(status);
		const displayState =
			states.find((state) => IN_FLIGHT_STATE_PATTERN.test(state)) ?? states[0];
		if (displayState) metadata.set("stage", displayState);

		const anyInFlight = states.some((state) =>
			IN_FLIGHT_STATE_PATTERN.test(state),
		);
		const media = extractMediaUrls(status);

		// One failed auxiliary item must not sink a set whose main item is
		// still rendering. Once nothing is in flight, the provider's failed
		// verdict wins over arbitrary URLs echoed in the status JSON (input URLs
		// and catalog garnish are not proof of a successful output).
		const failedState = states.find((state) =>
			FAILED_STATE_PATTERN.test(state),
		);
		if (
			failedState &&
			!anyInFlight &&
			!states.some((state) => SETTLED_STATE_PATTERN.test(state))
		) {
			const normalized = requireMcpClassification(
				status,
				connectorAiContext(connectorSlug, submittedToolName),
			);
			throw attachConnectorFailure(
				new ProviderJobFailedError(renderAiErrorSentence(normalized)),
				normalized,
				status,
			);
		}

		if (media.length > 0) {
			if (!isPersonalClipperRoute) return status;
			lastMediaStatus = status;
		}

		const allSettled =
			states.length > 0 &&
			!anyInFlight &&
			states.every((state) => SETTLED_STATE_PATTERN.test(state));
		if (allSettled && media.length > 0) return status;

		// Every state reads settled but no media URL we recognize yet — grace
		// period first (URLs propagate late), then return what we have so the
		// caller honestly reports no preview.
		if (allSettled) {
			settledSince ??= Date.now();
			lastSettledStatus = status;
			if (Date.now() - settledSince >= SETTLE_GRACE_MS) return status;
		} else {
			settledSince = null;
			lastSettledStatus = null;
		}
	}

	// The deadline can expire mid-grace: a job that settled in the window's
	// final seconds is still a settled job, not a timeout.
	if (isPersonalClipperRoute && lastMediaStatus !== null)
		return lastMediaStatus;
	if (lastSettledStatus !== null) return lastSettledStatus;

	const failureResult = { deadline: true, state: "processing" };
	const normalized = requireMcpClassification(
		failureResult,
		connectorAiContext(connectorSlug, submittedToolName),
	);
	throw attachConnectorFailure(
		new ProviderJobFailedError(
			"Timed out waiting for the provider to finish generating",
			false,
		),
		normalized,
		failureResult,
	);
}

// MCP results usually carry the provider payload as JSON *stringified*
// inside content[].text — walkers must parse those strings to see the ids
// and states inside.
function tryParseJson(value: string): unknown | null {
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;

	try {
		return JSON.parse(trimmed);
	} catch {
		return null;
	}
}

/** id-looking string values keyed by their lowercased property name. */
function collectIdCandidates(
	value: unknown,
	found = new Map<string, string>(),
	seen = new WeakSet<object>(),
): Map<string, string> {
	if (typeof value === "string") {
		return collectIdCandidates(tryParseJson(value), found, seen);
	}
	if (value === null || typeof value !== "object") return found;
	if (seen.has(value)) return found;
	seen.add(value);

	if (Array.isArray(value)) {
		for (const item of value) collectIdCandidates(item, found, seen);
		return found;
	}

	for (const [key, nested] of Object.entries(value)) {
		if (
			(typeof nested === "string" || typeof nested === "number") &&
			ID_KEY_PATTERN.test(key)
		) {
			if (!found.has(key.toLowerCase())) {
				found.set(key.toLowerCase(), String(nested));
			}
		} else {
			collectIdCandidates(nested, found, seen);
		}
	}

	return found;
}

/** Every status/state-named string anywhere in the result, in walk order. */
function findStateStrings(
	value: unknown,
	found: string[] = [],
	seen = new WeakSet<object>(),
): string[] {
	if (typeof value === "string") {
		return findStateStrings(tryParseJson(value), found, seen);
	}
	if (value === null || typeof value !== "object") return found;
	if (seen.has(value)) return found;
	seen.add(value);

	if (Array.isArray(value)) {
		for (const item of value) findStateStrings(item, found, seen);
		return found;
	}

	for (const [key, nested] of Object.entries(value)) {
		if (/^(status|state)$/i.test(key) && typeof nested === "string") {
			found.push(nested);
		} else {
			findStateStrings(nested, found, seen);
		}
	}

	return found;
}

function safeJsonPreview(value: unknown): string {
	try {
		return JSON.stringify(value).slice(0, 2_000);
	} catch {
		return String(value).slice(0, 2_000);
	}
}

function isMcpToolError(result: unknown): boolean {
	return (
		result !== null &&
		typeof result === "object" &&
		(result as { isError?: unknown }).isError === true
	);
}

/**
 * A submit receipt that carries Higgsfield's "unlim_choice" question and no
 * followable JOB id: the provider is waiting for a plan decision, nothing is
 * rendering. Deliberately stricter than the follow heuristic — an echoed
 * preset_id/soul_id/request_id in the question receipt must not read as a
 * submitted job (following it would poll a nonexistent job for minutes).
 */
const JOB_ID_KEY_PATTERN = /^(?:job_set|jobset|job|generation|task)_?ids?$/i;

function isUnlimChoiceReceipt(result: unknown): boolean {
	if (!safeJsonPreviewFull(result).includes("unlim_choice")) {
		return false;
	}

	for (const key of collectIdCandidates(result).keys()) {
		if (JOB_ID_KEY_PATTERN.test(key)) {
			return false;
		}
	}

	return true;
}

function safeJsonPreviewFull(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return String(value);
	}
}

function mcpErrorText(result: unknown): string | null {
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return null;

	const text = content
		.filter(
			(item): item is { text: string; type: string } =>
				item !== null &&
				typeof item === "object" &&
				(item as { type?: unknown }).type === "text" &&
				typeof (item as { text?: unknown }).text === "string",
		)
		.map((item) => item.text)
		.join("\n")
		.trim();

	return text.length > 0 ? text : null;
}
