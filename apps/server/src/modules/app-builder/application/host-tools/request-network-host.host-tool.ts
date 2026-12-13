/**
 * The `request_network_host` host tool of the builder turn (WANDIT-180).
 * `BuilderHostToolRegistry` builds it once per turn with `user-approval`, so
 * the user approves before it runs. On approval one short DB transaction stores
 * the host and audit row, then applies the host to the live sandbox with a
 * timeout so no DB connection stays open across external vendor API I/O.
 */
import {
	type RequestNetworkHostToolInput,
	type RequestNetworkHostToolOutput,
	requestNetworkHostToolInputSchema,
} from "@wandit/contracts";
import { type Tool, tool } from "ai";

import type { HostToolContext } from "../../domain/ports/host-tools";
import type { AuditEventsRepository } from "../../infrastructure/persistence/audit-events.repository";
import type { ProjectNetworkHostsRepository } from "../../infrastructure/persistence/project-network-hosts.repository";
import {
	isSupabaseHost,
	isValidNetworkHost,
} from "../../infrastructure/sandbox/network-policy";

// 15 s cap on the external Vercel Sandbox API call so a hung network request never stalls the turn.
const ALLOW_HOST_TIMEOUT_MS = 15_000;

// Races `sandbox.allowHost` against a timeout and clears the timer on settle.
async function allowHostWithTimeout(
	allowHost: (host: string) => Promise<void>,
	host: string,
	timeoutMs: number,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			allowHost(host),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`allowHost timed out after ${timeoutMs} ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

/** What the registry hands the network-host tool factory. */
export type RequestNetworkHostHostToolDeps = {
	/**
	 * Appends the approved host to `projects.networkAllowedHosts`. Its
	 * `transaction` holds the host write and the audit row as one unit.
	 */
	networkHosts: Pick<
		ProjectNetworkHostsRepository,
		"appendHost" | "transaction"
	>;
	/** Writes the `network.host_allowed` audit row. */
	audit: Pick<AuditEventsRepository, "insert">;
	/** Warn sink for a failed policy update; `logger` in the task. */
	logger: Pick<Console, "warn">;
};

/**
 * Builds the AI SDK tool the harness sees. The registry marks it
 * `user-approval`, so `execute` runs only after the user approves; a denial
 * never reaches this body and changes nothing.
 */
export function createRequestNetworkHostTool(
	deps: RequestNetworkHostHostToolDeps,
	context: HostToolContext,
): Tool<RequestNetworkHostToolInput, RequestNetworkHostToolOutput> {
	return tool({
		description:
			"Request permission to reach ONE extra network host from the " +
			"sandbox, for example an API the app calls. The user approves the " +
			"request. `host` is a public DNS name (one optional `*` label), " +
			"never an IP address. On approval the host becomes reachable with " +
			"no restart. Do not use it for hosts already on the allow list.",
		inputSchema: requestNetworkHostToolInputSchema,
		execute: async ({
			host,
			reason,
		}): Promise<RequestNetworkHostToolOutput> => {
			// DNS is case-insensitive; store one canonical form so the next
			// sandbox start accepts the same host through `buildNetworkPolicy`.
			const normalized = host.trim().toLowerCase();
			// Security check: only a public DNS name, not an IP or private label.
			// A hostname that resolves into a denied range still fails at the
			// vendor firewall, because the deny ranges outrank the allow list.
			if (!isValidNetworkHost(normalized)) {
				return {
					reason: "host is not a valid public DNS name",
					status: "denied",
				};
			}
			// Security (WANDIT-283): the sandbox reaches only its own Supabase
			// host. Another `supabase.co` project or `supabase.com` can receive
			// stolen data.
			if (isSupabaseHost(normalized)) {
				return {
					reason:
						"Supabase hosts are not allowed; the sandbox reaches the project's own backend while it is active",
					status: "denied",
				};
			}
			try {
				// Commit the DB transaction BEFORE calling the external Vercel Sandbox
				// API so the single pool connection is never held open across vendor I/O.
				await deps.networkHosts.transaction(async (tx) => {
					await deps.networkHosts.appendHost(context.projectId, normalized, tx);
					await deps.audit.insert(
						{
							action: "network.host_allowed",
							actorUserId: context.actorUserId,
							metadata: { host: normalized, reason },
							organizationId: context.organizationId,
							projectId: context.projectId,
							targetId: context.projectId,
							targetType: "project",
						},
						tx,
					);
				});
			} catch (error) {
				// The DB transaction rolled back, so nothing was stored or applied.
				deps.logger.warn("host-tool.request_network_host.failed", {
					message: error instanceof Error ? error.message : String(error),
					projectId: context.projectId,
				});
				return { reason: "could not apply the host", status: "denied" };
			}

			try {
				await allowHostWithTimeout(
					(hostToAllow) => context.sandbox.allowHost(hostToAllow),
					normalized,
					ALLOW_HOST_TIMEOUT_MS,
				);
				return { host: normalized, status: "allowed" };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.logger.warn("host-tool.request_network_host.live-allow-failed", {
					host: normalized,
					message,
					projectId: context.projectId,
				});
				// LIMIT: ProjectNetworkHostsRepository has no removeHost method yet, so
				// a failed live allow leaves the host stored for the next sandbox start.
				// Upgrade: add removeHost to ProjectNetworkHostsRepository and remove it here.
				try {
					await deps.audit.insert({
						action: "network.host_allow_failed",
						actorUserId: context.actorUserId,
						metadata: { error: message, host: normalized, reason },
						organizationId: context.organizationId,
						projectId: context.projectId,
						targetId: context.projectId,
						targetType: "project",
					});
				} catch (auditError) {
					deps.logger.warn(
						"host-tool.request_network_host.compensate-audit-failed",
						{
							message:
								auditError instanceof Error
									? auditError.message
									: String(auditError),
							projectId: context.projectId,
						},
					);
				}
				return { reason: "could not apply the host", status: "denied" };
			}
		},
	});
}
