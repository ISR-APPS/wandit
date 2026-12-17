/**
 * Reads the client IP of one API request for audit rows and rate keys.
 * Controllers and `RedisRateLimitGuard` call it with the Fastify request.
 * It uses the Better Auth rule: `x-real-ip` first, then the last
 * `x-forwarded-for` hop that no proxy in `TRUSTED_PROXY_CIDRS` appended.
 * Railway's public edge overwrites both headers, so a client cannot choose
 * them. A caller that skips the edge must not forward a client value.
 */
import { env } from "@wandit/env/server";
import { getIP } from "better-auth/api";
import type { FastifyRequest } from "fastify";

// The same list as `createBaseAuthOptions` in packages/auth, so the sign-in
// rate limits and these keys see one client IP.
const trustedProxies = (env.TRUSTED_PROXY_CIDRS ?? "")
	.split(",")
	.map((cidr) => cidr.trim())
	.filter((cidr) => cidr.length > 0);

// Railway's edge writes `x-real-ip` on each public request and drops a value
// that the client sent. Behind Cloudflare it holds the visitor IP, and
// `x-forwarded-for` holds only proxy hops. packages/auth uses the same order.
const CLIENT_IP_HEADERS = ["x-real-ip", "x-forwarded-for"];

/**
 * The client IP that the trusted proxies vouch for, or null when no hop can
 * be trusted (for example a spoofed hop and no `TRUSTED_PROXY_CIDRS`). In
 * development and test, Better Auth answers 127.0.0.1 in that case.
 */
export function readTrustedClientIp(
	request: Pick<FastifyRequest, "headers">,
): string | null {
	const headers = new Headers();
	for (const name of CLIENT_IP_HEADERS) {
		const value = request.headers[name];
		if (value !== undefined) {
			headers.set(name, Array.isArray(value) ? value.join(",") : value);
		}
	}
	return getIP(headers, {
		advanced: {
			ipAddress: { ipAddressHeaders: CLIENT_IP_HEADERS, trustedProxies },
		},
	});
}

/**
 * The trusted client IP, or the socket address when no hop can be trusted.
 * Use it for an audit trail; a rate key uses `readTrustedClientIp`, so a
 * shared proxy address never becomes one bucket for every user.
 */
export function readClientIp(
	request: Pick<FastifyRequest, "headers" | "ip">,
): string {
	return readTrustedClientIp(request) ?? request.ip;
}
