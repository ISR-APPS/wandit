/**
 * Builds external deep links from admin records to Sentry, AI Gateway, and Langfuse.
 * Used by conversation failure cards and the feedback detail view.
 * Reads optional `VITE_*` env URLs and validates HTTPS before rendering links.
 */
function safeHttpsUrl(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

/** Formats a `builder_turns.id` UUID into the 32-char Langfuse OTLP trace id. */
export function langfuseTraceIdFromTurnId(turnId: string): string {
	return turnId.replaceAll("-", "");
}

/** Builds a Sentry issue search link for one captured event id, or null when unconfigured. */
export function sentryEventUrl(eventId: string | null): string | null {
	const slug = (
		import.meta.env.VITE_SENTRY_ORG_SLUG as string | undefined
	)?.trim();

	if (!slug || !/^[a-z0-9-]+$/i.test(slug) || !eventId) {
		return null;
	}

	return `https://${slug}.sentry.io/issues/?query=id:${encodeURIComponent(eventId)}&statsPeriod=90d`;
}

/**
 * Builds a Langfuse trace URL for a V2 builder turn, or null when unconfigured.
 * Expects `VITE_LANGFUSE_PROJECT_URL` such as `https://cloud.langfuse.com/project/<id>`.
 */
export function langfuseTraceUrl(
	turnId: string | null,
	/** Optional override for tests; production reads `VITE_LANGFUSE_PROJECT_URL`. */
	configuredProjectUrl?: string,
): string | null {
	const rawProjectUrl =
		configuredProjectUrl ??
		(typeof import.meta.env.VITE_LANGFUSE_PROJECT_URL === "string"
			? import.meta.env.VITE_LANGFUSE_PROJECT_URL
			: undefined);
	const projectUrl = rawProjectUrl?.trim();

	if (!projectUrl || !turnId) {
		return null;
	}

	const base = safeHttpsUrl(projectUrl.replace(/\/+$/, ""));
	if (!base) {
		return null;
	}

	return `${base.replace(/\/+$/, "")}/traces/${encodeURIComponent(langfuseTraceIdFromTurnId(turnId))}`;
}

export function gatewayGenerationUrl(
	gatewayGenerationId: string | null,
): string | null {
	const template = (
		import.meta.env.VITE_ADMIN_GATEWAY_LOGS_URL_TEMPLATE as string | undefined
	)?.trim();

	if (
		!template ||
		!gatewayGenerationId ||
		!template.includes("{generationId}")
	) {
		return null;
	}

	return safeHttpsUrl(
		template.replaceAll(
			"{generationId}",
			encodeURIComponent(gatewayGenerationId),
		),
	);
}
