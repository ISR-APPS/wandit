/**
 * Activity card of the admin user detail page, with tabs for projects, conversations, credit ledger, and landing pages.
 * UserDetailPage renders it. Each tab reads its own paged route through the users and conversations query hooks.
 */
import {
	GlobeIcon,
	HistoryIcon,
	MessageSquareTextIcon,
	RefreshCwIcon,
} from "lucide-react";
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
import { useAdminPermission } from "@/features/auth/lib/permissions";
import { UserConversationsList } from "@/features/conversations/components/user-conversations-list";
import { useUserCreditLedgerQuery } from "@/features/users/api/users.queries";
import { formatWholeNumber } from "@/features/users/lib/formatters";

import { DetailPagination } from "./detail-pagination";
import { LEDGER_PAGE_SIZE, UserCreditLedgerTable } from "./user-credit-ledger";
import { UserLandingPages } from "./user-landing-pages";
import { UserProjectsList } from "./user-projects-list";

const LEDGER_SKELETON_KEYS = [
	"ledger-one",
	"ledger-two",
	"ledger-three",
	"ledger-four",
] as const;

type UserActivityPanelProps = {
	userId: string;
	/** Number of projects of the user, from the user detail. The Projects tab shows it. */
	projectsCount: number;
};

/** The Conversations tab shows only with conversations:read. The server checks that permission again. */
export function UserActivityPanel({
	userId,
	projectsCount,
}: UserActivityPanelProps) {
	const canReadConversations = useAdminPermission({
		conversations: ["read"],
	});

	return (
		<Card className="gap-0 shadow-none">
			<Tabs defaultValue="projects" className="gap-0">
				<CardHeader className="gap-4">
					<div className="space-y-1.5">
						<CardTitle>Activity</CardTitle>
						<CardDescription>
							Switch between this user&apos;s projects, conversations, credit
							ledger, and landing pages.
						</CardDescription>
					</div>
					<div className="-mx-6 overflow-x-auto border-b px-6">
						<TabsList variant="line" className="h-11 min-w-max">
							<TabsTrigger value="projects">
								Projects
								<span className="text-muted-foreground tabular-nums">
									{formatWholeNumber(projectsCount)}
								</span>
							</TabsTrigger>
							{canReadConversations ? (
								<TabsTrigger value="conversations">
									<MessageSquareTextIcon aria-hidden="true" />
									Conversations
								</TabsTrigger>
							) : null}
							<TabsTrigger value="credit-ledger">Credit ledger</TabsTrigger>
							<TabsTrigger value="landing-pages">
								<GlobeIcon aria-hidden="true" />
								Landing pages
							</TabsTrigger>
						</TabsList>
					</div>
				</CardHeader>
				<TabsContent value="projects" className="mt-0 outline-none">
					<CardContent className="pt-6">
						<UserProjectsList userId={userId} />
					</CardContent>
				</TabsContent>
				{canReadConversations ? (
					<TabsContent value="conversations" className="mt-0 outline-none">
						<CardContent className="pt-6">
							<UserConversationsList userId={userId} />
						</CardContent>
					</TabsContent>
				) : null}
				<TabsContent value="credit-ledger" className="mt-0 outline-none">
					{/* The key starts at page 1 again when the page shows another user. */}
					<UserCreditLedgerTab key={userId} userId={userId} />
				</TabsContent>
				<TabsContent value="landing-pages" className="mt-0 outline-none">
					<CardContent className="pt-6">
						<UserLandingPages userId={userId} />
					</CardContent>
				</TabsContent>
			</Tabs>
		</Card>
	);
}

/** Holds the page state of the Credit ledger tab and reads one server page at a time. */
function UserCreditLedgerTab({ userId }: { userId: string }) {
	const [page, setPage] = useState(1);
	// The table pages its rows by LEDGER_PAGE_SIZE in the browser. A server page of that size shows one pager only.
	const ledgerQuery = useUserCreditLedgerQuery({
		userId,
		page,
		pageSize: LEDGER_PAGE_SIZE,
	});

	// A page change makes a new query key, so the skeleton shows until that page loads.
	if (ledgerQuery.isPending) {
		return (
			<CardContent className="pt-6">
				<div
					className="space-y-3"
					role="status"
					aria-label="Loading the credit ledger"
				>
					{LEDGER_SKELETON_KEYS.map((key) => (
						<Skeleton key={key} className="h-10 w-full" />
					))}
				</div>
			</CardContent>
		);
	}

	if (ledgerQuery.isError) {
		return (
			<CardContent className="pt-6">
				<Empty className="min-h-56 border-0 p-6">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<HistoryIcon aria-hidden="true" />
						</EmptyMedia>
						<EmptyTitle>Credit ledger could not be loaded</EmptyTitle>
						<EmptyDescription>
							{ledgerQuery.error instanceof Error
								? ledgerQuery.error.message
								: "Retry the request to see this user's credit ledger."}
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button
							type="button"
							size="sm"
							onClick={() => void ledgerQuery.refetch()}
						>
							<RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
							Retry
						</Button>
					</EmptyContent>
				</Empty>
			</CardContent>
		);
	}

	const { items, total } = ledgerQuery.data;

	// The table rows have their own side padding. The empty state needs the card padding.
	return (
		<CardContent className={items.length > 0 ? "px-0 pt-6" : "pt-6"}>
			<UserCreditLedgerTable entries={items} />
			<div className="px-6">
				<DetailPagination
					page={page}
					pageSize={LEDGER_PAGE_SIZE}
					total={total}
					onPageChange={setPage}
				/>
			</div>
		</CardContent>
	);
}
