/**
 * Table of admin usage rows: status, cost with provenance, credits, list-price margin, and vendor ids.
 * The chat detail page and UsageCostsCard render it. An agent_session row opens TurnRequestsDrawer.
 * Rows come from the chat calls route or the user, organization, and project usage routes.
 */
import { listPriceMarginPct } from "@wandit/contracts";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { useAdminPermission } from "@/features/auth/lib/permissions";
import type {
	AiCall,
	ProviderRef,
} from "@/features/conversations/api/conversations.dto";
import {
	costProvenanceTitle,
	formatCentiCredits,
	formatConversationCost,
	formatConversationDateTime,
	formatConversationTokenCount,
	formatPercent,
	providerRefLabel,
	titleCaseIdentifier,
} from "@/features/conversations/lib/conversation-formatters";
import { gatewayGenerationUrl } from "@/features/conversations/lib/external-links";
import { ProjectDetailPagination } from "@/features/projects/components/project-detail-pagination";

import { TurnRequestsDrawer } from "./turn-requests-drawer";

// A refund or a failed reconcile needs a look. A reserved hold is not a charge yet.
const STATUS_BADGE_VARIANT: Record<
	AiCall["status"],
	"destructive" | "outline" | "secondary"
> = {
	reserved: "outline",
	settled: "secondary",
	reconciled: "secondary",
	refunded: "destructive",
	reconcile_failed: "destructive",
};

type AiCallStripProps = {
	calls: AiCall[];
	page: number;
	pageSize: number;
	total: number;
	onPageChange: (page: number) => void;
	isFetching?: boolean;
	/** Adds a Project column. The user and organization logs set it; a chat or project log does not. */
	showProject?: boolean;
};

/** One page of usage rows. An agent_session event row gets a Requests button for a role with conversations:read and costs:read. */
export function AiCallStrip({
	calls,
	page,
	pageSize,
	total,
	onPageChange,
	isFetching = false,
	showProject = false,
}: AiCallStripProps) {
	const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
	// The turn requests route needs both permissions. The server checks them again.
	const canReadTurnRequests = useAdminPermission({
		conversations: ["read"],
		costs: ["read"],
	});

	if (calls.length === 0) {
		return (
			<div className="rounded-lg border border-dashed p-8 text-center">
				<p className="font-medium text-sm">No usage rows</p>
				<p className="mt-1 text-muted-foreground text-sm">
					Usage rows appear after a metered operation runs.
				</p>
			</div>
		);
	}

	return (
		<div className="space-y-4" aria-busy={isFetching}>
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Operation</TableHead>
						<TableHead>Model</TableHead>
						<TableHead>Provider</TableHead>
						<TableHead className="text-right">Tokens</TableHead>
						<TableHead className="text-right">Cost</TableHead>
						<TableHead className="text-right">Credits</TableHead>
						<TableHead className="text-right">Margin</TableHead>
						{showProject ? <TableHead>Project</TableHead> : null}
						<TableHead>Ids</TableHead>
						<TableHead>Created</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{calls.map((call) => {
						const cacheAndReasoning = [
							call.cacheReadTokens === null
								? null
								: `${formatConversationTokenCount(call.cacheReadTokens)} cache read`,
							call.cacheWriteTokens === null
								? null
								: `${formatConversationTokenCount(call.cacheWriteTokens)} cache write`,
							call.reasoningTokens === null
								? null
								: `${formatConversationTokenCount(call.reasoningTokens)} reasoning`,
						].filter((segment): segment is string => segment !== null);
						// Only an event row carries the charge. costUsd is decimal USD; the helper reads USD micros.
						const marginPct =
							call.rowKind === "event" &&
							call.costUsd !== null &&
							call.creditsCenti !== null
								? listPriceMarginPct(
										Math.round(call.costUsd * 1_000_000),
										call.creditsCenti,
									)
								: null;
						// The server sets turnId only on an agent_session event row.
						const turnId = canReadTurnRequests ? call.turnId : null;

						return (
							<TableRow key={call.id}>
								<TableCell>
									<div className="flex flex-wrap items-center gap-1">
										<Badge variant="outline">
											{titleCaseIdentifier(call.operation)}
										</Badge>
										<Badge variant={STATUS_BADGE_VARIANT[call.status]}>
											{titleCaseIdentifier(call.status)}
										</Badge>
									</div>
									{call.rowKind === "event" ? null : (
										<p className="mt-1 text-[10px] text-muted-foreground">
											{call.rowKind === "generation"
												? "Gateway generation of the event"
												: "Vendor receipt of the event"}
										</p>
									)}
									{turnId ? (
										<Button
											type="button"
											variant="outline"
											size="xs"
											className="mt-1"
											onClick={() => setSelectedTurnId(turnId)}
										>
											Requests
										</Button>
									) : null}
								</TableCell>
								<TableCell className="max-w-56 truncate font-mono text-xs">
									{call.model ?? "—"}
								</TableCell>
								<TableCell>{call.provider ?? "—"}</TableCell>
								<TableCell className="text-right tabular-nums">
									{formatConversationTokenCount(call.totalTokens)}
									{call.inputTokens !== null || call.outputTokens !== null ? (
										<p className="text-[10px] text-muted-foreground">
											{formatConversationTokenCount(call.inputTokens)} in ·{" "}
											{formatConversationTokenCount(call.outputTokens)} out
										</p>
									) : null}
									{cacheAndReasoning.length > 0 ? (
										<p className="text-[10px] text-muted-foreground">
											{cacheAndReasoning.join(" · ")}
										</p>
									) : null}
								</TableCell>
								<TableCell className="text-right tabular-nums">
									<span className="inline-flex items-center justify-end gap-1.5">
										{formatConversationCost(call.costUsd)}
										{call.costProvenance ? (
											<Badge
												variant="outline"
												className="px-1.5 py-0 font-normal text-[10px] text-muted-foreground"
												title={costProvenanceTitle[call.costProvenance]}
											>
												{call.costProvenance}
											</Badge>
										) : null}
									</span>
								</TableCell>
								<TableCell className="text-right tabular-nums">
									{formatCentiCredits(call.creditsCenti)}
								</TableCell>
								<TableCell className="text-right tabular-nums">
									{formatPercent(marginPct)}
								</TableCell>
								{showProject ? (
									<TableCell
										className="max-w-48 truncate"
										title={call.projectId ?? undefined}
									>
										{call.projectName ?? call.projectId ?? "—"}
									</TableCell>
								) : null}
								<TableCell>
									{call.providerRefs.length === 0 ? (
										<span className="text-muted-foreground text-xs">—</span>
									) : (
										<ul className="space-y-1">
											{call.providerRefs.map((providerRef) => (
												<li key={`${providerRef.kind}:${providerRef.id}`}>
													<ProviderRefItem providerRef={providerRef} />
												</li>
											))}
										</ul>
									)}
								</TableCell>
								<TableCell>
									<time dateTime={call.createdAt}>
										{formatConversationDateTime(call.createdAt)}
									</time>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<ProjectDetailPagination
				page={page}
				pageSize={pageSize}
				total={total}
				onPageChange={onPageChange}
			/>
			<TurnRequestsDrawer
				turnId={selectedTurnId}
				onOpenChange={(open) => {
					if (!open) setSelectedTurnId(null);
				}}
			/>
		</div>
	);
}

/** Vendor console link of one id. Null when the admin has no link for that vendor. */
function providerRefUrl(providerRef: ProviderRef): string | null {
	switch (providerRef.kind) {
		case "gateway_generation":
			return gatewayGenerationUrl(providerRef.id);
		case "supabase_project":
			return `https://supabase.com/dashboard/project/${encodeURIComponent(providerRef.id)}`;
		default:
			return null;
	}
}

function ProviderRefItem({ providerRef }: { providerRef: ProviderRef }) {
	const url = providerRefUrl(providerRef);

	return (
		<div className="min-w-0">
			<p className="text-[10px] text-muted-foreground">
				{providerRefLabel[providerRef.kind]}
			</p>
			{url ? (
				<a
					href={url}
					target="_blank"
					rel="noreferrer"
					className="inline-flex items-center gap-1 break-all font-mono text-primary text-xs underline-offset-4 hover:underline"
				>
					{providerRef.id}
					<ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
				</a>
			) : (
				<p className="break-all font-mono text-xs">{providerRef.id}</p>
			)}
		</div>
	);
}
