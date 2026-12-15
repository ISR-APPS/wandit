/**
 * Converts a database message row into the API message shape.
 * Called by `ChatService` and `ChatHistoryService`.
 * Strips raw AI model identifiers from metadata and tool outputs before returning JSON.
 */
import type { ChatMessage, MessagePart } from "@wandit/contracts";
// Drizzle can infer the TypeScript row type from the table schema.
import type { messages } from "@wandit/db/schema/chats";
import { z } from "zod";

// Type of one row from the messages table.
export type MessageRow = typeof messages.$inferSelect;

const rawMetadataSchema = z.record(z.string(), z.unknown());
const rawPartSchema = z.looseObject({
	type: z.string(),
});
const generatePagePartSchema = z.looseObject({
	output: z.looseObject({
		builderModel: z.string(),
	}),
	type: z.literal("tool-generate_page"),
});

/** Converts one DB message row to one API message with internal model ids stripped. */
export function mapMessageRow(row: MessageRow): ChatMessage {
	const parsedMeta = rawMetadataSchema.safeParse(row.metadata);
	// Security: never expose raw model, provider, or gateway ids in user-facing chat metadata.
	const metadata = parsedMeta.success
		? (() => {
				const {
					model: _model,
					provider: _provider,
					gatewayGenerationId: _gatewayGenerationId,
					...rest
				} = parsedMeta.data;
				return rest;
			})()
		: null;
	const parsedParts = z.array(rawPartSchema).safeParse(row.parts);
	const parts: MessagePart[] = parsedParts.success
		? parsedParts.data.map(stripPartModelFields)
		: [];
	return {
		chatId: row.chatId,
		// Send dates as strings over JSON.
		createdAt: row.createdAt.toISOString(),
		id: row.id,
		metadata,
		parts,
		role: row.role,
		seq: row.seq,
	};
}

/** Strips `builderModel` from `tool-generate_page` outputs so V1 history never exposes model ids. */
function stripPartModelFields(part: MessagePart): MessagePart {
	const parsed = generatePagePartSchema.safeParse(part);
	if (!parsed.success) {
		return part;
	}
	const { builderModel: _builderModel, ...safeOutput } = parsed.data.output;
	return {
		...part,
		output: safeOutput,
	};
}
