/**
 * TextPart uses this renderer for prompts and live replies.
 * User text stays plain. Streamdown formats the assistant reply.
 */

import type { ChatMessage, MessageRole } from "@wandit/contracts";
import remarkBreaks from "remark-breaks";
import { defaultRemarkPlugins, Streamdown } from "streamdown";

import { Spark } from "@/components/logo";

// Custom remarkPlugins REPLACE Streamdown's defaults (GFM tables included),
// so re-spread them and append remark-breaks: single newlines become hard
// breaks (chat convention, and what all the pre-Markdown history written as
// plain text expects).
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), remarkBreaks];

/** Concatenate the text of every `{ type: "text", text }` part; ignore rest. */
export function extractMessageText(parts: ChatMessage["parts"]): string {
	let text = "";
	for (const part of parts) {
		if (
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text"
		) {
			const value = (part as { text?: unknown }).text;
			if (typeof value === "string") text += value;
		}
	}
	return text;
}

/** The typing indicator and the final reply share the same byline. */
export function WanditMessageHeader({ meta }: { meta?: string }) {
	return (
		<div className="mb-2 flex items-center gap-2">
			<span className="grid size-[22px] shrink-0 place-items-center rounded-[7px] bg-night shadow-key dark:bg-muted dark:shadow-none dark:ring-1 dark:ring-white/10">
				<Spark className="size-3.5 text-spark" />
			</span>
			<span className="font-bold font-grotesk text-foreground text-sm">
				Wandit
			</span>
			{meta ? (
				<span className="ms-auto text-muted-foreground text-xs">{meta}</span>
			) : null}
		</div>
	);
}

/** A reply can continue across tool results without another byline. */
export function RealChatMessage({
	messageRole,
	text,
	isStreaming = false,
	showHeader = true,
}: {
	messageRole: MessageRole;
	text: string;
	isStreaming?: boolean;
	/** In the workspace thread the turn wrapper renders one header for the
	 * whole message; standalone renders (history, tests) keep their own. */
	showHeader?: boolean;
}) {
	if (!text && !isStreaming) return null;

	if (messageRole === "user") {
		return (
			<div className="flex justify-end">
				<div
					dir="auto"
					className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-ee-[5px] bg-bubble px-3.5 py-2.5 text-foreground text-sm leading-relaxed [overflow-wrap:anywhere]"
				>
					{text}
				</div>
			</div>
		);
	}

	return (
		<div>
			{showHeader ? <WanditMessageHeader /> : null}
			<Streamdown
				dir="auto"
				mode="streaming"
				isAnimating={isStreaming}
				caret="block"
				remarkPlugins={REMARK_PLUGINS}
				// Long tables cap at ~10 visible rows and scroll internally (the
				// header stays pinned); the full set lives behind the toolbar's
				// fullscreen control. Short tables render whole, unchanged. The
				// fullscreen overlay portals to <body>, outside this scope.
				className="flex flex-col gap-2.5 text-foreground/90 text-sm leading-[1.6] [overflow-wrap:anywhere] [&_[data-streamdown=inline-code]]:rounded-md [&_[data-streamdown=inline-code]]:bg-muted [&_[data-streamdown=link]]:text-ember-text [&_[data-streamdown=list-item]]:py-0 [&_[data-streamdown=strong]]:font-semibold [&_[data-streamdown=table-header]]:sticky [&_[data-streamdown=table-header]]:top-0 [&_[data-streamdown=table-header]]:z-[1] [&_[data-streamdown=table-header]]:bg-muted [&_[data-streamdown=table-header]]:shadow-[0_1px_0_0_var(--color-border)] [&_[data-streamdown=table-wrapper]>div:last-child]:max-h-[420px] [&_[data-streamdown=unordered-list]>li]:marker:text-ember dark:[&_[data-streamdown=unordered-list]>li]:marker:text-spark [&_ol]:space-y-1 [&_table]:my-1 [&_ul]:space-y-1"
			>
				{text}
			</Streamdown>
		</div>
	);
}
