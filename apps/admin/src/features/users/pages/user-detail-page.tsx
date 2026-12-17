/**
 * The user detail page and the dialogs for its staff actions.
 * The route /users/$userId renders it. It reads useUserQuery and gates each dialog by permission.
 * A role with costs:read also sees the Costs card of the personal pool.
 */
import { Link } from "@tanstack/react-router";
import { isStaffRole } from "@wandit/contracts";
import { AlertCircleIcon, ArrowLeftIcon, UserRoundXIcon } from "lucide-react";
import { type PropsWithChildren, useState } from "react";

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
	canGrantCreditsToTarget,
	useAdminPermission,
} from "@/features/auth/lib/permissions";
import { useSession } from "@/features/auth/lib/session";
import { UsageCostsCard } from "@/features/conversations";
import { RecordTopupDialog } from "@/features/offline-billing";
import { useChangeUserStarterPassMutation } from "@/features/users/api/users.mutations";
import { useUserQuery } from "@/features/users/api/users.queries";
import { AdminViewsDialog } from "@/features/users/components/admin-views-dialog";
import { BanUserDialog } from "@/features/users/components/ban-user-dialog";
import { ChangeRoleDialog } from "@/features/users/components/change-role-dialog";
import { StarterPassCard } from "@/features/users/components/detail/starter-pass-card";
import { UserActivityPanel } from "@/features/users/components/detail/user-activity-panel";
import { UserDetailHeader } from "@/features/users/components/detail/user-detail-header";
import { UserDetailSkeleton } from "@/features/users/components/detail/user-detail-skeleton";
import { UserMetrics } from "@/features/users/components/detail/user-metrics";
import { UserSubscriptionCard } from "@/features/users/components/detail/user-subscription-card";
import { UserTrophiesCard } from "@/features/users/components/detail/user-trophies-card";
import { UserWorkspacesCard } from "@/features/users/components/detail/user-workspaces-card";
import { GrantCreditsDialog } from "@/features/users/components/grant-credits-dialog";
import { isApiClientError } from "@/lib/api-client";

type UserDetailPageProps = {
	userId: string;
};

type OpenDialog =
	| "credits"
	| "record-topup"
	| "role"
	| "admin-views"
	| "ban"
	| null;

export function UserDetailPage({ userId }: UserDetailPageProps) {
	const [openDialog, setOpenDialog] = useState<OpenDialog>(null);
	const userQuery = useUserQuery(userId);
	const { data: session } = useSession();
	const hasGrantPermission = useAdminPermission({ credits: ["grant"] });
	const canSetRole = useAdminPermission({ users: ["set-role"] });
	const canBan = useAdminPermission({ users: ["ban"] });
	const canManageBilling = useAdminPermission({ billing: ["manage"] });
	const canReadCosts = useAdminPermission({ costs: ["read"] });
	const starterPassMutation = useChangeUserStarterPassMutation();

	if (userQuery.isLoading) {
		return (
			<UserDetailContainer>
				<UserDetailSkeleton />
			</UserDetailContainer>
		);
	}

	if (userQuery.isError) {
		// The AdminGuard answers 404 for missing users (and for non-admin
		// sessions, which the route guard already filters out).
		const isMissing =
			isApiClientError(userQuery.error) && userQuery.error.status === 404;

		if (isMissing) {
			return (
				<UserDetailContainer>
					<MissingUserState />
				</UserDetailContainer>
			);
		}

		return (
			<UserDetailContainer>
				<Empty className="min-h-(--content-full-height) border bg-background">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<AlertCircleIcon aria-hidden="true" />
						</EmptyMedia>
						<EmptyTitle>Could not load this user</EmptyTitle>
						<EmptyDescription>
							The user record could not be read. Try the request again.
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button type="button" onClick={() => userQuery.refetch()}>
							Try again
						</Button>
						<Button asChild variant="outline">
							<Link to="/users">
								<ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
								Back to users
							</Link>
						</Button>
					</EmptyContent>
				</Empty>
			</UserDetailContainer>
		);
	}

	if (!userQuery.data) {
		return (
			<UserDetailContainer>
				<MissingUserState />
			</UserDetailContainer>
		);
	}

	const user = userQuery.data;
	const canManageAccess = session?.user.id !== user.id;
	const canGrantCredits =
		hasGrantPermission &&
		canGrantCreditsToTarget(session?.user.role, !canManageAccess);
	const canToggleBanned =
		canManageAccess && canBan && (user.banned || !isStaffRole(user.role));

	return (
		<UserDetailContainer>
			<UserDetailHeader
				user={user}
				canManageAccess={canManageAccess}
				canGrantCredits={canGrantCredits}
				onGrantCredits={() => setOpenDialog("credits")}
				onRecordTopup={() => setOpenDialog("record-topup")}
				onChangeRole={() => setOpenDialog("role")}
				onEditAdminViews={() => setOpenDialog("admin-views")}
				onToggleBanned={() => setOpenDialog("ban")}
			/>
			<UserMetrics user={user} />

			{/* A pass unlocks spending like credits do, so the credit grant rule decides who can change it. */}
			<StarterPassCard
				starterPass={user.starterPass}
				poolLabel={`${user.name}'s personal wallet`}
				canChange={canGrantCredits}
				isPending={starterPassMutation.isPending}
				onChange={async (action, note) => {
					await starterPassMutation.mutateAsync({
						userId: user.id,
						action,
						note,
					});
				}}
			/>

			{user.subscription ? (
				<UserSubscriptionCard subscription={user.subscription} />
			) : null}

			<UserWorkspacesCard workspaces={user.workspaces} />

			<UserTrophiesCard userId={user.id} />

			<UserActivityPanel userId={user.id} projectsCount={user.projectsCount} />

			{/* The usage and cost check routes need costs:read. The server checks it again. */}
			{canReadCosts ? (
				<UsageCostsCard key={user.id} scope={{ kind: "user", id: user.id }} />
			) : null}

			{canGrantCredits ? (
				<GrantCreditsDialog
					user={user}
					open={openDialog === "credits"}
					onOpenChange={(open) => setOpenDialog(open ? "credits" : null)}
				/>
			) : null}
			{canManageBilling ? (
				<RecordTopupDialog
					open={openDialog === "record-topup"}
					onOpenChange={(open) => setOpenDialog(open ? "record-topup" : null)}
					prefill={{ user, starterPass: user.starterPass }}
				/>
			) : null}
			{canManageAccess && canSetRole ? (
				<ChangeRoleDialog
					user={user}
					open={openDialog === "role"}
					onOpenChange={(open) => setOpenDialog(open ? "role" : null)}
				/>
			) : null}
			{canManageAccess && canSetRole && user.role === "support" ? (
				<AdminViewsDialog
					user={user}
					open={openDialog === "admin-views"}
					onOpenChange={(open) => setOpenDialog(open ? "admin-views" : null)}
				/>
			) : null}
			{canToggleBanned ? (
				<BanUserDialog
					user={user}
					open={openDialog === "ban"}
					onOpenChange={(open) => setOpenDialog(open ? "ban" : null)}
				/>
			) : null}
		</UserDetailContainer>
	);
}

function UserDetailContainer({ children }: PropsWithChildren) {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6">
			{children}
		</div>
	);
}

function MissingUserState() {
	return (
		<Empty className="min-h-(--content-full-height) border bg-background">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<UserRoundXIcon aria-hidden="true" />
				</EmptyMedia>
				<EmptyTitle>User not found</EmptyTitle>
				<EmptyDescription>
					This account may have been removed, or the user ID is incorrect.
				</EmptyDescription>
			</EmptyHeader>
			<EmptyContent>
				<Button asChild>
					<Link to="/users">
						<ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
						Back to users
					</Link>
				</Button>
			</EmptyContent>
		</Empty>
	);
}
