/**
 * Cost check table: per UTC day and operation, the vendor cost, the credits charged, the margin, and the flags.
 * UsageCostsCard renders it in its "Cost check" tab. A click on a day opens the usage log of that day.
 * It reads useCostCheckQuery for the last 7, 14, 30, or 90 days.
 */
import { RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { type PropsWithChildren, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import type {
	CostCheckFlag,
	CostCheckRow,
	UsageScope,
} from "@/features/conversations/api/conversations.dto";
import { useCostCheckQuery } from "@/features/conversations/api/conversations.queries";
import {
	formatCentiCredits,
	formatConversationCount,
	formatPercent,
	formatUsdMicros,
	titleCaseIdentifier,
} from "@/features/conversations/lib/conversation-formatters";

// The server accepts 1 to 90 days. Two weeks is the server default.
const DAY_OPTIONS = [7, 14, 30, 90] as const;
const DEFAULT_DAYS = 14;
const ROW_SKELETON_KEYS = ["one", "two", "three", "four"] as const;

/** Hover text of each flag: what the admin must check. */
const FLAG_TITLE: Record<CostCheckFlag, string> = {
	negative_margin: "Cost is above the list-price revenue",
	below_ai_anchor: "AI cost per credit is above the anchor",
	below_markup: "Charge is below cost + 20 percent",
	refunded_with_cost: "A refunded call had a vendor cost",
	unpriced_events: "A charged call has no known vendor cost",
	ledger_drift:
		"Event credits and ledger rows differ: a lost ledger write, or a plan refund that a rollover capped",
};

type CostCheckTableProps = {
	scope: UsageScope;
	/** Opens the usage log of one UTC day, for example "2026-11-22". */
	onSelectDay: (day: string) => void;
};

/** The day range lives in this table. The default is 14 days, the same as the server default. */
export function CostCheckTable({ scope, onSelectDay }: CostCheckTableProps) {
	const [days, setDays] = useState<number>(DEFAULT_DAYS);
	const query = useCostCheckQuery({ scope, days });
	// The server sends no ledger columns for a project, because a ledger row belongs to a pool.
	const showsLedger = scope.kind !== "project";

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<p className="text-muted-foreground text-sm">
					Vendor cost and credits charged per UTC day and operation.
				</p>
				<Select
					value={String(days)}
					onValueChange={(value) => {
						const option = DAY_OPTIONS.find(
							(dayCount) => String(dayCount) === value,
						);
						if (option) setDays(option);
					}}
				>
					<SelectTrigger className="w-36" aria-label="Days in the cost check">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{DAY_OPTIONS.map((dayCount) => (
							<SelectItem key={dayCount} value={String(dayCount)}>
								Last {dayCount} days
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			{query.isPending ? (
				<div
					className="space-y-3"
					role="status"
					aria-label="Loading cost check"
				>
					<Skeleton className="h-10 w-full" />
					{ROW_SKELETON_KEYS.map((key) => (
						<Skeleton key={key} className="h-12 w-full" />
					))}
				</div>
			) : query.isError ? (
				<Empty className="min-h-56 border-0 p-6">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<TriangleAlertIcon aria-hidden="true" />
						</EmptyMedia>
						<EmptyTitle>Cost check could not be loaded</EmptyTitle>
						<EmptyDescription>
							{query.error instanceof Error
								? query.error.message
								: "Retry the request to see the cost check."}
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button
							type="button"
							size="sm"
							onClick={() => void query.refetch()}
						>
							<RefreshCwIcon aria-hidden="true" />
							Retry
						</Button>
					</EmptyContent>
				</Empty>
			) : (
				<>
					<dl className="grid gap-3 rounded-lg border bg-muted/20 p-4 text-sm sm:grid-cols-3 lg:grid-cols-6">
						<SummaryItem label="Provider cost">
							{formatUsdMicros(query.data.totals.costUsdMicros)}
						</SummaryItem>
						<SummaryItem label="Credits charged">
							{formatCentiCredits(query.data.totals.chargedCenti)}
						</SummaryItem>
						<SummaryItem label="Revenue at list price">
							{formatUsdMicros(query.data.totals.revenueUsdMicros)}
						</SummaryItem>
						<SummaryItem label="Margin">
							{formatPercent(query.data.totals.marginPct)}
						</SummaryItem>
						<SummaryItem label="Flagged rows">
							{formatConversationCount(query.data.totals.flaggedRows)}
						</SummaryItem>
						<SummaryItem label="AI anchor per credit">
							{formatUsdMicros(query.data.aiUsdMicrosPerCredit)}
						</SummaryItem>
					</dl>
					{query.data.rows.length === 0 ? (
						<p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
							No usage events in this range.
						</p>
					) : (
						<CostCheckRows
							rows={query.data.rows}
							showsLedger={showsLedger}
							onSelectDay={onSelectDay}
						/>
					)}
				</>
			)}
		</div>
	);
}

function CostCheckRows({
	rows,
	showsLedger,
	onSelectDay,
}: {
	rows: CostCheckRow[];
	/** False in the project scope, where the server sends null ledger and promo values. */
	showsLedger: boolean;
	onSelectDay: (day: string) => void;
}) {
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead>Day</TableHead>
					<TableHead>Operation</TableHead>
					<TableHead>Rule</TableHead>
					<TableHead className="text-right">Events</TableHead>
					<TableHead className="text-right">Provider cost</TableHead>
					<TableHead className="text-right">Credits charged</TableHead>
					{showsLedger ? (
						<>
							<TableHead className="text-right">Ledger</TableHead>
							<TableHead className="text-right">Promo part</TableHead>
						</>
					) : null}
					<TableHead className="text-right">Margin</TableHead>
					<TableHead className="text-right">Refunded cost</TableHead>
					<TableHead className="text-right">Unpriced</TableHead>
					<TableHead className="text-right">Open holds</TableHead>
					<TableHead className="text-right">Billed / gateway</TableHead>
					<TableHead>Flags</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{rows.map((row) => {
					// Ledger minus charge. Not 0 means a lost ledger write or a capped plan refund.
					const driftCenti =
						row.ledgerCenti === null
							? null
							: row.ledgerCenti - row.chargedCenti;

					return (
						<TableRow key={`${row.day}:${row.operation}`}>
							<TableCell>
								<Button
									type="button"
									variant="link"
									size="xs"
									className="px-0 font-mono"
									title="Show the usage log of this day"
									onClick={() => onSelectDay(row.day)}
								>
									{row.day}
								</Button>
							</TableCell>
							<TableCell>
								<Badge variant="outline">
									{titleCaseIdentifier(row.operation)}
								</Badge>
							</TableCell>
							<TableCell className="text-muted-foreground text-xs">
								{titleCaseIdentifier(row.costRule)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatConversationCount(row.events)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatUsdMicros(row.costUsdMicros)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatCentiCredits(row.chargedCenti)}
								<p className="text-[10px] text-muted-foreground">
									{formatUsdMicros(row.revenueUsdMicros)} at list price
								</p>
							</TableCell>
							{showsLedger ? (
								<>
									<TableCell className="text-right tabular-nums">
										{formatCentiCredits(row.ledgerCenti)}
										{driftCenti !== null && driftCenti !== 0 ? (
											<p className="text-[10px] text-destructive">
												drift {driftCenti > 0 ? "+" : ""}
												{formatCentiCredits(driftCenti)}
											</p>
										) : null}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatCentiCredits(row.promoCenti)}
									</TableCell>
								</>
							) : null}
							<TableCell className="text-right tabular-nums">
								{formatPercent(row.marginPct)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatUsdMicros(row.refundedCostUsdMicros)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatConversationCount(row.unpricedEvents)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatConversationCount(row.openHolds)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{/* The server sends the proxy sums only for agent_session rows. */}
								{/* Billed is usd_micros: the gateway cost when known, else the table cost. */}
								{row.proxyCatalogUsdMicros === null ? (
									"—"
								) : (
									<>
										{formatUsdMicros(row.proxyCatalogUsdMicros)} /{" "}
										{formatUsdMicros(row.proxyGatewayUsdMicros)}
										<p className="text-[10px] text-muted-foreground">
											{formatConversationCount(row.proxyTablePricedRequests)}{" "}
											table-priced requests
										</p>
									</>
								)}
							</TableCell>
							<TableCell>
								{row.flags.length === 0 ? (
									<span className="text-muted-foreground text-xs">—</span>
								) : (
									<div className="flex flex-wrap gap-1">
										{row.flags.map((flag) => (
											<Badge
												key={flag}
												variant="destructive"
												title={FLAG_TITLE[flag]}
											>
												{titleCaseIdentifier(flag)}
											</Badge>
										))}
									</div>
								)}
							</TableCell>
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}

function SummaryItem({
	label,
	children,
}: PropsWithChildren<{ label: string }>) {
	return (
		<div className="min-w-0">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd className="mt-1 font-medium tabular-nums">{children}</dd>
		</div>
	);
}
