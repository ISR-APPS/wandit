/**
 * The project header opens this popover for the active page version.
 * It reads the deployment and domains, then starts publication through the workspace store.
 */

import { RocketLaunchIcon } from "@phosphor-icons/react/RocketLaunch";
import { Badge } from "@wandit/ui/components/badge";
import { Button } from "@wandit/ui/components/button";
import { Input } from "@wandit/ui/components/input";
import {
	Popover,
	PopoverArrow,
	PopoverContent,
	PopoverTrigger,
} from "@wandit/ui/components/popover";
import { Skeleton } from "@wandit/ui/components/skeleton";
import { cn } from "@wandit/ui/lib/utils";
import {
	ArrowUp,
	Check,
	ChevronRight,
	Copy,
	ExternalLink,
	Globe2,
	Link2,
	Loader2,
	Pencil,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";

import { Spark } from "@/components/logo";
import { ExternalDomainConnectDialog } from "@/features/domains";
import type { Domain } from "@/features/domains/api/domains.dto";
import { useDomainsQuery } from "@/features/domains/api/domains.queries";
import {
	domainLiveUrl,
	isDomainTransitional,
} from "@/features/domains/lib/helpers";
import { KeycapButton } from "@/features/landing";
import { useWorkspace as useActiveWorkspace } from "@/features/workspaces/lib/workspace-provider";
import { useTranslation } from "@/lib/i18n";
import { PUBLISHED_DOMAIN } from "../../lib/constants";
import { isValidSlug } from "../../lib/helpers";
import { displaySlug, publishableVersion } from "../../lib/publish-state";
import { useWorkspace } from "../../lib/store";
import { DomainPurchaseDialog } from "./domain-purchase-dialog";

const PUBLISH_DOMAIN_POLL_INTERVAL_MS = 12_000;

type PublishDomain = Pick<Domain, "isPrimary" | "name" | "source" | "status">;

export function selectPublishDomains(domains: PublishDomain[]) {
	const purchasedDomain =
		domains.find(
			(domain) =>
				domain.source === "purchased" && isDomainTransitional(domain.status),
		) ??
		domains.find(
			(domain) =>
				domain.source === "purchased" &&
				domain.status === "active" &&
				domain.isPrimary,
		) ??
		domains.find(
			(domain) => domain.source === "purchased" && domain.status === "active",
		) ??
		null;
	const activeExternalDomain =
		domains.find(
			(domain) =>
				domain.source === "external" &&
				domain.status === "active" &&
				domain.isPrimary,
		) ??
		domains.find(
			(domain) => domain.source === "external" && domain.status === "active",
		) ??
		null;
	const customDomain =
		(purchasedDomain?.status === "active" ? purchasedDomain : null) ??
		activeExternalDomain;

	return { activeExternalDomain, customDomain, purchasedDomain };
}

/** The deployment status sets the action label even when the project has a custom domain. */
export function PublishPopover() {
	const { t } = useTranslation();
	const { actorCanManageWorkspace } = useActiveWorkspace();
	const {
		deployment,
		deploymentPending,
		draftSlug,
		project,
		projectId,
		previewVersion,
		publish,
		publishPending,
		serverActiveVersion,
		updateSlug,
		versions,
	} = useWorkspace();
	const domains = useDomainsQuery(projectId, {
		refetchInterval: PUBLISH_DOMAIN_POLL_INTERVAL_MS,
	});
	const { activeExternalDomain, customDomain, purchasedDomain } =
		selectPublishDomains(domains.data ?? []);

	// Display + intent only: the server generates the real slug when the first
	// publish omits one, so an unresolvable name just shows a placeholder stem.
	const slug = displaySlug(deployment, draftSlug, project?.name) || "site";
	const subdomain = `${slug}${PUBLISHED_DOMAIN}`;

	const [popoverOpen, setPopoverOpen] = useState(false);
	const [purchaseOpen, setPurchaseOpen] = useState(false);
	const [connectOpen, setConnectOpen] = useState(false);
	const [editingSlug, setEditingSlug] = useState(false);
	const [slugDraft, setSlugDraft] = useState(slug);

	useEffect(() => {
		if (!editingSlug) setSlugDraft(slug);
	}, [editingSlug, slug]);

	if (deploymentPending || !deployment) {
		return <Skeleton className="h-8 w-24 rounded-xl max-lg:w-8" />;
	}

	const publishing = deployment.uiState === "publishing" || publishPending;
	const published = deployment.uiState === "published";
	const failed = deployment.uiState === "failed";
	const versionToPublish = publishableVersion(
		deployment,
		previewVersion,
		serverActiveVersion,
	);
	const canPublish = versionToPublish !== null && !publishPending;
	const publishableVersionNumber = versionToPublish?.number ?? null;
	const liveVersionNumber =
		versions.find((version) => version.id === deployment.publishedVersionId)
			?.number ?? null;
	const latestVersionNeedsPublishing =
		published &&
		serverActiveVersion !== null &&
		serverActiveVersion.id !== deployment.publishedVersionId;
	const showPurchasedDomainCard =
		purchasedDomain !== null &&
		(purchasedDomain.status !== "active" || !published);

	const saveSlug = () => {
		const normalized = isValidSlug(slugDraft) ? slugDraft : slug;
		setSlugDraft(normalized);
		setEditingSlug(false);
		if (normalized !== slug) updateSlug(normalized);
	};

	const copyUrl = async (url: string) => {
		await navigator.clipboard.writeText(url);
		toast.success(t("workspace.publish.linkCopied"));
	};

	const openPurchase = () => {
		setPopoverOpen(false);
		setPurchaseOpen(true);
	};

	const openConnect = () => {
		setPopoverOpen(false);
		setConnectOpen(true);
	};

	const requestPublish = () => {
		if (versionToPublish === null) return;
		setPopoverOpen(false);
		publish({ version: versionToPublish });
	};

	const handlePurchaseOpenChange = (nextOpen: boolean) => {
		setPurchaseOpen(nextOpen);
		if (!nextOpen) {
			queueMicrotask(() => setPopoverOpen(true));
		}
	};

	const handleConnectOpenChange = (nextOpen: boolean) => {
		setConnectOpen(nextOpen);
		if (!nextOpen) {
			queueMicrotask(() => setPopoverOpen(true));
		}
	};

	const publishFromConnect = () => {
		setConnectOpen(false);
		requestPublish();
	};

	// Published state comes from the deployment only — owning a custom domain
	// does not mean the page is live on it.
	const triggerLabel = publishing
		? t("workspace.publish.publishing")
		: published
			? latestVersionNeedsPublishing
				? t("workspace.publish.update")
				: t("workspace.publish.published")
			: t("workspace.publish.publish");

	return (
		<>
			<Popover modal open={popoverOpen} onOpenChange={setPopoverOpen}>
				<PopoverTrigger asChild>
					<KeycapButton
						type="button"
						size="sm"
						title={triggerLabel}
						className="h-8 px-3 text-[13px] aria-expanded:translate-y-(--keycap-depth) aria-expanded:shadow-none max-lg:size-8 max-lg:px-0"
					>
						{publishing ? (
							<Loader2
								data-icon="inline-start"
								className="size-4 motion-safe:animate-spin"
							/>
						) : published && !latestVersionNeedsPublishing ? (
							<Check className="size-4" aria-hidden />
						) : (
							<RocketLaunchIcon
								weight="duotone"
								className="size-4"
								aria-hidden
							/>
						)}
						<span className="max-lg:sr-only">{triggerLabel}</span>
					</KeycapButton>
				</PopoverTrigger>

				{popoverOpen
					? createPortal(
							<div
								aria-hidden
								className="pointer-events-auto fixed inset-x-0 top-28 bottom-0 z-40 bg-foreground/15 md:top-18"
							/>,
							document.body,
						)
					: null}

				<PopoverContent
					align="end"
					alignOffset={-2}
					sideOffset={10}
					className="scroll-warm max-h-(--radix-popover-content-available-height) w-[min(404px,calc(100vw-1.5rem))] overflow-y-auto p-0"
				>
					<PopoverArrow className="size-3" />
					{customDomain && published && !showPurchasedDomainCard ? (
						<CustomDomainLiveContent
							canPublish={canPublish}
							domain={customDomain}
							latestVersionNeedsPublishing={latestVersionNeedsPublishing}
							liveVersionNumber={liveVersionNumber}
							publishableVersionNumber={publishableVersionNumber}
							subdomain={subdomain}
							subdomainPublishing={publishing}
							secondaryDomain={
								customDomain.source === "purchased"
									? activeExternalDomain
									: null
							}
							onCopy={copyUrl}
							onPublish={requestPublish}
						/>
					) : (
						<SubdomainContent
							slug={slug}
							slugDraft={slugDraft}
							subdomain={subdomain}
							live={published}
							latestVersionNeedsPublishing={latestVersionNeedsPublishing}
							liveVersionNumber={liveVersionNumber}
							publishing={publishing}
							failed={failed}
							failedDetail={deployment.error}
							canPublish={canPublish}
							publishableVersionNumber={publishableVersionNumber}
							purchasedDomain={purchasedDomain}
							secondaryDomain={published ? activeExternalDomain : null}
							editingSlug={editingSlug}
							onSlugDraftChange={setSlugDraft}
							onEditSlug={() => setEditingSlug(true)}
							onCancelSlug={() => {
								setSlugDraft(slug);
								setEditingSlug(false);
							}}
							onSaveSlug={saveSlug}
							onCopy={copyUrl}
							onOpenConnect={actorCanManageWorkspace ? openConnect : undefined}
							onOpenPurchase={
								actorCanManageWorkspace ? openPurchase : undefined
							}
							onPublish={requestPublish}
						/>
					)}
				</PopoverContent>
			</Popover>

			{actorCanManageWorkspace ? (
				<>
					<DomainPurchaseDialog
						open={purchaseOpen}
						onOpenChange={handlePurchaseOpenChange}
						projectId={projectId}
						suggestedStem={slug.replaceAll("-", "")}
					/>
					<ExternalDomainConnectDialog
						open={connectOpen}
						onOpenChange={handleConnectOpenChange}
						projectId={projectId}
						isPublished={deployment.publishedVersionId !== null}
						canPublish={canPublish}
						onPublish={publishFromConnect}
					/>
				</>
			) : null}
		</>
	);
}

function PublishStatusHeader({
	latestVersionNeedsPublishing,
	liveVersionNumber,
	state,
}: {
	latestVersionNeedsPublishing: boolean;
	liveVersionNumber: number | null;
	state: "draft" | "publishing" | "published" | "failed";
}) {
	const { t } = useTranslation();
	const label =
		state === "publishing"
			? t("workspace.publish.publishing")
			: state === "published"
				? t("workspace.publish.published")
				: state === "failed"
					? t("workspace.publish.failed")
					: t("workspace.publish.popover.notPublished");

	return (
		<header className="flex items-center gap-[9px] px-4 pt-[15px] pb-3">
			<span
				aria-hidden
				className={cn(
					"size-[9px] shrink-0 rounded-full",
					state === "draft" && "bg-stone",
					state === "publishing" &&
						"animate-pulse-soft bg-primary shadow-[0_0_0_3px_color-mix(in_oklab,var(--primary)_16%,transparent)]",
					state === "published" &&
						"bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_18%,transparent)]",
					state === "failed" &&
						"bg-destructive shadow-[0_0_0_3px_color-mix(in_oklab,var(--destructive)_18%,transparent)]",
				)}
			/>
			<div className="min-w-0 flex-1">
				<div className="truncate font-semibold text-[15.5px] tracking-[-0.4px]">
					{label}
				</div>
				{state === "published" ? (
					<div className="mt-0.5 text-muted-foreground text-xs">
						{latestVersionNeedsPublishing && liveVersionNumber !== null
							? t("workspace.publish.popover.liveVersionMeta", {
									n: liveVersionNumber,
								})
							: t("workspace.publish.popover.publishedMeta")}
					</div>
				) : null}
			</div>
		</header>
	);
}

function SubdomainContent({
	slug,
	slugDraft,
	subdomain,
	live,
	latestVersionNeedsPublishing,
	liveVersionNumber,
	publishing,
	failed,
	failedDetail,
	canPublish,
	publishableVersionNumber,
	purchasedDomain,
	secondaryDomain,
	editingSlug,
	onSlugDraftChange,
	onEditSlug,
	onCancelSlug,
	onSaveSlug,
	onCopy,
	onOpenConnect,
	onOpenPurchase,
	onPublish,
}: {
	slug: string;
	slugDraft: string;
	subdomain: string;
	live: boolean;
	latestVersionNeedsPublishing: boolean;
	liveVersionNumber: number | null;
	publishing: boolean;
	failed: boolean;
	failedDetail: string | null;
	canPublish: boolean;
	publishableVersionNumber: number | null;
	purchasedDomain: Pick<Domain, "name" | "source" | "status"> | null;
	secondaryDomain: Pick<Domain, "name" | "source"> | null;
	editingSlug: boolean;
	onSlugDraftChange: (value: string) => void;
	onEditSlug: () => void;
	onCancelSlug: () => void;
	onSaveSlug: () => void;
	onCopy: (url: string) => Promise<void>;
	onOpenConnect?: () => void;
	onOpenPurchase?: () => void;
	onPublish: () => void;
}) {
	const { t } = useTranslation();
	const href = `https://${subdomain}`;
	const state = publishing
		? "publishing"
		: live
			? "published"
			: failed
				? "failed"
				: "draft";

	return (
		<>
			<PublishStatusHeader
				latestVersionNeedsPublishing={latestVersionNeedsPublishing}
				liveVersionNumber={liveVersionNumber}
				state={state}
			/>

			<div className="flex flex-col gap-[9px] px-4 pb-3.5">
				<div className="mt-0.5 font-medium text-muted-foreground text-xs">
					{t("workspace.publish.popover.websiteUrl")}
				</div>

				<div className="flex min-h-13 items-center gap-[11px] rounded-[14px] border bg-secondary px-3 py-2.5">
					<span className="grid size-7 shrink-0 place-items-center rounded-lg bg-gradient-ember">
						<Spark className="size-3.5 text-background" />
					</span>

					{editingSlug ? (
						<div className="flex min-w-0 flex-1 items-center gap-1">
							<Input
								autoFocus
								value={slugDraft}
								onChange={(event) =>
									onSlugDraftChange(event.target.value.toLowerCase())
								}
								onKeyDown={(event) => {
									if (event.key === "Enter") onSaveSlug();
									if (event.key === "Escape") onCancelSlug();
								}}
								aria-label={t("workspace.publish.popover.editSubdomain")}
								className="h-8 min-w-0 rounded-lg bg-background font-semibold"
								dir="ltr"
							/>
							<span
								dir="ltr"
								className="shrink-0 text-muted-foreground text-xs"
							>
								{PUBLISHED_DOMAIN}
							</span>
							<Button
								size="icon-sm"
								variant="ghost"
								onClick={onSaveSlug}
								disabled={!isValidSlug(slugDraft)}
								aria-label={t("workspace.publish.popover.saveSubdomain")}
							>
								<Check />
							</Button>
						</div>
					) : (
						<>
							<span dir="ltr" className="min-w-0 flex-1 truncate text-[14.5px]">
								<span className="font-semibold">{slug}</span>
								<span className="text-muted-foreground">
									{PUBLISHED_DOMAIN}
								</span>
							</span>
							{live ? (
								<>
									<Button
										size="icon-sm"
										variant="ghost"
										onClick={() => void onCopy(href)}
										aria-label={t("workspace.publish.copyLink")}
									>
										<Copy />
									</Button>
									<Button size="icon-sm" variant="ghost" asChild>
										<a
											href={href}
											target="_blank"
											rel="noreferrer"
											aria-label={t("workspace.publish.openLive")}
										>
											<ExternalLink />
										</a>
									</Button>
								</>
							) : (
								<Button
									size="icon-sm"
									variant="ghost"
									onClick={onEditSlug}
									aria-label={t("workspace.publish.popover.editSubdomain")}
								>
									<Pencil />
								</Button>
							)}
						</>
					)}
				</div>

				<div className="flex items-center gap-[11px] rounded-[14px] border px-3 py-3">
					<Globe2 className="size-4 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1 text-[13.5px]">
						{t("workspace.publish.popover.visibility")}
					</span>
				</div>

				{purchasedDomain ? (
					<>
						<PurchasedDomainCard domain={purchasedDomain} onCopy={onCopy} />
						{secondaryDomain ? (
							<SecondaryDomainLink domain={secondaryDomain} />
						) : null}
					</>
				) : onOpenConnect && onOpenPurchase ? (
					<DomainEntryActions
						onOpenConnect={onOpenConnect}
						onOpenPurchase={onOpenPurchase}
					/>
				) : null}
			</div>

			<footer className="flex flex-wrap items-center gap-3 border-t bg-secondary px-4 py-[13px]">
				<span
					className={cn(
						"min-w-0 flex-1 text-xs",
						failed ? "text-destructive" : "text-muted-foreground",
					)}
				>
					{live
						? publishableVersionNumber !== null && liveVersionNumber !== null
							? t("workspace.publish.popover.updateHint", {
									live: liveVersionNumber,
									n: publishableVersionNumber,
								})
							: t("workspace.publish.popover.publishedHint")
						: failed
							? (failedDetail ?? t("workspace.publish.failedHint"))
							: t("workspace.publish.popover.freeTiming")}
				</span>
				{live ? (
					<div className="flex shrink-0 items-center gap-1.5">
						<Button size="lg" variant="outline" asChild>
							<a href={href} target="_blank" rel="noreferrer">
								<ExternalLink data-icon="inline-start" />
								{t("workspace.publish.popover.openLivePage")}
							</a>
						</Button>
						{publishableVersionNumber !== null ? (
							<Button
								size="lg"
								onClick={onPublish}
								disabled={!canPublish || publishing}
								dir="auto"
							>
								<ArrowUp data-icon="inline-start" />
								{t("workspace.publish.confirmVersion", {
									n: publishableVersionNumber,
								})}
							</Button>
						) : null}
					</div>
				) : (
					<Button
						size="lg"
						onClick={onPublish}
						disabled={!canPublish || publishing}
					>
						{publishing ? (
							<Loader2 data-icon="inline-start" className="animate-spin" />
						) : (
							<ArrowUp data-icon="inline-start" />
						)}
						{publishing
							? t("workspace.publish.publishing")
							: failed
								? t("workspace.publish.retryCta")
								: t("workspace.publish.publish")}
					</Button>
				)}
			</footer>
		</>
	);
}

export function DomainEntryActions({
	onOpenConnect,
	onOpenPurchase,
}: {
	onOpenConnect: () => void;
	onOpenPurchase: () => void;
}) {
	const { t } = useTranslation();

	return (
		<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
			<DomainEntryAction
				title={t("workspace.publish.popover.buyDomainTitle")}
				description={t("workspace.publish.popover.buyDomainDescription")}
				icon={Globe2}
				onClick={onOpenPurchase}
			/>
			<DomainEntryAction
				title={t("workspace.publish.popover.connectOwnedTitle")}
				description={t("workspace.publish.popover.connectOwnedDescription")}
				icon={Link2}
				onClick={onOpenConnect}
			/>
		</div>
	);
}

function DomainEntryAction({
	title,
	description,
	icon: Icon,
	onClick,
}: {
	title: string;
	description: string;
	icon: typeof Globe2;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="group flex min-h-[104px] w-full flex-col items-start gap-2 rounded-[14px] border border-primary/30 bg-primary/5 px-3 py-3 text-start outline-none transition-[transform,background-color,border-color] hover:border-primary/45 hover:bg-primary/10 focus-visible:ring-[3px] focus-visible:ring-ring/30 active:scale-[0.99]"
		>
			<span className="flex w-full items-center justify-between gap-2">
				<span className="grid size-[32px] shrink-0 place-items-center rounded-[10px] bg-primary/10 text-ember-text">
					<Icon className="size-4" strokeWidth={1.8} />
				</span>
				<ChevronRight className="size-4 shrink-0 text-ember-text transition-transform group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
			</span>
			<span>
				<span className="block font-medium text-[13px] leading-snug">
					{title}
				</span>
				<span className="mt-1 block text-[11px] text-muted-foreground leading-relaxed">
					{description}
				</span>
			</span>
		</button>
	);
}

export function PurchasedDomainCard({
	domain,
	onCopy,
}: {
	domain: Pick<Domain, "name" | "source" | "status">;
	onCopy: (url: string) => Promise<void>;
}) {
	const { t } = useTranslation();
	const active = domain.status === "active";
	const domainUrl = domainLiveUrl(domain);

	return (
		<div className="flex min-h-[58px] items-center gap-3 rounded-[14px] border border-primary/30 bg-primary/5 px-3 py-3">
			<span className="grid size-[34px] shrink-0 place-items-center rounded-[10px] bg-primary/10 text-ember-text">
				{active ? (
					<Check className="size-[17px]" strokeWidth={1.8} />
				) : (
					<Loader2 className="size-[17px] animate-spin" strokeWidth={1.8} />
				)}
			</span>
			<span className="min-w-0 flex-1">
				<span dir="ltr" className="block truncate font-semibold text-sm">
					{active ? domainUrl : domain.name}
				</span>
				{active ? null : (
					<span className="mt-0.5 block text-muted-foreground text-xs leading-relaxed">
						{t("workspace.publish.popover.domainConfiguring")}
					</span>
				)}
			</span>
			{active ? (
				<>
					<Button
						size="icon-sm"
						variant="ghost"
						onClick={() => void onCopy(domainUrl)}
						aria-label={t("workspace.publish.copyLink")}
					>
						<Copy />
					</Button>
					<Button size="icon-sm" variant="ghost" asChild>
						<a
							href={domainUrl}
							target="_blank"
							rel="noreferrer"
							aria-label={t("workspace.publish.popover.openDomain")}
						>
							<ExternalLink />
						</a>
					</Button>
				</>
			) : null}
		</div>
	);
}

function SecondaryDomainLink({
	domain,
}: {
	domain: Pick<Domain, "name" | "source">;
}) {
	const { t } = useTranslation();
	const domainUrl = domainLiveUrl(domain);

	return (
		<Button
			variant="ghost"
			className="h-auto min-w-0 justify-start gap-2 self-start px-2 py-1.5 text-muted-foreground text-xs"
			asChild
		>
			<a
				href={domainUrl}
				target="_blank"
				rel="noreferrer"
				aria-label={t("workspace.publish.popover.openDomain")}
			>
				<ExternalLink className="size-3.5" />
				<span dir="ltr" className="truncate">
					{domainUrl}
				</span>
			</a>
		</Button>
	);
}

export function CustomDomainLiveContent({
	canPublish,
	domain,
	latestVersionNeedsPublishing,
	liveVersionNumber,
	publishableVersionNumber,
	subdomain,
	subdomainPublishing,
	secondaryDomain,
	onCopy,
	onPublish,
}: {
	canPublish: boolean;
	domain: Pick<Domain, "isPrimary" | "name" | "source">;
	latestVersionNeedsPublishing: boolean;
	liveVersionNumber: number | null;
	publishableVersionNumber: number | null;
	subdomain: string;
	subdomainPublishing: boolean;
	secondaryDomain?: Pick<Domain, "name" | "source"> | null;
	onCopy: (url: string) => Promise<void>;
	onPublish: () => void;
}) {
	const { t } = useTranslation();
	const domainUrl = domainLiveUrl(domain);

	return (
		<>
			<PublishStatusHeader
				latestVersionNeedsPublishing={latestVersionNeedsPublishing}
				liveVersionNumber={liveVersionNumber}
				state="published"
			/>

			<div className="flex flex-col gap-[9px] px-4 pb-3.5">
				<div className="mt-0.5 font-medium text-muted-foreground text-xs">
					{t("workspace.publish.popover.liveOn")}
				</div>

				<div className="flex items-center gap-[9px] rounded-[14px] border bg-secondary px-3 py-2.5">
					<span
						aria-hidden
						className="size-2 shrink-0 rounded-full bg-success shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_18%,transparent)]"
					/>
					<span
						dir="ltr"
						className="min-w-0 flex-1 truncate font-semibold text-sm"
					>
						{domainUrl}
					</span>
					{domain.isPrimary ? (
						<Badge variant="outline">
							{t("workspace.publish.popover.primary")}
						</Badge>
					) : null}
					<Button
						size="icon-sm"
						variant="ghost"
						onClick={() => void onCopy(domainUrl)}
						aria-label={t("workspace.publish.copyLink")}
					>
						<Copy />
					</Button>
					<Button size="icon-sm" variant="ghost" asChild>
						<a
							href={domainUrl}
							target="_blank"
							rel="noreferrer"
							aria-label={t("workspace.publish.popover.openDomain")}
						>
							<ExternalLink />
						</a>
					</Button>
				</div>

				<div className="flex items-center gap-[11px] rounded-[14px] border px-3 py-3">
					<span className="grid size-7 shrink-0 place-items-center rounded-lg bg-gradient-ember">
						<Spark className="size-3.5 text-background" />
					</span>
					<span dir="ltr" className="min-w-0 flex-1 truncate text-[13.5px]">
						{subdomain}
					</span>
					<span className="shrink-0 text-muted-foreground text-xs">
						{subdomainPublishing
							? t("workspace.publish.popover.stillPublishing")
							: t(
									domain.isPrimary
										? "workspace.publish.popover.alsoLive"
										: "workspace.publish.popover.primary",
								)}
					</span>
				</div>

				<div className="flex items-center gap-[11px] rounded-[14px] border px-3 py-3">
					<Globe2 className="size-4 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1 text-[13.5px]">
						{t("workspace.publish.popover.visibility")}
					</span>
				</div>

				{secondaryDomain ? (
					<SecondaryDomainLink domain={secondaryDomain} />
				) : null}
			</div>

			<footer className="flex flex-wrap items-center gap-3 border-t bg-secondary px-4 py-[13px]">
				<span className="min-w-0 flex-1 text-muted-foreground text-xs">
					{t("workspace.publish.popover.customConnectedHint")}
				</span>
				<div className="flex shrink-0 items-center gap-1.5">
					<Button size="lg" variant="outline" asChild>
						<a href={domainUrl} target="_blank" rel="noreferrer">
							<ExternalLink data-icon="inline-start" />
							{t("workspace.publish.popover.openDomain")}
						</a>
					</Button>
					{publishableVersionNumber !== null ? (
						<Button
							size="lg"
							onClick={onPublish}
							disabled={!canPublish || subdomainPublishing}
							dir="auto"
						>
							<ArrowUp data-icon="inline-start" />
							{t("workspace.publish.confirmVersion", {
								n: publishableVersionNumber,
							})}
						</Button>
					) : null}
				</div>
			</footer>
		</>
	);
}
