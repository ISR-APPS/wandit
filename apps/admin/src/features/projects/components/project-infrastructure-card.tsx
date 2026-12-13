/**
 * Infrastructure card of the admin project page: the Supabase backend, the Worker script, and the publish builds.
 * ProjectDetailPage renders it only for a role with costs:read. The admin compares the ids with the vendor dashboards.
 * It reads useAdminProjectInfrastructureQuery.
 */
import { ExternalLinkIcon, RefreshCwIcon, ServerIcon } from "lucide-react";
import type { PropsWithChildren } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import type { AdminProjectInfrastructure } from "@/features/projects/api/projects.dto";
import { useAdminProjectInfrastructureQuery } from "@/features/projects/api/projects.queries";
import {
	formatFileSize,
	formatProjectDateTime,
	formatWholeNumber,
	statusBadgeVariant,
	titleCase,
} from "@/features/projects/lib/project-detail-helpers";

import { ProjectSectionEmpty } from "./project-section-empty";

const ENGINE_LABEL: Record<AdminProjectInfrastructure["engine"], string> = {
	v1_page: "V1 page",
	v2_app: "V2 app",
};

type ProjectInfrastructureCardProps = {
	projectId: string;
};

/** Loads the infrastructure of one project. A V1 page shows no backend, no Worker script, and no builds. */
export function ProjectInfrastructureCard({
	projectId,
}: ProjectInfrastructureCardProps) {
	const query = useAdminProjectInfrastructureQuery(projectId);

	return (
		<Card className="shadow-none">
			<CardHeader>
				<div className="flex flex-wrap items-center gap-2">
					<CardTitle>Infrastructure</CardTitle>
					{query.data ? (
						<Badge variant="outline">{ENGINE_LABEL[query.data.engine]}</Badge>
					) : null}
				</div>
				<CardDescription>
					Vendor resources of this project. Compare the ids with the Supabase
					and Cloudflare dashboards.
				</CardDescription>
			</CardHeader>
			<CardContent>
				{query.isPending ? (
					<div
						className="space-y-3"
						role="status"
						aria-label="Loading infrastructure"
					>
						<Skeleton className="h-20 w-full" />
						<Skeleton className="h-32 w-full" />
					</div>
				) : query.isError ? (
					<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
						<div>
							<p className="font-medium text-sm">
								Infrastructure could not be loaded
							</p>
							<p className="mt-1 text-muted-foreground text-sm">
								{query.error instanceof Error
									? query.error.message
									: "Retry the request."}
							</p>
						</div>
						<Button
							type="button"
							size="sm"
							onClick={() => void query.refetch()}
						>
							<RefreshCwIcon aria-hidden="true" />
							Retry
						</Button>
					</div>
				) : (
					<InfrastructureContent infrastructure={query.data} />
				)}
			</CardContent>
		</Card>
	);
}

function InfrastructureContent({
	infrastructure,
}: {
	infrastructure: AdminProjectInfrastructure;
}) {
	const { backend, builds, workerScriptName } = infrastructure;

	return (
		<div className="space-y-6">
			<section className="space-y-3">
				<h3 className="font-medium text-sm">Supabase backend</h3>
				{backend ? (
					<dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
						<Fact label="Status">
							<Badge variant={statusBadgeVariant(backend.status)}>
								{titleCase(backend.status)}
							</Badge>
						</Fact>
						<Fact label="Region">{backend.region}</Fact>
						<Fact label="Created">
							{formatProjectDateTime(backend.createdAt)}
						</Fact>
						<Fact label="Paused">
							{formatProjectDateTime(backend.pausedAt)}
						</Fact>
						<Fact label="Last active">
							{formatProjectDateTime(backend.lastActiveAt)}
						</Fact>
						<Fact label="Project ref">
							{backend.ref ? (
								<a
									href={`https://supabase.com/dashboard/project/${encodeURIComponent(backend.ref)}`}
									target="_blank"
									rel="noreferrer"
									className="inline-flex items-center gap-1 break-all font-mono text-primary text-xs underline-offset-4 hover:underline"
								>
									{backend.ref}
									<ExternalLinkIcon
										aria-hidden="true"
										className="size-3 shrink-0"
									/>
								</a>
							) : (
								// The ref stays null while the provision task runs.
								<span className="text-muted-foreground">Not provisioned</span>
							)}
						</Fact>
						<Fact label="Provision run">
							<span className="break-all font-mono text-xs">
								{backend.triggerRunId ?? "—"}
							</span>
						</Fact>
					</dl>
				) : (
					<p className="text-muted-foreground text-sm">No backend</p>
				)}
			</section>

			<section className="space-y-3">
				<h3 className="font-medium text-sm">Cloudflare Worker script</h3>
				<p className="break-all font-mono text-xs">
					{workerScriptName ?? "No Worker script"}
				</p>
			</section>

			<section className="space-y-3">
				<h3 className="font-medium text-sm">Publish builds</h3>
				{builds.length > 0 ? (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Status</TableHead>
								<TableHead>Commit</TableHead>
								<TableHead className="text-right">Bytes</TableHead>
								<TableHead className="text-right">Files</TableHead>
								<TableHead>Trigger run</TableHead>
								<TableHead>Completed</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{builds.map((build) => (
								<TableRow key={build.id}>
									<TableCell>
										<Badge variant={statusBadgeVariant(build.status)}>
											{titleCase(build.status)}
										</Badge>
									</TableCell>
									<TableCell
										className="font-mono text-xs"
										title={build.commitSha}
									>
										{/* Seven characters, like a short git sha. */}
										{build.commitSha.slice(0, 7)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatFileSize(build.bytes)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{build.fileCount === null
											? "—"
											: formatWholeNumber(build.fileCount)}
									</TableCell>
									<TableCell className="break-all font-mono text-xs">
										{build.triggerRunId ?? "—"}
									</TableCell>
									<TableCell>
										{formatProjectDateTime(build.completedAt)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				) : (
					<ProjectSectionEmpty
						icon={<ServerIcon aria-hidden="true" />}
						title="No publish builds"
						description="Publish builds of a V2 app appear here."
					/>
				)}
			</section>
		</div>
	);
}

function Fact({ label, children }: PropsWithChildren<{ label: string }>) {
	return (
		<div className="min-w-0">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd className="mt-1 text-sm">{children}</dd>
		</div>
	);
}
