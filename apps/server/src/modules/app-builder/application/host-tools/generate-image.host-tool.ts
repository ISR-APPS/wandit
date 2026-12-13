/**
 * The `generate_image` host tool of the builder turn (WANDIT-169).
 * `BuilderHostToolRegistry` builds it once per turn; the harness calls it
 * in the task process so image generation, billing, and R2 writes stay
 * out of the sandbox. It reuses the V1 `generateBuildImage` pipeline and
 * copies the V1 child-hold helpers, which are private to
 * `site-builder-agent.ts`.
 */
import { posix } from "node:path";

import {
	type GenerateImageHostToolInput,
	type GenerateImageHostToolOutput,
	generateImageHostToolInputSchema,
} from "@wandit/contracts";
import { type Tool, tool } from "ai";

import {
	EXTENSION_BY_MEDIA_TYPE,
	generateBuildImage,
} from "../../../ai-chat/agent/site-builder/generate-image";
import { redactProviderText } from "../../../ai-errors/domain";
import type { MeteringSubject } from "../../../credits/domain/credit-owner";
import {
	type MeasuredOperationReservation,
	measuredDirectSettlement,
	measuredReserveCredits,
	reservationTermsFromEvent,
} from "../../../metering/application/services/fixed-operation-billing";
import type { MeteringService } from "../../../metering/application/services/metering.service";
import type { MeasuredCostEstimateInput } from "../../../metering/application/services/model-pricing.service";
import {
	fixedGenerationStepUsage,
	type GatewayGenerationMetadata,
	hasGatewayGenerationMetadata,
} from "../../../metering/domain/gateway-metering";
import type { HostToolContext } from "../../domain/ports/host-tools";

/**
 * The `MeteringService` slice that `BuilderHostToolRegistry` hands the billed host tools; specs fake it.
 * The image tool uses it. `capture_site` and `web_search` also call `refundWithProviderCost`.
 */
export type HostToolMetering = Pick<
	MeteringService,
	| "captureGeneration"
	| "estimateMeasuredCost"
	| "refund"
	| "refundWithProviderCost"
	| "reserve"
	| "settle"
	| "usdMicrosPerCredit"
>;

/**
 * Hard cap of `generate_image` calls in one builder turn. A full app needs many
 * images, so the cap is high. It only stops a runaway loop that spends the user's credits.
 */
export const BUILDER_MAX_IMAGES_PER_TURN = 30;

/** What the registry hands the image tool factory. */
export type GenerateImageHostToolDeps = {
	metering: HostToolMetering;
	/** Gateway id for new images, `BUILDER_IMAGE_MODEL` in builder-turn.deps.ts. */
	imageModel: string;
	/** Gateway id for calls with `sourceImageUrls`, `BUILDER_IMAGE_EDIT_MODEL` in builder-turn.deps.ts. */
	imageEditModel: string;
	/** Spec seam; the default is the real gateway pipeline. */
	generateImage?: typeof generateBuildImage;
	logger: Pick<Console, "info" | "warn">;
};

/**
 * Builds the AI SDK tool the harness sees. The image budget counter is a
 * closure here because the registry calls this factory once per turn.
 */
export function createGenerateImageTool(
	deps: GenerateImageHostToolDeps,
	context: HostToolContext,
): Tool<GenerateImageHostToolInput, GenerateImageHostToolOutput> {
	const generateImage = deps.generateImage ?? generateBuildImage;
	let imageSequence = 0;

	return tool({
		description:
			"Generate ONE image and write it into the project. Use it for the " +
			"images that the design needs. Examples: a hero photo, a section " +
			"photo, an illustration, sign-in art, onboarding art. For the " +
			"user's real product, place, or people, ask for the user's photos " +
			"first and offer generated images as the other choice. When the " +
			"user picks them or asks for placeholders, make them. To put the " +
			"user's photo in a new scene, edit it with sourceImageUrls. An " +
			"image of the user always wins over a " +
			"generated one. Never text, logos or watermarks inside an image. " +
			"`path` is project-relative and must start with public/ or " +
			"src/assets/. A web app: Vite serves public/images/x.png at " +
			"/images/x.png. A mobile app: write to src/assets/ and load the " +
			"returned path with require(). Returns the hosted URL and the " +
			"final path. The extension can change: use the returned path. " +
			`Max ${BUILDER_MAX_IMAGES_PER_TURN} attempts per turn; on ` +
			"unavailable/failed, build CSS/SVG art instead.",
		inputSchema: generateImageHostToolInputSchema,
		execute: async (
			{ aspect, path, prompt, sourceImageUrls },
			{ abortSignal },
		): Promise<GenerateImageHostToolOutput> => {
			const startedAt = Date.now();
			const finish = (
				output: GenerateImageHostToolOutput,
			): GenerateImageHostToolOutput => {
				deps.logger.info("host-tool.generate_image", {
					durationMs: Date.now() - startedAt,
					status: output.status,
					turnId: context.turnId,
				});
				return output;
			};

			// The path is the only sandbox write target the model picks, so it
			// is checked before any credit moves.
			if (posix.isAbsolute(path) || path.split("/").includes("..")) {
				return finish({
					message: "path must be relative without .. segments",
					status: "failed",
				});
			}
			const normalizedPath = posix.normalize(path);
			if (
				!normalizedPath.startsWith("public/") &&
				!normalizedPath.startsWith("src/assets/")
			) {
				return finish({
					message: "path must start with public/ or src/assets/",
					status: "failed",
				});
			}
			// A path that ends in "/" names a directory; the extension rewrite would write a hidden ".png" file.
			if (normalizedPath.endsWith("/")) {
				return finish({ message: "path must name a file", status: "failed" });
			}

			if (imageSequence >= BUILDER_MAX_IMAGES_PER_TURN) {
				return finish({
					message: `Image budget exhausted (${BUILDER_MAX_IMAGES_PER_TURN} per turn)`,
					status: "failed",
				});
			}
			// One step's tool calls run concurrently; the slot is taken before
			// the first await so parallel calls cannot share an index.
			imageSequence += 1;
			const index = imageSequence;

			if (context.holdEventId === null) {
				return finish({ message: "billing unavailable", status: "failed" });
			}

			// A call with source photos is billed at the edit model's price.
			const model =
				sourceImageUrls !== undefined && sourceImageUrls.length > 0
					? deps.imageEditModel
					: deps.imageModel;
			let childEventId: string | null = null;
			let holdFinalized = false;

			try {
				const childReservation = await reserveMeasuredChild(deps.metering, {
					attemptRef: `${context.turnId}:image:${index}`,
					estimate: { count: 1, kind: "image", modelId: model },
					// One key per turn and image index: a task retry replays the same reservation instead of a second hold.
					idempotencyKey: `builder-turn-image:${context.turnId}:${index}`,
					model,
					parentEventId: context.holdEventId,
					projectId: context.projectId,
					subject: context.subject,
				});
				const childEvent = childReservation.event;
				childEventId = childEvent.id;
				let generationCaptured = false;

				const result = await generateImage({
					...(abortSignal ? { abortSignal } : {}),
					aspect,
					attemptId: context.turnId,
					imageEditModel: deps.imageEditModel,
					imageModel: deps.imageModel,
					index,
					metering: {
						operation: "image",
						organizationId: context.subject.organizationId ?? null,
						userId: context.subject.actorUserId,
					},
					onProviderGeneration: async (
						generation: GatewayGenerationMetadata,
					) => {
						await captureRequiredGeneration(deps.metering, childEvent.id, {
							providerMetadata: generation.providerMetadata,
							stepUsage: fixedGenerationStepUsage(generation.usage, 1),
						});
						generationCaptured = true;
					},
					projectId: context.projectId,
					prompt,
					...(sourceImageUrls !== undefined && sourceImageUrls.length > 0
						? { sourceImageUrls }
						: {}),
				});

				if (result.status !== "generated") {
					if (hasGatewayGenerationMetadata(result)) {
						// The provider finished work before the failure; the customer
						// pays the completed units and the rest is refunded.
						const providerUnits =
							"providerUnits" in result && result.providerUnits === 1 ? 1 : 0;
						if (!generationCaptured) {
							await captureRequiredGeneration(deps.metering, childEvent.id, {
								providerMetadata: result.providerMetadata,
								stepUsage: fixedGenerationStepUsage(
									result.usage,
									providerUnits,
									providerUnits === 0 ? "refunded_failure" : undefined,
								),
							});
						}
						await deps.metering.settle(childEvent.id, {
							...measuredDirectSettlement(childReservation.reservation, {
								completedUnits: providerUnits,
							}),
							model: result.model,
							rawUsage: result.usage ?? null,
						});
						holdFinalized = true;
					} else {
						await deps.metering.refund(
							childEvent.id,
							"builder_turn_image_failed",
						);
						holdFinalized = true;
					}
					// A provider body can echo a source photo URL, a credential, or a full HTML page.
					return finish({
						message: redactProviderText(result.message).slice(0, 4096),
						status: result.status,
					});
				}

				// The project file extension must match the stored media type;
				// a wrong extension makes the browser read the bytes wrong.
				const extension = EXTENSION_BY_MEDIA_TYPE[result.mediaType] ?? "png";
				const finalPath = `${normalizedPath.slice(
					0,
					normalizedPath.length - posix.extname(normalizedPath).length,
				)}.${extension}`;
				// Write into the sandbox before settling the hold so a sandbox failure
				// releases credits in the catch block instead of charging for a lost file.
				// LIMIT: each generated image also goes into git, at most 30 files per turn, and code.storage keeps it for the life of the project. The image price pays for the model only. Upgrade: reference the R2 URL and keep the file out of git.
				await context.sandbox.writeFiles([
					{
						content: Buffer.from(result.imageBase64, "base64"),
						path: posix.join(context.sandbox.workspaceDir, finalPath),
					},
				]);

				if (!generationCaptured) {
					await captureRequiredGeneration(deps.metering, childEvent.id, {
						providerMetadata: result.providerMetadata,
						stepUsage: fixedGenerationStepUsage(result.usage, 1),
					});
				}
				await deps.metering.settle(childEvent.id, {
					...measuredDirectSettlement(childReservation.reservation),
					model: result.model,
					rawUsage: result.usage ?? null,
				});
				holdFinalized = true;

				return finish({
					height: result.height,
					path: finalPath,
					status: "generated",
					url: result.url,
					width: result.width,
				});
			} catch (error) {
				deps.logger.warn("host-tool.generate_image.failed", {
					message: error instanceof Error ? error.message : String(error),
					turnId: context.turnId,
				});
				if (childEventId !== null && !holdFinalized) {
					try {
						await deps.metering.refund(
							childEventId,
							"builder_turn_image_failed",
						);
					} catch (refundError) {
						// Refund failed after a generation or sandbox error; log context for reconciliation.
						deps.logger.warn("host-tool.generate_image.refund-failed", {
							childEventId,
							message:
								refundError instanceof Error
									? refundError.message
									: String(refundError),
							turnId: context.turnId,
						});
					}
				}
				return finish({
					message:
						childEventId === null
							? "billing unavailable"
							: "Image generation failed. Try once more or use CSS/SVG art.",
					status: "failed",
				});
			}
		},
	});
}

/**
 * One child hold under the turn's `builder-turn:<turnId>` event. The
 * reservation terms come back from the durable event so a replay keeps
 * the reserved price.
 */
async function reserveMeasuredChild(
	metering: HostToolMetering,
	input: {
		attemptRef: string;
		estimate: MeasuredCostEstimateInput;
		idempotencyKey: string;
		model: string;
		parentEventId: string;
		/** Project of the turn. Every V2 metering event names its project, the image child too. */
		projectId: string;
		subject: MeteringSubject;
	},
): Promise<{
	event: Awaited<ReturnType<HostToolMetering["reserve"]>>;
	reservation: MeasuredOperationReservation;
}> {
	const quote = await metering.estimateMeasuredCost(input.estimate);
	const estimatedCostUsdMicros = quote?.costUsdMicros ?? null;
	const event = await metering.reserve("image", input.subject, {
		attemptRef: input.attemptRef,
		credits: measuredReserveCredits(
			"image",
			1,
			estimatedCostUsdMicros,
			metering.usdMicrosPerCredit,
		),
		estimatedCostUsdMicros,
		idempotencyKey: input.idempotencyKey,
		measuredTerms: { estimatedUnitUsdMicros: estimatedCostUsdMicros, units: 1 },
		model: input.model,
		parentEventId: input.parentEventId,
		projectId: input.projectId,
	});

	return {
		event,
		reservation: {
			credits: event.reservedCredits,
			eventId: event.id,
			operation: "image",
			referenceId: input.attemptRef,
			replay: "none",
			terms: reservationTermsFromEvent(event),
			units: 1,
		},
	};
}

/**
 * Persists the gateway generation ref on the child event. The ref is the
 * only proof the provider did billable work, so a dropped write retries.
 */
async function captureRequiredGeneration(
	metering: HostToolMetering,
	eventId: string,
	capture: Parameters<HostToolMetering["captureGeneration"]>[1],
): Promise<void> {
	let lastError: unknown;

	// Three tries: one transient gateway or database error must not lose the billing proof.
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			const generationRef = await metering.captureGeneration(eventId, capture);

			if (!generationRef) {
				throw new Error("AI Gateway generation id is missing");
			}

			return;
		} catch (error) {
			lastError = error;
		}
	}

	throw lastError;
}
