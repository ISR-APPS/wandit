/**
 * Checks if the request is logged in.
 *
 * Express version: this is like auth middleware that runs before routes.
 * Nest version: a "guard" decides if a controller method is allowed to run.
 *
 * If login is valid, this guard puts `request.user` and `request.session` on the
 * request so controllers can use `@CurrentUser()`.
 */
import {
	type CanActivate,
	type ExecutionContext,
	Inject,
	Injectable,
	Logger,
	UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { AdminAuth, Auth } from "@wandit/auth";
import { sql } from "@wandit/db";
import { Sentry } from "@wandit/observability/nestjs";

import {
	DATABASE,
	type Database,
} from "../../../../../infrastructure/database/database.constants";
import { toWebHeaders } from "../../../../../infrastructure/http/fastify-headers";
import { UserActivityService } from "../../../application/services/user-activity.service";
import {
	ADMIN_AUTH_INSTANCE,
	ADMIN_AUTH_SURFACE,
	AUTH_INSTANCE,
	AUTH_SURFACE_KEY,
} from "../../../auth.constants";
import { isBanActive } from "../../../domain/ban";
import { IS_PUBLIC_KEY } from "../decorators/public.decorator";
import type { MaybeAuthenticatedRequest } from "../types/authenticated-request";

// How stale `user.last_seen_at` may get before the next request refreshes it.
const LAST_SEEN_THROTTLE_MINUTES = 5;
// Unit conversion: 5 minutes in milliseconds for the in-memory throttle cache.
const LAST_SEEN_THROTTLE_MS = LAST_SEEN_THROTTLE_MINUTES * 60_000;
// Upper bound on cached user ids per API process.
const LAST_SEEN_CACHE_MAX_ENTRIES = 10_000;

// High-frequency polling endpoints must not trigger `last_seen_at` updates.
function isLastSeenPollingRequest(
	request: Pick<MaybeAuthenticatedRequest, "method" | "routeOptions" | "url">,
): boolean {
	if (request.method?.toUpperCase() !== "GET") {
		return false;
	}
	const rawPath = request.routeOptions?.url ?? request.url ?? "";
	const [path = ""] = rawPath.split(/[?#]/, 1);
	const normalized =
		path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
	return (
		normalized.endsWith("/turns/active") ||
		normalized.endsWith("/preview-token")
	);
}

// `@Injectable()` lets Nest create this class and pass its dependencies into the
// constructor. A guard returns true to continue or throws to stop the request.
@Injectable()
export class AuthGuard implements CanActivate {
	private readonly logger = new Logger(AuthGuard.name);
	// Cache: skips redundant Postgres UPDATE calls within the 5-minute throttle window.
	// LIMIT: 10,000 cached user ids per API process. Upgrade: move throttle to Redis when process count grows.
	private readonly lastSeenCache = new Map<string, number>();

	constructor(
		// Injection tokens keep the two Better Auth instances explicit. Reflector
		// selects exactly one from route metadata before any cookie is parsed.
		@Inject(AUTH_INSTANCE) private readonly auth: Auth,
		@Inject(ADMIN_AUTH_INSTANCE) private readonly adminAuth: AdminAuth,
		@Inject(Reflector)
		private readonly reflector: Reflector,
		@Inject(DATABASE) private readonly db: Database,
		@Inject(UserActivityService)
		private readonly userActivityService: UserActivityService,
	) {}

	// Nest runs this before the controller method.
	async canActivate(context: ExecutionContext) {
		// `@Public()` sets a flag. If the flag exists, skip login checks.
		const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
			context.getHandler(),
			context.getClass(),
		]);

		if (isPublic) {
			return true;
		}

		// Get the real Fastify request object.
		const request = context
			.switchToHttp()
			.getRequest<MaybeAuthenticatedRequest>();
		// Both cookies coexist on the API host. Route metadata — never fallback
		// ordering — decides which Better Auth instance may authenticate them.
		const surface = this.reflector.getAllAndOverride<string>(AUTH_SURFACE_KEY, [
			context.getHandler(),
			context.getClass(),
		]);
		const auth = surface === ADMIN_AUTH_SURFACE ? this.adminAuth : this.auth;

		// Better Auth expects Web Headers, so convert Fastify headers first.
		const session = await auth.api.getSession({
			headers: toWebHeaders(request.headers),
		});

		if (!session) {
			// No session means HTTP 401.
			throw new UnauthorizedException();
		}

		// A newly applied ban can remain in the signed session cache for at most its
		// five-minute lifetime. After that, Better Auth reads the Postgres session
		// row again; the admin ban flow deletes those rows to enforce revocation.
		if (isBanActive(session.user)) {
			throw new UnauthorizedException();
		}

		if (!isLastSeenPollingRequest(request)) {
			this.touchLastSeen(session.user.id);
		}
		this.userActivityService.record(session.user.id, request);

		// Attribute every Sentry capture on this request to the signed-in user.
		// The SDK's request isolation scopes this per request — no leakage.
		Sentry.setUser({ id: session.user.id, email: session.user.email });

		// Save the logged-in identity on the request for later code.
		request.session = session.session;
		request.user = session.user;

		return true;
	}

	/**
	 * Refresh the durable activity stamp the admin dashboard reads.
	 *
	 * Fire-and-forget on purpose: never block the request, and never fail it if
	 * the write does. Raw SQL rather than the drizzle update builder because the
	 * builder would also fire the user table's `$onUpdate` and bump `updated_at`
	 * on every heartbeat.
	 */
	private touchLastSeen(userId: string): void {
		const now = Date.now();
		const lastTouchedAt = this.lastSeenCache.get(userId);
		if (
			lastTouchedAt !== undefined &&
			now - lastTouchedAt < LAST_SEEN_THROTTLE_MS
		) {
			return;
		}
		// Delete first so a refreshed entry moves to the newest slot for O(1) eviction.
		this.lastSeenCache.delete(userId);
		if (this.lastSeenCache.size >= LAST_SEEN_CACHE_MAX_ENTRIES) {
			const oldest = this.lastSeenCache.keys().next();
			if (!oldest.done) {
				this.lastSeenCache.delete(oldest.value);
			}
		}
		this.lastSeenCache.set(userId, now);

		void this.db
			.execute(
				sql`
					update "user"
					set "last_seen_at" = now()
					where "id" = ${userId}
						and (
							"last_seen_at" is null
							or "last_seen_at" < now() - make_interval(mins => ${LAST_SEEN_THROTTLE_MINUTES})
						)
				`,
			)
			.catch((error: unknown) => {
				// Clear the cache slot on DB failure so the next request can retry.
				if (this.lastSeenCache.get(userId) === now) {
					this.lastSeenCache.delete(userId);
				}
				this.logger.warn(`Failed to refresh last_seen_at for ${userId}`, error);
			});
	}
}
