/**
 * TanStack Router route for the admin conversation inspector (`/chats/$chatId`).
 * Validates the optional `?messageId=` search param used by feedback deep links.
 * Delegates rendering to `ChatDetailPage` behind `conversations:read`.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { RequireAdminPermission } from "@/features/auth/components/require-admin-permission";
import { ChatDetailPage } from "@/features/conversations/pages/chat-detail-page";

const chatDetailSearchSchema = z.object({
	messageId: z.string().trim().min(1).max(128).optional().catch(undefined),
});

export const Route = createFileRoute("/_dashboard/chats/$chatId")({
	validateSearch: chatDetailSearchSchema,
	component: ChatDetailRoute,
	head: () => ({
		meta: [{ title: "Conversation inspector | Wandit Admin" }],
	}),
});

function ChatDetailRoute() {
	const { chatId } = Route.useParams();
	const { messageId } = Route.useSearch();

	return (
		<RequireAdminPermission permission={{ conversations: ["read"] }}>
			<ChatDetailPage chatId={chatId} targetMessageId={messageId} />
		</RequireAdminPermission>
	);
}
