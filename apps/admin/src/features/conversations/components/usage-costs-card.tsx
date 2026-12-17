/**
 * "Costs" card of the user, organization, and project pages, with the tabs "Cost check" and "Usage log".
 * The pages render it only for a role with costs:read. A day in the cost check opens the log of that day.
 * It renders CostCheckTable and AiCallStrip, and reads useUsageQuery.
 */
import { CircleDollarSignIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { UsageScope } from "@/features/conversations/api/conversations.dto";
import { useUsageQuery } from "@/features/conversations/api/conversations.queries";

import { AiCallStrip } from "./ai-call-strip";
import { CostCheckTable } from "./cost-check-table";

const USAGE_PAGE_SIZE = 20;
const USAGE_SKELETON_KEYS = ["one", "two", "three", "four"] as const;

type UsageCostsTab = "check" | "log";

type UsageCostsCardProps = {
	scope: UsageScope;
};

/**
 * Vendor cost and credits charged of one pool or project. The tab and the selected day live in this card.
 * Callers give it key={scope.id}: the router keeps the page mounted when only the id param changes.
 */
export function UsageCostsCard({ scope }: UsageCostsCardProps) {
	const [activeTab, setActiveTab] = useState<UsageCostsTab>("check");
	const [selectedDay, setSelectedDay] = useState<string | undefined>();

	return (
		<Card className="gap-0 shadow-none">
			<Tabs
				value={activeTab}
				onValueChange={(value) =>
					setActiveTab(value === "log" ? "log" : "check")
				}
				className="gap-0"
			>
				<CardHeader className="gap-4 border-b">
					<div className="flex items-center gap-3">
						<div className="flex size-9 items-center justify-center rounded-lg bg-muted text-muted-foreground">
							<CircleDollarSignIcon aria-hidden="true" className="size-4" />
						</div>
						<div className="space-y-1">
							<CardTitle>Costs</CardTitle>
							<CardDescription>
								What each vendor cost and what the payer paid, with the vendor
								ids.
							</CardDescription>
						</div>
					</div>
					<TabsList variant="line">
						<TabsTrigger value="check">Cost check</TabsTrigger>
						<TabsTrigger value="log">Usage log</TabsTrigger>
					</TabsList>
				</CardHeader>

				{/* forceMount keeps the day range of the cost check when the admin opens the log and comes back. */}
				<TabsContent
					value="check"
					forceMount
					className="mt-0 data-[state=inactive]:hidden"
				>
					<CardContent className="py-6">
						<CostCheckTable
							scope={scope}
							onSelectDay={(day) => {
								setSelectedDay(day);
								setActiveTab("log");
							}}
						/>
					</CardContent>
				</TabsContent>

				<TabsContent value="log" className="mt-0">
					<CardContent className="py-6">
						{/* The key starts a new day at page 1. */}
						<UsageLog
							key={selectedDay ?? "all-days"}
							scope={scope}
							day={selectedDay}
							onClearDay={() => setSelectedDay(undefined)}
						/>
					</CardContent>
				</TabsContent>
			</Tabs>
		</Card>
	);
}

function UsageLog({
	scope,
	day,
	onClearDay,
}: {
	scope: UsageScope;
	/** One UTC day from the cost check, for example "2026-11-22". Undefined lists all days. */
	day: string | undefined;
	onClearDay: () => void;
}) {
	const [page, setPage] = useState(1);
	const usageQuery = useUsageQuery({
		scope,
		day,
		page,
		pageSize: USAGE_PAGE_SIZE,
	});

	return (
		<div className="space-y-4">
			{day ? (
				<div className="flex flex-wrap items-center gap-2 text-sm">
					<span className="text-muted-foreground">
						UTC day <span className="font-mono text-foreground">{day}</span>
					</span>
					<Button
						type="button"
						variant="outline"
						size="xs"
						onClick={onClearDay}
					>
						<XIcon aria-hidden="true" />
						Clear day
					</Button>
				</div>
			) : null}

			{usageQuery.isPending ? (
				<div className="space-y-3" role="status" aria-label="Loading usage log">
					<Skeleton className="h-10 w-full" />
					{USAGE_SKELETON_KEYS.map((key) => (
						<Skeleton key={key} className="h-14 w-full" />
					))}
				</div>
			) : usageQuery.isError ? (
				<Empty className="min-h-56 border-0 p-6">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<CircleDollarSignIcon aria-hidden="true" />
						</EmptyMedia>
						<EmptyTitle>Usage log could not be loaded</EmptyTitle>
						<EmptyDescription>
							{usageQuery.error instanceof Error
								? usageQuery.error.message
								: "Retry the request to see the usage log."}
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button
							type="button"
							size="sm"
							onClick={() => void usageQuery.refetch()}
						>
							<RefreshCwIcon aria-hidden="true" />
							Retry
						</Button>
					</EmptyContent>
				</Empty>
			) : (
				<AiCallStrip
					calls={usageQuery.data.items}
					page={usageQuery.data.page}
					pageSize={usageQuery.data.pageSize}
					total={usageQuery.data.total}
					onPageChange={setPage}
					isFetching={usageQuery.isFetching}
					// A pool log mixes projects. A project log has one project.
					showProject={scope.kind !== "project"}
				/>
			)}
		</div>
	);
}
