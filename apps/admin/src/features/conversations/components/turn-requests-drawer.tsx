/**
 * Side panel with the LLM proxy requests of one V2 builder turn and the cost sums of the turn.
 * AiCallStrip renders it once and opens it from the Requests button of an agent_session row.
 * It reads useTurnRequestsQuery, 50 requests per page.
 */
import { ExternalLinkIcon } from "lucide-react";
import { type PropsWithChildren, useState } from "react";

import { Badge } from "@/components/ui/badge";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import type { TurnRequest } from "@/features/conversations/api/conversations.dto";
import { useTurnRequestsQuery } from "@/features/conversations/api/conversations.queries";
import {
	formatCentiCredits,
	formatConversationCount,
	formatConversationDateTime,
	formatConversationTokenCount,
	formatUsdMicros,
	titleCaseIdentifier,
} from "@/features/conversations/lib/conversation-formatters";
import { gatewayGenerationUrl } from "@/features/conversations/lib/external-links";
import { ProjectDetailPagination } from "@/features/projects/components/project-detail-pagination";

const TURN_REQUESTS_PAGE_SIZE = 50;
const SUMMARY_SKELETON_KEYS = [
	"status",
	"credits",
	"requests",
	"billed",
	"gateway",
	"table-priced",
] as const;

type TurnRequestsDrawerProps = {
	/** `builder_turns` id of the open turn. Null closes the panel. */
	turnId: string | null;
	onOpenChange: (open: boolean) => void;
};

/** Open while turnId is set. The close button and the overlay call onOpenChange(false). */
export function TurnRequestsDrawer({
	turnId,
	onOpenChange,
}: TurnRequestsDrawerProps) {
	return (
		<Sheet open={turnId !== null} onOpenChange={onOpenChange}>
			<SheetContent className="w-full overflow-y-auto sm:max-w-6xl">
				<SheetHeader className="border-b">
					<SheetTitle>Turn requests</SheetTitle>
					<SheetDescription>
						LLM proxy requests of one builder turn, oldest first.
					</SheetDescription>
				</SheetHeader>
				<div className="px-4 pb-6">
					{/* The key gives each turn its own page state and query observer. */}
					{turnId ? <TurnRequestsContent key={turnId} turnId={turnId} /> : null}
				</div>
			</SheetContent>
		</Sheet>
	);
}

function TurnRequestsContent({ turnId }: { turnId: string }) {
	const [page, setPage] = useState(1);
	const query = useTurnRequestsQuery({
		turnId,
		page,
		pageSize: TURN_REQUESTS_PAGE_SIZE,
	});

	if (query.isPending) {
		return <TurnRequestsSkeleton />;
	}

	if (query.isError) {
		return (
			<div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
				<p className="font-medium text-sm">Requests could not be loaded</p>
				<p className="mt-1 text-muted-foreground text-sm">
					{query.error instanceof Error
						? query.error.message
						: "Retry after closing this panel."}
				</p>
			</div>
		);
	}

	const { turn, items } = query.data;
	// usd_micros holds the gateway cost when known, else the table cost.
	// So billed minus gateway is the part that only the price table priced.
	const tablePricedUsdMicros = turn.catalogUsdMicros - turn.gatewayUsdMicros;

	return (
		<div className="space-y-5" aria-busy={query.isFetching}>
			<dl className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
				<SummaryField label="Status">
					<Badge variant="outline">{titleCaseIdentifier(turn.status)}</Badge>
				</SummaryField>
				<SummaryField label="Credits">
					{formatCentiCredits(turn.creditsCenti)}
				</SummaryField>
				<SummaryField label="Requests">
					{formatConversationCount(turn.requestCount)}
				</SummaryField>
				<SummaryField label="Billed cost (gateway, else table)">
					{formatUsdMicros(turn.catalogUsdMicros)}
				</SummaryField>
				<SummaryField label="Gateway cost">
					{formatUsdMicros(turn.gatewayUsdMicros)}
				</SummaryField>
				<SummaryField label="Table-priced part">
					{formatUsdMicros(tablePricedUsdMicros)}
				</SummaryField>
				<SummaryField label="Trigger compute">
					{formatUsdMicros(turn.computeUsdMicros)}
				</SummaryField>
				<SummaryField label="Trigger run" mono>
					{turn.triggerRunId ?? "—"}
				</SummaryField>
			</dl>

			<RequestsTable items={items} />

			<ProjectDetailPagination
				page={query.data.page}
				pageSize={query.data.pageSize}
				total={query.data.total}
				onPageChange={setPage}
			/>
		</div>
	);
}

function RequestsTable({ items }: { items: TurnRequest[] }) {
	if (items.length === 0) {
		return (
			<p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
				This turn sent no request through the LLM proxy.
			</p>
		);
	}

	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead>Time</TableHead>
					<TableHead>Status</TableHead>
					<TableHead>Model</TableHead>
					<TableHead>Provider</TableHead>
					<TableHead className="text-right">Tokens</TableHead>
					<TableHead className="text-right">Billed</TableHead>
					<TableHead className="text-right">Gateway</TableHead>
					<TableHead className="text-right">Latency</TableHead>
					<TableHead>Generation</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((request) => {
					// Only a gateway generation id (gen_...) has a gateway log. Other ids are provider request ids.
					const gatewayUrl = request.upstreamRequestId?.startsWith("gen_")
						? gatewayGenerationUrl(request.upstreamRequestId)
						: null;

					return (
						<TableRow key={request.id}>
							<TableCell>
								<time dateTime={request.createdAt}>
									{formatConversationDateTime(request.createdAt)}
								</time>
							</TableCell>
							<TableCell>
								<Badge
									variant={
										request.status === "ok" ? "secondary" : "destructive"
									}
								>
									{titleCaseIdentifier(request.status)}
								</Badge>
								{request.reason ? (
									<p className="mt-1 font-mono text-[10px] text-muted-foreground">
										{request.reason}
									</p>
								) : null}
							</TableCell>
							<TableCell className="max-w-48 truncate font-mono text-xs">
								{request.model ?? "—"}
							</TableCell>
							<TableCell>
								{request.provider ?? "—"}
								{request.gatewayProvider ? (
									<p className="text-[10px] text-muted-foreground">
										via {request.gatewayProvider}
									</p>
								) : null}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								<p>
									{formatConversationTokenCount(request.inputTokens)} in ·{" "}
									{formatConversationTokenCount(request.outputTokens)} out
								</p>
								<p className="text-[10px] text-muted-foreground">
									{formatConversationTokenCount(request.cacheReadTokens)} cache
									read ·{" "}
									{formatConversationTokenCount(request.cacheWriteTokens)} cache
									write
								</p>
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatUsdMicros(request.catalogUsdMicros)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatUsdMicros(request.gatewayUsdMicros)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{request.latencyMs === null
									? "—"
									: `${formatConversationCount(request.latencyMs)} ms`}
							</TableCell>
							<TableCell className="max-w-56">
								{gatewayUrl ? (
									<a
										href={gatewayUrl}
										target="_blank"
										rel="noreferrer"
										className="inline-flex items-center gap-1 break-all font-mono text-primary text-xs underline-offset-4 hover:underline"
									>
										{request.upstreamRequestId}
										<ExternalLinkIcon
											aria-hidden="true"
											className="size-3 shrink-0"
										/>
									</a>
								) : (
									<span className="break-all font-mono text-xs">
										{request.upstreamRequestId ?? "—"}
									</span>
								)}
							</TableCell>
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}

function SummaryField({
	label,
	mono = false,
	children,
}: PropsWithChildren<{ label: string; mono?: boolean }>) {
	return (
		<div className="min-w-0">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd
				className={
					mono
						? "mt-1 break-all font-mono text-xs"
						: "mt-1 text-sm tabular-nums"
				}
			>
				{children}
			</dd>
		</div>
	);
}

function TurnRequestsSkeleton() {
	return (
		<div className="space-y-5" role="status" aria-label="Loading requests">
			<div className="grid gap-4 sm:grid-cols-3">
				{SUMMARY_SKELETON_KEYS.map((key) => (
					<div key={key} className="space-y-2">
						<Skeleton className="h-3 w-20" />
						<Skeleton className="h-4 w-full" />
					</div>
				))}
			</div>
			<Skeleton className="h-48 w-full" />
		</div>
	);
}
