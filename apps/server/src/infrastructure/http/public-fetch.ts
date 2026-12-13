/**
 * Downloads one file from a URL that an unknown web page gives. Guards against SSRF.
 * The site capture of the app builder calls `fetchPublicBytes`.
 * The publish preflight (`sites/domain/asset-validator.ts`) calls `isPublicAddress`.
 * Calls undici `fetch` through an `Agent` that checks each DNS answer.
 */
import { lookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import type { ReadableStream } from "node:stream/web";
import {
	Agent,
	type Response as UndiciResponse,
	fetch as undiciFetch,
} from "undici";

/** Limits of one download. The caller sets them for each kind of file. */
export type PublicFetchLimits = {
	/** Largest body that the download keeps, in bytes. */
	maxBytes: number;
	/** Time for the full download, in milliseconds. It includes all redirects and the body. */
	timeoutMs: number;
	/** Accepted content types, in lower case and without parameters. Example: `image/png`. */
	allowedMediaTypes: readonly string[];
};

/** Result of one download. `refused` never throws, so one bad file does not stop a capture. */
export type PublicFetchOutcome =
	| {
			status: "ok";
			bytes: Uint8Array;
			/** Content type of the response, in lower case and without parameters. */
			mediaType: string;
	  }
	| {
			status: "refused";
			reason:
				| "not_https"
				| "private_address"
				| "too_many_redirects"
				| "http_status"
				| "media_type"
				| "too_large"
				| "network";
	  };

type RefusalReason = Extract<
	PublicFetchOutcome,
	{ status: "refused" }
>["reason"];

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The DNS hook throws this error. `fetchPublicBytes` maps any nested cause to `private_address`. */
export class PrivateAddressError extends Error {}

// Walks the full `Error.cause` chain to detect a wrapped `PrivateAddressError`.
// Tracks visited errors so a cyclic cause chain cannot loop forever.
function hasPrivateAddressCause(error: unknown): boolean {
	const seen = new Set<Error>();
	let current: unknown = error;

	while (current instanceof Error && !seen.has(current)) {
		if (current instanceof PrivateAddressError) {
			return true;
		}
		seen.add(current);
		current = current.cause;
	}

	return false;
}

// Security check: the hook sees the addresses that the socket uses.
// A DNS name that changes to a private address after a first check (DNS rebinding) fails here.
const lookupPublicAddress: LookupFunction = (hostname, options, callback) => {
	lookup(hostname, options, (error, address, family) => {
		// Node gives a list when the caller sets `all: true`, and one string in other cases.
		const addresses = Array.isArray(address)
			? address.map((entry) => entry.address)
			: [address];

		if (!error && !addresses.every(isPublicAddress)) {
			callback(new PrivateAddressError(hostname), address, family);
			return;
		}

		callback(error, address, family);
	});
};

// Must be the `Agent` of the same undici package as `undiciFetch`.
// The built-in `fetch` throws with an npm `Agent` (see ai-chat/agent/gateway-fetch.ts).
const publicAddressAgent = new Agent({
	connect: { lookup: lookupPublicAddress },
});

/**
 * Downloads one file whose URL comes from an unknown web page.
 * Sends no cookie and no custom header. Follows at most 3 redirects and checks each one.
 * Throws only when `abortSignal` aborts. `fetchImpl` is the test seam, and production passes nothing.
 */
export async function fetchPublicBytes(
	url: string,
	limits: PublicFetchLimits,
	abortSignal: AbortSignal | undefined,
	fetchImpl: typeof undiciFetch = undiciFetch,
): Promise<PublicFetchOutcome> {
	const timeoutSignal = AbortSignal.timeout(limits.timeoutMs);
	const signal = abortSignal
		? AbortSignal.any([abortSignal, timeoutSignal])
		: timeoutSignal;
	let target = URL.canParse(url) ? new URL(url) : null;

	try {
		for (
			let redirectCount = 0;
			redirectCount <= MAX_REDIRECTS;
			redirectCount += 1
		) {
			// Security check: each hop must be https, and an IP host must be public.
			// Node does not call the DNS hook for an IP host, so the hook cannot do this check.
			if (target?.protocol !== "https:") {
				return refused("not_https");
			}

			const host = target.hostname.replace(/^\[|\]$/g, "");

			if ((isIP(host) !== 0 || host.includes("%")) && !isPublicAddress(host)) {
				return refused("private_address");
			}

			const response = await fetchImpl(target, {
				dispatcher: publicAddressAgent,
				redirect: "manual",
				signal,
			});
			const location = response.headers.get("location");

			if (REDIRECT_STATUSES.has(response.status) && location !== null) {
				// An unread body keeps the socket open.
				await response.body?.cancel();
				target = URL.canParse(location, target.href)
					? new URL(location, target.href)
					: null;
				continue;
			}

			return await readResponse(response, limits);
		}

		return refused("too_many_redirects");
	} catch (error) {
		// The caller stopped the work. The caller must see its abort, not a refused file.
		if (abortSignal?.aborted) {
			throw error;
		}

		// undici and Node can wrap the DNS hook error across multiple `.cause` layers.
		if (hasPrivateAddressCause(error)) {
			return refused("private_address");
		}

		// A timeout, a DNS failure, a TLS failure, or a broken body. The file is optional for the caller.
		return refused("network");
	}
}

async function readResponse(
	response: UndiciResponse,
	limits: PublicFetchLimits,
): Promise<PublicFetchOutcome> {
	const contentType = response.headers.get("content-type") ?? "";
	// `Image/PNG; charset=binary` becomes `image/png`.
	const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
	const refusalReason = !response.ok
		? "http_status"
		: !limits.allowedMediaTypes.includes(mediaType)
			? "media_type"
			: null;

	if (refusalReason) {
		await response.body?.cancel();

		return refused(refusalReason);
	}

	// undici types the chunks as `any`. The Fetch standard gives each chunk as a `Uint8Array`.
	const body: ReadableStream<Uint8Array> | null = response.body;
	const chunks: Uint8Array[] = [];
	let byteCount = 0;

	// The loop reads the stream and does not trust `content-length`, which a server can omit or fake.
	// The `return` in the loop cancels the stream, so the rest of a large body never arrives.
	for await (const chunk of body ?? []) {
		byteCount += chunk.byteLength;

		if (byteCount > limits.maxBytes) {
			return refused("too_large");
		}

		chunks.push(chunk);
	}

	return { status: "ok", bytes: Buffer.concat(chunks), mediaType };
}

function refused(reason: RefusalReason): PublicFetchOutcome {
	return { status: "refused", reason };
}

/**
 * True for an address on the public internet. `ip` must be an IPv4 or IPv6 literal without brackets.
 * Fails closed on malformed input, zone IDs, and every private, reserved, transition, or multicast range.
 */
export function isPublicAddress(ip: string): boolean {
	// Security check: zone IDs (`%eth0`, `%lo0`) target scoped local interfaces and are never public.
	if (ip.includes("%")) {
		return false;
	}
	const family = isIP(ip);
	if (family === 4) {
		return isPublicIpv4(ip);
	}
	if (family === 6) {
		return isPublicIpv6(ip);
	}
	return false;
}

// Parses a dotted-quad IPv4 literal into four byte octets, or returns null when invalid.
function parseIpv4Octets(
	ip: string,
): readonly [number, number, number, number] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) {
		return null;
	}
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) {
			return null;
		}
		const value = Number(part);
		if (value > 255) {
			return null;
		}
		octets.push(value);
	}
	const [a, b, c, d] = octets;
	if (
		a === undefined ||
		b === undefined ||
		c === undefined ||
		d === undefined
	) {
		return null;
	}
	return [a, b, c, d];
}

function isPublicIpv4(ip: string): boolean {
	const octets = parseIpv4Octets(ip);
	if (octets === null) {
		return false;
	}
	const [a, b, c] = octets;

	// 0.0.0.0/8 ("this network"), 10.0.0.0/8 (RFC 1918), 127.0.0.0/8 (loopback).
	if (a === 0 || a === 10 || a === 127) {
		return false;
	}

	// 100.64.0.0/10 carrier-grade NAT.
	if (a === 100 && b >= 64 && b <= 127) {
		return false;
	}

	// 169.254.0.0/16 link-local and cloud metadata.
	if (a === 169 && b === 254) {
		return false;
	}

	// 172.16.0.0/12 RFC 1918 private.
	if (a === 172 && b >= 16 && b <= 31) {
		return false;
	}

	// 192.0.0.0/24 IETF protocol assignments, 192.0.2.0/24 TEST-NET-1, 192.168.0.0/16 RFC 1918.
	if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168)) {
		return false;
	}

	// 198.18.0.0/15 benchmarking and 198.51.100.0/24 TEST-NET-2.
	if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) {
		return false;
	}

	// 203.0.113.0/24 TEST-NET-3.
	if (a === 203 && b === 0 && c === 113) {
		return false;
	}

	// 224.0.0.0/4 multicast and 240.0.0.0/4 reserved/broadcast.
	return a < 224;
}

// Parses any valid IPv6 literal (compressed `::`, expanded, or embedded IPv4)
// into eight canonical 16-bit groups, or returns null on malformed input.
function parseIpv6Groups(
	ip: string,
):
	| readonly [number, number, number, number, number, number, number, number]
	| null {
	if (ip.includes("%")) {
		return null;
	}
	const halves = ip.split("::");
	if (halves.length > 2) {
		return null;
	}
	const leftTokens = (halves[0] ?? "").split(":").filter((part) => part !== "");
	const rightRaw =
		halves.length === 2
			? (halves[1] ?? "").split(":").filter((part) => part !== "")
			: [];

	const parseSide = (
		tokens: string[],
		allowIpv4Tail: boolean,
	): number[] | null => {
		const groups: number[] = [];
		for (let idx = 0; idx < tokens.length; idx += 1) {
			const token = tokens[idx] ?? "";
			if (allowIpv4Tail && idx === tokens.length - 1 && token.includes(".")) {
				const octets = parseIpv4Octets(token);
				if (octets === null) {
					return null;
				}
				groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
				continue;
			}
			if (!/^[0-9a-fA-F]{1,4}$/.test(token)) {
				return null;
			}
			groups.push(Number.parseInt(token, 16));
		}
		return groups;
	};

	const left = parseSide(leftTokens, halves.length === 1);
	const right = parseSide(rightRaw, halves.length === 2);
	if (left === null || right === null) {
		return null;
	}

	const missing = 8 - (left.length + right.length);
	if (halves.length === 1 ? missing !== 0 : missing < 1) {
		return null;
	}

	const full = [...left, ...Array<number>(missing).fill(0), ...right];
	const [g0, g1, g2, g3, g4, g5, g6, g7] = full;
	if (
		g0 === undefined ||
		g1 === undefined ||
		g2 === undefined ||
		g3 === undefined ||
		g4 === undefined ||
		g5 === undefined ||
		g6 === undefined ||
		g7 === undefined
	) {
		return null;
	}
	return [g0, g1, g2, g3, g4, g5, g6, g7];
}

function isPublicIpv6(ip: string): boolean {
	const groups = parseIpv6Groups(ip);
	if (groups === null) {
		return false;
	}
	const [g0, g1, g2, g3, g4, g5] = groups;

	// ::/96 (unspecified ::, loopback ::1, IPv4-compatible) and ::ffff:0:0/96 (IPv4-mapped).
	if (
		g0 === 0 &&
		g1 === 0 &&
		g2 === 0 &&
		g3 === 0 &&
		g4 === 0 &&
		(g5 === 0 || g5 === 0xffff)
	) {
		return false;
	}

	// ::ffff:0:0:0/96 IPv4-translated (SIIT).
	if (
		g0 === 0 &&
		g1 === 0 &&
		g2 === 0 &&
		g3 === 0 &&
		g4 === 0xffff &&
		g5 === 0
	) {
		return false;
	}

	// NAT64: 64:ff9b::/96 (well-known) and 64:ff9b:1::/48 (local-use).
	if (g0 === 0x0064 && g1 === 0xff9b) {
		if (g2 === 0x0001 || (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)) {
			return false;
		}
	}

	// 2001::/16 special-purpose blocks: Teredo (2001:0000::/32), benchmarking (2001:2::/48),
	// ORCHID (2001:10::/28, 2001:20::/28), and documentation (2001:db8::/32).
	if (g0 === 0x2001) {
		if (
			g1 === 0x0000 ||
			g1 === 0x0db8 ||
			(g1 === 0x0002 && g2 === 0x0000) ||
			(g1 & 0xfff0) === 0x0010 ||
			(g1 & 0xfff0) === 0x0020
		) {
			return false;
		}
	}

	// 2002::/16 6to4 transition range.
	if (g0 === 0x2002) {
		return false;
	}

	// fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast.
	if (
		(g0 & 0xfe00) === 0xfc00 ||
		(g0 & 0xffc0) === 0xfe80 ||
		(g0 & 0xffc0) === 0xfec0 ||
		(g0 & 0xff00) === 0xff00
	) {
		return false;
	}

	return true;
}
