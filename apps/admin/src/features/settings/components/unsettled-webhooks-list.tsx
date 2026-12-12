/**
 * Lists the Stripe webhook events that are not processed, newest first, with a Replay button on each.
 * BillingOpsCard renders it in its narrow column, so each event is one stacked block.
 * It calls useUnsettledBillingWebhooksQuery and useReplayBillingWebhookMutation.
 */
import { Link } from "@tanstack/react-router";
import type { AdminUnsettledWebhookEvent } from "@wandit/contracts";
import { Loader2Icon, RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useReplayBillingWebhookMutation } from "@/features/settings/api/settings.mutations";
import { useUnsettledBillingWebhooksQuery } from "@/features/settings/api/settings.queries";
import { isApiClientError } from "@/lib/api-client";

const webhookDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	month: "short",
	year: "numeric",
});

export function UnsettledWebhooksList() {
	const unsettledQuery = useUnsettledBillingWebhooksQuery();
	const replayMutation = useReplayBillingWebhookMutation();

	async function replay(eventId: string) {
		try {
			const result = await replayMutation.mutateAsync(eventId);
			toast.success(`Webhook ${result.eventId} queued for replay.`);
		} catch (error) {
			toast.error(
				isApiClientError(error)
					? error.message
					: "The webhook replay could not be queued. Please try again.",
			);
		}
	}

	return (
		<section
			aria-labelledby="unsettled-webhooks-title"
			className="flex flex-col gap-3"
		>
			<div className="flex flex-col gap-1">
				<h3 id="unsettled-webhooks-title" className="font-medium text-sm">
					Unsettled webhook events
				</h3>
				<p className="text-muted-foreground text-sm">
					Failed events, and received or processing events older than 10
					minutes. The newest 50.
				</p>
			</div>

			{unsettledQuery.isPending ? (
				<div className="flex flex-col gap-2" aria-busy="true">
					<Skeleton className="h-24 w-full" />
					<Skeleton className="h-24 w-full" />
				</div>
			) : unsettledQuery.isError ? (
				<div
					role="alert"
					className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
				>
					<p>The unsettled webhook events could not be loaded.</p>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="w-fit"
						disabled={unsettledQuery.isFetching}
						onClick={() => void unsettledQuery.refetch()}
					>
						<RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
						Retry
					</Button>
				</div>
			) : unsettledQuery.data.events.length === 0 ? (
				<p className="text-muted-foreground text-sm">
					No unsettled webhook events.
				</p>
			) : (
				<ul className="flex flex-col gap-2">
					{unsettledQuery.data.events.map((event) => (
						<UnsettledWebhookItem
							key={event.id}
							event={event}
							isReplaying={
								replayMutation.isPending &&
								replayMutation.variables === event.id
							}
							replayDisabled={replayMutation.isPending}
							onReplay={() => void replay(event.id)}
						/>
					))}
				</ul>
			)}
		</section>
	);
}

type UnsettledWebhookItemProps = {
	event: AdminUnsettledWebhookEvent;
	/** True while the replay request of this event is in flight. */
	isReplaying: boolean;
	/** True while any replay request of the list is in flight. */
	replayDisabled: boolean;
	onReplay: () => void;
};

function UnsettledWebhookItem({
	event,
	isReplaying,
	replayDisabled,
	onReplay,
}: UnsettledWebhookItemProps) {
	return (
		<li className="flex min-w-0 flex-col gap-2 rounded-lg border p-3 text-sm">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant="outline">{event.status}</Badge>
				{event.deadLetteredAt !== null ? (
					<Badge variant="destructive">Dead-lettered</Badge>
				) : null}
				<span className="text-muted-foreground text-xs">
					Attempts: {event.attemptCount}
				</span>
			</div>

			<div className="flex min-w-0 flex-col gap-0.5">
				<p className="break-all font-medium">{event.type}</p>
				<time
					dateTime={event.createdAt}
					className="text-muted-foreground text-xs"
				>
					{webhookDateTimeFormatter.format(new Date(event.createdAt))}
				</time>
			</div>

			<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
				<dt className="text-muted-foreground">Event</dt>
				<dd className="break-all font-mono">{event.id}</dd>
				<dt className="text-muted-foreground">Object</dt>
				<dd className="break-all font-mono">{event.objectId ?? "None"}</dd>
			</dl>

			{event.userId !== null ? (
				<Link
					to="/users/$userId"
					params={{ userId: event.userId }}
					className="w-fit font-medium text-foreground text-xs outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
				>
					Open user
				</Link>
			) : null}

			{event.error !== null ? (
				<p className="break-words text-destructive text-xs">{event.error}</p>
			) : null}

			<Button
				type="button"
				variant="outline"
				size="sm"
				className="w-fit"
				disabled={replayDisabled}
				onClick={onReplay}
			>
				{isReplaying ? (
					<Loader2Icon
						data-icon="inline-start"
						className="animate-spin"
						aria-hidden="true"
					/>
				) : (
					<RotateCcwIcon data-icon="inline-start" aria-hidden="true" />
				)}
				{isReplaying ? "Queueing…" : "Replay"}
			</Button>
		</li>
	);
}
