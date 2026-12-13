/**
 * Share dialog of a V2 project (workspaces-sharing.md 6): invite by email with
 * a role, the people with access and their role menus, the pending
 * invitations, the Workspace access row, and the invite link row.
 * Opened by share-button.tsx in the builder top bar and by the project card menu.
 * Reads projectSharingQuery and writes through sharing.mutations.ts.
 */
import { BuildingsIcon } from "@phosphor-icons/react/Buildings";
import { CaretDownIcon } from "@phosphor-icons/react/CaretDown";
import { CopySimpleIcon } from "@phosphor-icons/react/CopySimple";
import { CrownSimpleIcon } from "@phosphor-icons/react/CrownSimple";
import { EnvelopeSimpleIcon } from "@phosphor-icons/react/EnvelopeSimple";
import { LinkSimpleIcon } from "@phosphor-icons/react/LinkSimple";
import { PaperPlaneTiltIcon } from "@phosphor-icons/react/PaperPlaneTilt";
import { PlusIcon } from "@phosphor-icons/react/Plus";
import { UsersThreeIcon } from "@phosphor-icons/react/UsersThree";
import { XIcon } from "@phosphor-icons/react/X";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	createProjectInvitationsBodySchema,
	PROJECT_INVITATION_EMAILS_MAX,
	type ProjectInvitation,
	type ProjectInviteLinkRole,
	type ProjectMember,
	type ProjectMemberRole,
	type ProjectRole,
	type ProjectSharingState,
	projectInviteLinkRoles,
	projectMemberRoles,
	projectWorkspaceAccesses,
	type SharingPerson,
} from "@wandit/contracts";
import {
	Avatar,
	AvatarFallback,
	AvatarImage,
} from "@wandit/ui/components/avatar";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@wandit/ui/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@wandit/ui/components/dropdown-menu";
import { Input } from "@wandit/ui/components/input";
import { Label } from "@wandit/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@wandit/ui/components/select";
import { Skeleton } from "@wandit/ui/components/skeleton";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";

import { Spark } from "@/components/logo";
import { useSession } from "@/features/auth";
import { KeycapButton } from "@/features/landing";
import { getApiErrorMessage } from "@/lib/api-client";
import { formatDate, useTranslation } from "@/lib/i18n";
import {
	useCancelProjectInvitation,
	useDeleteProjectInviteLink,
	useInviteToProject,
	usePutProjectInviteLink,
	useRemoveProjectMember,
	useUpdateProjectMember,
	useUpdateProjectWorkspaceAccess,
} from "../api/sharing.mutations";
import { projectSharingQuery } from "../api/sharing.queries";
import { copyToClipboard, splitEmails } from "../lib/helpers";
import { canManageGrant, isRoleAtLeast } from "../lib/project-roles";

/** Props of ProjectShareDialog. The parent owns `open`: the Share button and the project card menu. */
export type ProjectShareDialogProps = {
	/** Id of the V2 project to share. */
	projectId: string;
	/** Name of the project, for the dialog title. */
	projectName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
};

const SECTION_TITLE_CLASS =
	"font-grotesk font-semibold text-sm text-popover-foreground";
const HINT_CLASS =
	"font-sans text-muted-foreground text-xs leading-relaxed [overflow-wrap:anywhere]";

// Keep role labels readable in French and Arabic, including the restricted workspace option.
const ROLE_TRIGGER_CLASS =
	"w-36 shrink-0 rounded-[12px] bg-card font-grotesk font-medium text-[13px] shadow-none hover:bg-muted focus-visible:ring-ember/20 dark:bg-muted";
const ACCESS_ICON_CLASS =
	"grid size-9 shrink-0 place-items-center rounded-[12px] bg-muted text-ink-soft";

/** The dialog frame. The body loads the sharing state only while the dialog is open. */
export function ProjectShareDialog({
	projectId,
	projectName,
	open,
	onOpenChange,
}: ProjectShareDialogProps) {
	const { t } = useTranslation();
	const title = t("sharing.share.title", { name: projectName });

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				showCloseButton={false}
				overlayClassName="bg-night/50 backdrop-blur-sm"
				className="flex max-h-[calc(100dvh-1.5rem)] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden rounded-[22px] bg-popover p-0 text-popover-foreground shadow-menu sm:max-w-[38rem]"
			>
				<DialogHeader className="relative isolate shrink-0 flex-row items-center gap-3 overflow-hidden bg-night py-5 ps-4 pe-14 text-start text-paper sm:ps-6">
					<Spark className="pointer-events-none absolute -end-5 -top-14 -z-10 size-48 -rotate-12 fill-none stroke-spark/20 [stroke-width:1.5px] [&_path]:[vector-effect:non-scaling-stroke]" />
					<span className="grid size-10 shrink-0 place-items-center rounded-[13px] bg-spark text-night">
						<UsersThreeIcon weight="duotone" className="size-6" aria-hidden />
					</span>
					<div className="min-w-0">
						<DialogTitle
							title={title}
							className="line-clamp-2 font-bold font-grotesk text-xl leading-tight tracking-tight [overflow-wrap:anywhere] rtl:tracking-normal"
						>
							{title}
						</DialogTitle>
						<DialogDescription className="mt-1 font-sans text-[13px] text-paper/80 leading-snug">
							{t("sharing.share.description")}
						</DialogDescription>
					</div>
				</DialogHeader>
				<div className="scroll-warm min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6">
					<ShareDialogBody
						projectId={projectId}
						onLeft={() => onOpenChange(false)}
					/>
				</div>
				{/* Keep the close control after the form so Radix gives the email field first focus. */}
				<DialogClose
					aria-label={t("common.close")}
					className="absolute end-3 top-4 grid size-8 place-items-center rounded-xl bg-white/10 text-paper outline-none transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-spark sm:end-5"
				>
					<XIcon weight="bold" className="size-4" aria-hidden />
				</DialogClose>
			</DialogContent>
		</Dialog>
	);
}

/** Every section of the dialog. Each section shows only for the roles that can use it. */
function ShareDialogBody({
	projectId,
	onLeft,
}: {
	projectId: string;
	/** Closes the dialog after the caller removed their own access. */
	onLeft: () => void;
}) {
	const { t } = useTranslation();
	const sharing = useQuery(projectSharingQuery(projectId));

	if (sharing.data === undefined) {
		return sharing.isError ? (
			<p
				role="alert"
				className="my-5 rounded-xl bg-destructive/5 p-4 text-destructive text-sm [overflow-wrap:anywhere]"
			>
				{getApiErrorMessage(sharing.error)}
			</p>
		) : (
			<div
				className="space-y-5 py-5 motion-reduce:[&>*]:animate-none"
				aria-hidden
			>
				<Skeleton className="h-4 w-28" />
				<Skeleton className="h-10 rounded-xl" />
				<Skeleton className="h-14 rounded-xl" />
				<Skeleton className="h-14 rounded-xl" />
			</div>
		);
	}

	const state = sharing.data;
	// Product rule: inviting, the pending list, and the link need an editor (workspaces-sharing.md 2.2).
	const canInvite = isRoleAtLeast(state.role, "editor");

	return (
		<div className="divide-y divide-border">
			{canInvite ? (
				<InviteForm projectId={projectId} callerRole={state.role} />
			) : (
				<p className="py-4 font-sans text-muted-foreground text-sm">
					{t("sharing.share.viewerNote")}
				</p>
			)}
			<PeopleSection projectId={projectId} state={state} onLeft={onLeft} />
			{state.invitations !== undefined && state.invitations.length > 0 ? (
				<PendingInvitations
					projectId={projectId}
					invitations={state.invitations}
				/>
			) : null}
			<WorkspaceAccessRow projectId={projectId} state={state} />
			{canInvite ? (
				<InviteLinkRow projectId={projectId} link={state.inviteLink} />
			) : null}
		</div>
	);
}

/** The emails field, the role of the new people, and Invite. */
function InviteForm({
	projectId,
	callerRole,
}: {
	projectId: string;
	/** The caller's effective role. Only an admin or the owner can invite admins. */
	callerRole: ProjectRole;
}) {
	const { t } = useTranslation();
	const emailsId = useId();
	const [emailsText, setEmailsText] = useState("");
	const [role, setRole] = useState<ProjectMemberRole>("editor");
	const invite = useInviteToProject(projectId);
	// An editor invites editors and viewers. Only an admin or the owner invites admins.
	const roles = projectMemberRoles.filter((option) =>
		canManageGrant(callerRole, option),
	);

	return (
		<form
			className="flex flex-col gap-2.5 py-5"
			onSubmit={(event) => {
				event.preventDefault();
				// The contract checks each email and the count before the request.
				const body = createProjectInvitationsBodySchema.safeParse({
					emails: splitEmails(emailsText),
					role,
				});
				if (!body.success) {
					toast.error(
						t("sharing.share.inviteInvalid", {
							max: PROJECT_INVITATION_EMAILS_MAX,
						}),
					);
					return;
				}
				invite.mutate(body.data, {
					onSuccess: () => {
						setEmailsText("");
						toast.success(t("sharing.share.inviteSent"));
					},
					onError: (error) => toast.error(getApiErrorMessage(error)),
				});
			}}
		>
			<Label htmlFor={emailsId} className={SECTION_TITLE_CLASS}>
				{t("sharing.share.inviteLabel")}
			</Label>
			<div className="flex flex-col gap-2.5 sm:flex-row">
				<Input
					id={emailsId}
					value={emailsText}
					onChange={(event) => setEmailsText(event.target.value)}
					placeholder={t("sharing.share.invitePlaceholder")}
					autoComplete="off"
					dir="ltr"
					className="h-10 min-w-0 rounded-[12px] bg-card font-sans shadow-none placeholder:text-xs focus-visible:border-ember focus-visible:ring-ember/15 sm:flex-1 sm:placeholder:text-[13px] dark:bg-muted dark:focus-visible:border-spark dark:focus-visible:ring-spark/20"
				/>
				<div className="flex items-start gap-2.5">
					<Select
						value={role}
						onValueChange={(value) => {
							const picked = roles.find((option) => option === value);
							if (picked !== undefined) setRole(picked);
						}}
					>
						<SelectTrigger
							aria-label={t("sharing.share.inviteRole")}
							className={`${ROLE_TRIGGER_CLASS} data-[size=default]:h-10 max-sm:min-w-0 max-sm:flex-1`}
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{roles.map((option) => (
								<SelectItem key={option} value={option}>
									{t(`sharing.roles.${option}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<KeycapButton
						type="submit"
						size="sm"
						disabled={emailsText.trim() === "" || invite.isPending}
						aria-busy={invite.isPending}
						className="rounded-[12px] focus-visible:outline-night disabled:h-10 disabled:bg-spark/35 disabled:text-popover-foreground/75 disabled:opacity-100 disabled:shadow-none dark:focus-visible:outline-white"
					>
						<PaperPlaneTiltIcon
							aria-hidden
							weight="fill"
							className="size-4 rtl:-scale-x-100"
						/>
						{t("sharing.share.inviteSubmit")}
					</KeycapButton>
				</div>
			</div>
		</form>
	);
}

/** The owner first, then each direct grant with its role menu. */
function PeopleSection({
	projectId,
	state,
	onLeft,
}: {
	projectId: string;
	state: ProjectSharingState;
	/** Closes the dialog after the caller left. */
	onLeft: () => void;
}) {
	const { t } = useTranslation();
	const { data: session } = useSession();
	const sessionUserId = session?.user.id;

	return (
		<section className="flex flex-col gap-2 py-4">
			<h3 className={SECTION_TITLE_CLASS}>{t("sharing.share.peopleTitle")}</h3>
			<ul className="flex flex-col gap-1">
				<PersonRow
					person={state.owner}
					isYou={state.owner.userId === sessionUserId}
				>
					<span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-spark/20 px-2.5 py-1 font-grotesk font-semibold text-night text-xs dark:text-spark">
						<CrownSimpleIcon
							weight="fill"
							className="size-3.5 text-ember-text"
							aria-hidden
						/>
						{t("sharing.roles.owner")}
					</span>
				</PersonRow>
				{state.members.map((member) => (
					<PersonRow
						key={member.userId}
						person={member}
						isYou={member.userId === sessionUserId}
					>
						<MemberRoleMenu
							projectId={projectId}
							member={member}
							callerRole={state.role}
							isYou={member.userId === sessionUserId}
							onLeft={onLeft}
						/>
					</PersonRow>
				))}
			</ul>
		</section>
	);
}

/** One person: avatar, name, email, and the role control in `children`. */
function PersonRow({
	person,
	isYou,
	children,
}: {
	person: SharingPerson;
	/** True for the signed-in user. Adds the "You" mark. */
	isYou: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation();

	return (
		<li className="flex items-center gap-2.5 py-1.5 sm:gap-3">
			<PersonAvatar person={person} className="size-9" />
			<div className="min-w-0 flex-1">
				<p className="flex items-center gap-1.5 font-grotesk font-semibold text-sm">
					<bdi className="truncate" title={person.name || person.email}>
						{person.name || person.email}
					</bdi>
					{isYou ? (
						<span className="shrink-0 rounded-md bg-muted px-1.5 py-px font-medium text-[11px] text-muted-foreground">
							{t("sharing.share.you")}
						</span>
					) : null}
				</p>
				{person.name ? (
					<p
						title={person.email}
						className="truncate font-sans text-muted-foreground text-xs"
					>
						<bdi dir="ltr">{person.email}</bdi>
					</p>
				) : null}
			</div>
			{children}
		</li>
	);
}

/** Round avatar with the image, or the first letter of the name. The top bar stack uses it too. */
export function PersonAvatar({
	person,
	className,
}: {
	person: SharingPerson;
	className?: string;
}) {
	return (
		<Avatar className={className}>
			<AvatarImage src={person.image ?? undefined} alt="" />
			<AvatarFallback className="bg-night font-grotesk font-semibold text-spark dark:bg-accent">
				{(person.name || person.email).charAt(0).toUpperCase()}
			</AvatarFallback>
		</Avatar>
	);
}

/**
 * The role menu of one direct grant. The caller changes the role only when the
 * grant rule allows it, and removes the grant then too. Everyone can leave.
 */
function MemberRoleMenu({
	projectId,
	member,
	callerRole,
	isYou,
	onLeft,
}: {
	projectId: string;
	member: ProjectMember;
	/** The caller's effective role on the project. */
	callerRole: ProjectRole;
	/** True when this grant is the caller's own. Remove then means leave. */
	isYou: boolean;
	/** Closes the dialog after the caller left. */
	onLeft: () => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const updateMember = useUpdateProjectMember(projectId);
	const removeMember = useRemoveProjectMember(projectId);
	const canChangeRole = canManageGrant(callerRole, member.role);
	// Only an admin or the owner gives the admin role.
	const roles = projectMemberRoles.filter((option) =>
		canManageGrant(callerRole, option),
	);
	const roleLabel = t(`sharing.roles.${member.role}`);

	if (!canChangeRole && !isYou) {
		return (
			<span className="shrink-0 font-grotesk text-[13px] text-muted-foreground">
				{roleLabel}
			</span>
		);
	}

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					aria-label={t("sharing.share.changeRole", {
						name: member.name || member.email,
					})}
					disabled={updateMember.isPending || removeMember.isPending}
					className="gap-2 rounded-xl bg-muted px-2.5 font-grotesk text-[13px] text-popover-foreground hover:bg-accent aria-expanded:bg-accent"
				>
					{roleLabel}
					<CaretDownIcon aria-hidden weight="bold" className="size-3" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-44">
				{canChangeRole ? (
					<>
						<DropdownMenuRadioGroup
							value={member.role}
							onValueChange={(value) => {
								const picked = roles.find((option) => option === value);
								if (picked === undefined || picked === member.role) return;
								updateMember.mutate(
									{ userId: member.userId, role: picked },
									{
										onSuccess: () =>
											toast.success(t("sharing.share.roleChanged")),
										onError: (error) => toast.error(getApiErrorMessage(error)),
									},
								);
							}}
						>
							{roles.map((option) => (
								<DropdownMenuRadioItem key={option} value={option}>
									{t(`sharing.roles.${option}`)}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
						<DropdownMenuSeparator />
					</>
				) : null}
				<DropdownMenuItem
					variant="destructive"
					onSelect={() =>
						removeMember.mutate(member.userId, {
							onSuccess: () => {
								if (!isYou) {
									toast.success(t("sharing.share.removed"));
									return;
								}
								// The caller has no access any more, so the project page would answer 404.
								toast.success(t("sharing.share.left"));
								onLeft();
								void navigate({ to: "/dashboard" });
							},
							onError: (error) => toast.error(getApiErrorMessage(error)),
						})
					}
				>
					{t(isYou ? "sharing.share.leave" : "sharing.share.remove")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** Pending email invitations with Copy invite link and Cancel. Only editors and higher get this list. */
function PendingInvitations({
	projectId,
	invitations,
}: {
	projectId: string;
	invitations: ProjectInvitation[];
}) {
	const { t } = useTranslation();
	const cancel = useCancelProjectInvitation(projectId);

	return (
		<section className="flex flex-col gap-2 py-4">
			<h3 className={SECTION_TITLE_CLASS}>{t("sharing.share.pendingTitle")}</h3>
			<ul className="flex flex-col gap-1">
				{invitations.map((invitation) => (
					<li key={invitation.id} className="flex items-center gap-2 py-1">
						<span className={ACCESS_ICON_CLASS}>
							<EnvelopeSimpleIcon
								aria-hidden
								weight="duotone"
								className="size-[18px]"
							/>
						</span>
						<div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-3">
							<p
								title={invitation.email}
								className="min-w-0 flex-1 truncate font-sans text-sm"
							>
								<bdi dir="ltr">{invitation.email}</bdi>
							</p>
							<span className="font-grotesk text-muted-foreground text-xs">
								{t(`sharing.roles.${invitation.role}`)}
							</span>
						</div>
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("sharing.share.copyInviteLink")}
							aria-label={t("sharing.share.copyInviteLink")}
							className="text-muted-foreground hover:text-foreground"
							onClick={() =>
								void copyAndToast(
									`${window.location.origin}/project-invite/${invitation.id}`,
									t("sharing.share.linkCopied"),
									t("sharing.share.copyFailed"),
								)
							}
						>
							<CopySimpleIcon aria-hidden weight="bold" />
						</Button>
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("sharing.share.cancelInvitation")}
							aria-label={t("sharing.share.cancelInvitation")}
							className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/10"
							disabled={cancel.isPending}
							onClick={() =>
								cancel.mutate(invitation.id, {
									onSuccess: () =>
										toast.success(t("sharing.share.invitationCanceled")),
									onError: (error) => toast.error(getApiErrorMessage(error)),
								})
							}
						>
							<XIcon aria-hidden weight="bold" />
						</Button>
					</li>
				))}
			</ul>
		</section>
	);
}

/**
 * The Workspace access row: what the members of the project's workspace can do.
 * An editor sets Can edit or Can view. Setting or clearing Restricted needs the owner.
 */
function WorkspaceAccessRow({
	projectId,
	state,
}: {
	projectId: string;
	state: ProjectSharingState;
}) {
	const { t } = useTranslation();
	const update = useUpdateProjectWorkspaceAccess(projectId);
	const isOwner = state.role === "owner";
	const canChange =
		isRoleAtLeast(state.role, "editor") &&
		(isOwner || state.workspaceAccess !== "restricted");

	return (
		<section className="flex flex-wrap items-center gap-3 py-4">
			<span className={ACCESS_ICON_CLASS}>
				<BuildingsIcon weight="duotone" className="size-[18px]" aria-hidden />
			</span>
			<div className="min-w-0 flex-[1_0_10rem]">
				<h3 className={SECTION_TITLE_CLASS}>
					{t("sharing.share.workspaceAccessTitle")}
				</h3>
				<p className={HINT_CLASS}>
					{t("sharing.share.workspaceAccessHelp", {
						workspace: state.workspace.name,
					})}
				</p>
				{isRoleAtLeast(state.role, "editor") && !canChange ? (
					<p className={HINT_CLASS}>{t("sharing.share.restrictedOwnerOnly")}</p>
				) : null}
			</div>
			<Select
				value={state.workspaceAccess}
				disabled={!canChange || update.isPending}
				onValueChange={(value) => {
					const picked = projectWorkspaceAccesses.find(
						(option) => option === value,
					);
					if (picked === undefined) return;
					update.mutate(picked, {
						onSuccess: () =>
							toast.success(t("sharing.share.workspaceAccessSaved")),
						onError: (error) => toast.error(getApiErrorMessage(error)),
					});
				}}
			>
				<SelectTrigger
					aria-label={t("sharing.share.workspaceAccessTitle")}
					className={`${ROLE_TRIGGER_CLASS} max-sm:w-full`}
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{projectWorkspaceAccesses.map((option) => (
						<SelectItem
							key={option}
							value={option}
							disabled={option === "restricted" && !isOwner}
						>
							{t(`sharing.workspaceAccess.${option}`)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</section>
	);
}

/** The project invite link: create it, copy it, change its role, or turn it off. Editors and higher only. */
function InviteLinkRow({
	projectId,
	link,
}: {
	projectId: string;
	/** The active link from the sharing state; null when none. Editors always get the token. */
	link: ProjectSharingState["inviteLink"];
}) {
	const { t, locale } = useTranslation();
	const putLink = usePutProjectInviteLink(projectId);
	const deleteLink = useDeleteProjectInviteLink(projectId);
	// The role of the next link while no link exists. Viewer is the safer default.
	const [newLinkRole, setNewLinkRole] =
		useState<ProjectInviteLinkRole>("viewer");
	const isBusy = putLink.isPending || deleteLink.isPending;
	const linkUrl =
		link?.token === undefined
			? null
			: `${window.location.origin}/join/${link.token}`;

	function createLink(role: ProjectInviteLinkRole) {
		putLink.mutate(role, {
			onSuccess: () => toast.success(t("sharing.share.linkCreated")),
			onError: (error) => toast.error(getApiErrorMessage(error)),
		});
	}

	return (
		<section className="flex flex-col gap-3 py-5">
			<div className="flex flex-wrap items-center gap-3">
				<span className={ACCESS_ICON_CLASS}>
					<LinkSimpleIcon weight="bold" className="size-[18px]" aria-hidden />
				</span>
				<div className="min-w-0 flex-[1_0_10rem]">
					<h3 className={SECTION_TITLE_CLASS}>
						{t("sharing.share.linkTitle")}
					</h3>
					<p className={HINT_CLASS}>
						{link === null
							? t("sharing.share.linkNone")
							: t("sharing.share.linkHelp", {
									date: formatDate(link.expiresAt, locale, {
										dateStyle: "medium",
									}),
								})}
					</p>
				</div>
				<div className="flex items-center gap-2 max-sm:w-full">
					<Select
						value={link?.role ?? newLinkRole}
						disabled={isBusy}
						onValueChange={(value) => {
							const picked = projectInviteLinkRoles.find(
								(option) => option === value,
							);
							if (picked === undefined) return;
							// A new role needs a new link: the PUT revokes the old one.
							if (link === null) setNewLinkRole(picked);
							else if (picked !== link.role) createLink(picked);
						}}
					>
						<SelectTrigger
							aria-label={t("sharing.share.linkRole")}
							className={`${ROLE_TRIGGER_CLASS} max-sm:min-w-0 max-sm:flex-1`}
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{projectInviteLinkRoles.map((option) => (
								<SelectItem key={option} value={option}>
									{t(`sharing.roles.${option}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{link === null ? (
						<Button
							type="button"
							size="sm"
							disabled={isBusy}
							className="h-9 rounded-[12px] bg-night font-grotesk font-semibold text-[13px] text-paper shadow-key hover:bg-night/90 dark:bg-spark dark:text-night dark:hover:bg-spark/90"
							onClick={() => createLink(newLinkRole)}
						>
							<PlusIcon weight="bold" aria-hidden className="size-3.5" />
							{t("sharing.share.linkCreate")}
						</Button>
					) : (
						<Button
							size="sm"
							variant="ghost"
							className="h-9 rounded-[12px] font-grotesk text-[13px] text-destructive hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/10"
							disabled={isBusy}
							onClick={() =>
								deleteLink.mutate(undefined, {
									onSuccess: () =>
										toast.success(t("sharing.share.linkRevoked")),
									onError: (error) => toast.error(getApiErrorMessage(error)),
								})
							}
						>
							{t("sharing.share.linkRevoke")}
						</Button>
					)}
				</div>
			</div>
			{linkUrl !== null ? (
				<div className="flex items-center gap-2">
					<Input
						readOnly
						value={linkUrl}
						dir="ltr"
						aria-label={t("sharing.share.linkTitle")}
						className="min-w-0 flex-1 rounded-[12px] border-transparent bg-muted font-mono text-xs shadow-none focus-visible:ring-ember/20 md:text-xs"
						onFocus={(event) => event.currentTarget.select()}
					/>
					<Button
						size="sm"
						variant="outline"
						className="h-9 rounded-[12px] border-input bg-card font-grotesk text-[13px] shadow-none"
						onClick={() =>
							void copyAndToast(
								linkUrl,
								t("sharing.share.linkCopied"),
								t("sharing.share.copyFailed"),
							)
						}
					>
						<CopySimpleIcon aria-hidden weight="bold" />
						{t("sharing.share.linkCopy")}
					</Button>
				</div>
			) : null}
		</section>
	);
}

/** Copies the text and shows the result as a toast. */
async function copyAndToast(
	text: string,
	successMessage: string,
	failureMessage: string,
): Promise<void> {
	if (await copyToClipboard(text)) toast.success(successMessage);
	else toast.error(failureMessage);
}
