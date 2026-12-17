/**
 * The organization detail page: balance, Starter pass, members, ledger, costs, and staff grant actions.
 * The route /organizations/$organizationId renders it. It reads useOrganizationQuery.
 * A personal workspace hides the org grants and the Costs card, because the owner's personal pool pays for it.
 */
import { Link } from "@tanstack/react-router";
import {
	AlertCircleIcon,
	ArrowLeftIcon,
	Building2Icon,
	HandCoinsIcon,
	MailIcon,
	WalletCardsIcon,
} from "lucide-react";
import { type PropsWithChildren, useState } from "react";

import { Badge } from "@/components/ui/badge";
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
import {
	canGrantCreditsToTarget,
	useAdminPermission,
} from "@/features/auth/lib/permissions";
import { useSession } from "@/features/auth/lib/session";
import { UsageCostsCard } from "@/features/conversations";
import { RecordTopupDialog } from "@/features/offline-billing";
import type { OrganizationDetail } from "@/features/organizations/api/organizations.dto";
import { useChangeOrganizationStarterPassMutation } from "@/features/organizations/api/organizations.mutations";
import { useOrganizationQuery } from "@/features/organizations/api/organizations.queries";
import { GrantOrgCreditsDialog } from "@/features/organizations/components/grant-org-credits-dialog";
import { OrgMembersCard } from "@/features/organizations/components/org-members-card";
import { StarterPassCard } from "@/features/users";
import { UserCreditLedger } from "@/features/users/components/detail/user-credit-ledger";
import { UserSubscriptionCard } from "@/features/users/components/detail/user-subscription-card";
import {
	formatAdminDate,
	formatWholeNumber,
} from "@/features/users/lib/formatters";
import { isApiClientError } from "@/lib/api-client";
import {
	formatCreditAmount,
	formatCreditBalance,
	roundCreditAmount,
} from "@/lib/credit-format";

type OrganizationDetailPageProps = {
	organizationId: string;
};

export function OrganizationDetailPage({
	organizationId,
}: OrganizationDetailPageProps) {
	const [grantOpen, setGrantOpen] = useState(false);
	const [recordTopupOpen, setRecordTopupOpen] = useState(false);
	const organizationQuery = useOrganizationQuery(organizationId);
	const { data: session } = useSession();
	const hasGrantPermission = useAdminPermission({ credits: ["grant"] });
	const canManageBilling = useAdminPermission({ billing: ["manage"] });
	const canReadCosts = useAdminPermission({ costs: ["read"] });
	const starterPassMutation = useChangeOrganizationStarterPassMutation();

	if (organizationQuery.isLoading) {
		return (
			<DetailContainer>
				<Skeleton className="h-24 w-full rounded-xl" />
				<Skeleton className="h-28 w-full rounded-xl" />
				<Skeleton className="h-72 w-full rounded-xl" />
			</DetailContainer>
		);
	}

	if (organizationQuery.isError) {
		const isMissing =
			isApiClientError(organizationQuery.error) &&
			organizationQuery.error.status === 404;

		return (
			<DetailContainer>
				<Empty className="min-h-(--content-full-height) border bg-background">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							{isMissing ? (
								<Building2Icon aria-hidden="true" />
							) : (
								<AlertCircleIcon aria-hidden="true" />
							)}
						</EmptyMedia>
						<EmptyTitle>
							{isMissing
								? "Organization not found"
								: "Could not load this organization"}
						</EmptyTitle>
						<EmptyDescription>
							{isMissing
								? "This workspace may have been removed, or the ID is incorrect."
								: "The organization record could not be read. Try the request again."}
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						{isMissing ? null : (
							<Button type="button" onClick={() => organizationQuery.refetch()}>
								Try again
							</Button>
						)}
						<Button asChild variant="outline">
							<Link to="/organizations">
								<ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
								Back to organizations
							</Link>
						</Button>
					</EmptyContent>
				</Empty>
			</DetailContainer>
		);
	}

	const detail = organizationQuery.data;

	if (!detail) {
		return null;
	}
	// Optional in the contract: an older API omits it, and the page then shows a team workspace.
	const isPersonal = detail.isPersonal === true;
	// A personal workspace pays from the owner's personal pool, so the API refuses org grants and plans.
	const canGrantCredits =
		!isPersonal &&
		hasGrantPermission &&
		canGrantCreditsToTarget(
			session?.user.role,
			detail.members.some((member) => member.userId === session?.user.id),
		);
	const attributionMember = detail.attributionUserId
		? detail.members.find(
				(member) => member.userId === detail.attributionUserId,
			)
		: undefined;
	const offlineBillingUser = detail.attributionUserId
		? {
				id: detail.attributionUserId,
				name: attributionMember?.name,
				email: attributionMember?.email,
			}
		: undefined;

	return (
		<DetailContainer>
			<DetailHeader
				detail={detail}
				isPersonal={isPersonal}
				canGrantCredits={canGrantCredits}
				onGrantCredits={() => setGrantOpen(true)}
				onRecordTopup={() => setRecordTopupOpen(true)}
			/>
			<BalanceMetrics detail={detail} isPersonal={isPersonal} />

			{/* A personal workspace shows the pass of the owner's personal pool. Staff change it on the user page. */}
			<StarterPassCard
				starterPass={detail.starterPass}
				poolLabel={
					isPersonal
						? "the owner's personal wallet"
						: `the team wallet of ${detail.name}`
				}
				canChange={canGrantCredits}
				readOnlyHint={
					isPersonal
						? "Grant or revoke this pass on the owner's user page."
						: undefined
				}
				isPending={starterPassMutation.isPending}
				onChange={async (action, note) => {
					await starterPassMutation.mutateAsync({
						organizationId: detail.id,
						action,
						note,
					});
				}}
			/>

			<div className="grid gap-6 xl:grid-cols-2">
				{detail.subscription ? (
					<UserSubscriptionCard subscription={detail.subscription} />
				) : null}
				<AttributionCard
					detail={detail}
					className={detail.subscription ? undefined : "xl:col-span-2"}
				/>
			</div>

			<OrgMembersCard
				organizationId={detail.id}
				members={detail.members}
				defaultMemberMonthlyCreditLimit={detail.defaultMemberMonthlyCreditLimit}
				isPersonal={isPersonal}
				personalOwnerUserId={detail.personalOwnerUserId ?? null}
			/>

			<UserCreditLedger entries={detail.creditLedger} />

			{/* The routes need costs:read. A personal workspace bills the owner's personal pool: its costs are on the owner's user page. */}
			{canReadCosts && !isPersonal ? (
				<UsageCostsCard
					key={detail.id}
					scope={{ kind: "organization", id: detail.id }}
				/>
			) : null}

			{canGrantCredits ? (
				<GrantOrgCreditsDialog
					organization={detail}
					open={grantOpen}
					onOpenChange={setGrantOpen}
				/>
			) : null}
			{canManageBilling && !isPersonal ? (
				<RecordTopupDialog
					open={recordTopupOpen}
					onOpenChange={setRecordTopupOpen}
					prefill={{
						user: offlineBillingUser,
						organization: { id: detail.id, name: detail.name },
						starterPass: detail.starterPass,
					}}
				/>
			) : null}
		</DetailContainer>
	);
}

function DetailHeader({
	detail,
	isPersonal,
	canGrantCredits,
	onGrantCredits,
	onRecordTopup,
}: {
	detail: OrganizationDetail;
	/** True for a user's personal workspace: no org grants, and a short reason replaces them. */
	isPersonal: boolean;
	/** credits:grant, minus a support grant to an org where it is a member (the API rejects it). */
	canGrantCredits: boolean;
	onGrantCredits: () => void;
	/** Opens "Record top-up" for the team wallet. */
	onRecordTopup: () => void;
}) {
	const canManageBilling = useAdminPermission({ billing: ["manage"] });

	return (
		<div className="flex flex-wrap items-start justify-between gap-4">
			<div className="flex min-w-0 items-start gap-3">
				<div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
					<Building2Icon aria-hidden="true" />
				</div>
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-2">
						<h1 className="truncate font-semibold text-2xl tracking-tight">
							{detail.name}
						</h1>
						{isPersonal ? <Badge variant="secondary">Personal</Badge> : null}
						{/* Paid: the pool that pays has a top-up or had a subscription. */}
						<Badge variant={detail.isPaidOwner ? "default" : "secondary"}>
							{detail.isPaidOwner ? "Paid" : "Free"}
						</Badge>
					</div>
					<p className="mt-1 text-muted-foreground text-sm">
						{detail.slug} · created {formatAdminDate(detail.createdAt)}
					</p>
					{isPersonal ? (
						<p className="mt-1 text-muted-foreground text-sm">
							The owner's personal wallet pays for this workspace. Grant credits
							or record a top-up on the owner's user page.
						</p>
					) : null}
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<Button asChild variant="outline" size="sm">
					<Link to="/organizations">
						<ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
						All organizations
					</Link>
				</Button>
				{/* A personal workspace has no team wallet. Its top-up goes on the owner's user page. */}
				{canManageBilling && !isPersonal ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={onRecordTopup}
					>
						<HandCoinsIcon data-icon="inline-start" aria-hidden="true" />
						Record top-up
					</Button>
				) : null}
				{canGrantCredits ? (
					<Button type="button" size="sm" onClick={onGrantCredits}>
						<WalletCardsIcon data-icon="inline-start" aria-hidden="true" />
						Grant credits
					</Button>
				) : null}
			</div>
		</div>
	);
}

function BalanceMetrics({
	detail,
	isPersonal,
}: {
	detail: OrganizationDetail;
	/** True for a user's personal workspace. The API then sends the owner's personal pool as the balance. */
	isPersonal: boolean;
}) {
	const { balance } = detail;
	// settledBalance = raw balance plus in-flight reserve holds added back —
	// the exact number the user's header pill shows, and what the server now
	// admits generations against. The raw balance keeps holds subtracted, so
	// the delta is what running generations temporarily reserve. Support
	// compares against what the user reports, so the settled figure leads.
	const heldCredits = roundCreditAmount(
		balance.settledBalance - balance.balance,
	);
	// Pricing v8 shows one wallet number. The plan, promo, and top-up buckets stay internal.
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<Card className="shadow-none">
				<CardContent className="py-4">
					<p className="text-muted-foreground text-xs">
						{isPersonal
							? "Owner's personal wallet — what the owner sees"
							: "Team wallet — what the members see"}
					</p>
					<p className="mt-1 font-mono font-semibold text-xl tabular-nums">
						{formatCreditBalance(balance.settledBalance)}
					</p>
					<p className="mt-1 text-muted-foreground text-xs">
						Available (holds subtracted):{" "}
						<span className="font-mono tabular-nums">
							{formatCreditBalance(balance.balance)}
						</span>
					</p>
					{heldCredits > 0 ? (
						<p className="mt-0.5 text-muted-foreground text-xs">
							On hold (running generations):{" "}
							<span className="font-mono tabular-nums">
								{formatCreditAmount(heldCredits)}
							</span>
						</p>
					) : null}
				</CardContent>
			</Card>
		</div>
	);
}

function AttributionCard({
	detail,
	className,
}: {
	detail: OrganizationDetail;
	className?: string;
}) {
	return (
		<Card className={`shadow-none ${className ?? ""}`}>
			<CardHeader>
				<CardTitle>Workspace facts</CardTitle>
				<CardDescription>
					Provenance and pending activity for this team.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<dl className="grid grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2">
					<FactItem label="Projects">
						{formatWholeNumber(detail.projectsCount)}
					</FactItem>
					<FactItem label="Members">
						{formatWholeNumber(detail.membersCount)}
					</FactItem>
					<FactItem label="Pending invitations">
						<span className="inline-flex items-center gap-1.5">
							<MailIcon className="size-3.5" aria-hidden="true" />
							{formatWholeNumber(detail.pendingInvitationsCount)}
						</span>
					</FactItem>
					<FactItem label="Affiliate attribution">
						{detail.attributionUserId ? (
							<Link
								to="/users/$userId"
								params={{ userId: detail.attributionUserId }}
								className="truncate font-mono text-xs hover:underline"
							>
								{detail.attributionUserId}
							</Link>
						) : (
							<span className="text-muted-foreground">
								No checkout yet — no Stripe customer
							</span>
						)}
					</FactItem>
					{detail.subscription?.purchasedByUserId ? (
						<FactItem label="Subscription purchased by">
							<Link
								to="/users/$userId"
								params={{ userId: detail.subscription.purchasedByUserId }}
								className="truncate font-mono text-xs hover:underline"
							>
								{detail.subscription.purchasedByUserId}
							</Link>
						</FactItem>
					) : null}
				</dl>
			</CardContent>
		</Card>
	);
}

function FactItem({ label, children }: PropsWithChildren<{ label: string }>) {
	return (
		<div className="flex min-w-0 flex-col gap-1">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd className="min-w-0 font-medium text-sm">{children}</dd>
		</div>
	);
}

function DetailContainer({ children }: PropsWithChildren) {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6">
			{children}
		</div>
	);
}
