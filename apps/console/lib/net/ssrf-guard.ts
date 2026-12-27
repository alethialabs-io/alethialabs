// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SSRF guard for outbound requests to *user-supplied* hosts (alert-channel webhooks).
//
// The console is the control plane and must NEVER be tricked into calling an internal
// address on behalf of a user. Alert channels store an arbitrary customer webhook URL
// (any chat service or self-hosted host), so an allowlist is impossible — instead this
// module fails closed against private/internal address space:
//
//   1. Scheme must be https:.
//   2. The hostname is DNS-resolved and EVERY resolved address is classified; if any is
//      not a public unicast address the request is rejected.
//   3. The socket is pinned to the pre-validated address(es) via an undici `Agent` with a
//      custom `connect.lookup`, so a second DNS lookup at connect time cannot steer the
//      connection elsewhere (defeats DNS-rebinding TOCTOU).
//   4. Redirects are handled manually (`redirect: "manual"`): each hop re-runs the full
//      guard, so a 3xx to a private host is rejected rather than followed.
//
// `safeFetch` is the single sink the alert senders call instead of raw `fetch`.
//
// ONE NARROW EXCEPTION, opted into per call (`GuardOptions.privateOrigins`): OIDC discovery passes the
// operator's allowlist of private IdP origins (lib/sso/private-issuers.ts, self-managed only, #9008).
// For a URL whose exact origin is listed, step 2 accepts private and loopback addresses — that is the
// whole point — but still refuses the ones no IdP lives at (link-local, which holds the cloud metadata
// service, unspecified, multicast and broadcast; `isNeverReachableIp`). Steps 1, 3 and 4 are unchanged,
// and a redirect hop is judged by ITS origin, so a listed origin cannot redirect into an unlisted one.
// Every caller that passes nothing gets exactly the guard above.

import { isIPv4, isIPv6, type LookupFunction } from "node:net";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import {
	Agent,
	fetch as undiciFetch,
	type RequestInit,
	type Response,
} from "undici";

/** Default per-request timeout (matches the alert senders' historical 10s budget). */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Maximum number of redirects followed before failing closed. */
const MAX_REDIRECTS = 3;

/** Timeout for the DNS resolution step (getaddrinfo has no signal — raced against a timer). */
const DNS_TIMEOUT_MS = 5_000;

/**
 * DNS-resolves a host with a hard timeout. `dns.lookup` uses libuv's getaddrinfo threadpool and
 * takes no AbortSignal, so a slow resolver could otherwise hang outside the request budget — race
 * it against a timer and reject as an `SsrfError` on timeout.
 */
async function lookupWithTimeout(host: string): Promise<LookupAddress[]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new SsrfError(`DNS lookup timed out for host: ${host}`)),
			DNS_TIMEOUT_MS,
		);
	});
	try {
		return await Promise.race([dnsLookup(host, { all: true }), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Error raised when a request is refused by the SSRF guard. */
/**
 * What a person is told when this guard refuses a destination — one fixed sentence, whatever the
 * reason. The guard's own message describes how the destination resolved, which is the server's
 * business: it is logged where it is caught and never shown or stored for a person to read.
 */
export const UNREACHABLE_DESTINATION = "This destination isn't publicly reachable over HTTPS.";

export class SsrfError extends Error {
	/** @param message Human-readable reason the request was refused. */
	constructor(message: string) {
		super(message);
		this.name = "SsrfError";
	}
}

/**
 * Parses any IPv4 or IPv6 literal into its raw bytes (4 for v4, 16 for v6), expanding
 * `::` compression and any embedded IPv4 suffix. Returns `null` for unparseable input.
 * The input is expected to already be a valid literal (from `dns.lookup`).
 */
function ipToBytes(ip: string): number[] | null {
	if (isIPv4(ip)) {
		const parts = ip.split(".").map((p) => Number(p));
		if (parts.length !== 4) return null;
		for (const b of parts) {
			if (!Number.isInteger(b) || b < 0 || b > 255) return null;
		}
		return parts;
	}
	if (!isIPv6(ip)) return null;

	// Strip any zone id (e.g. fe80::1%eth0) — irrelevant to classification.
	let text = ip.split("%")[0];

	// Fold an embedded trailing IPv4 (e.g. ::ffff:1.2.3.4) into two hextets.
	if (text.includes(".")) {
		const idx = text.lastIndexOf(":");
		const v4 = text.slice(idx + 1);
		if (!isIPv4(v4)) return null;
		const o = v4.split(".").map((p) => Number(p));
		const hi = ((o[0] << 8) | o[1]).toString(16);
		const lo = ((o[2] << 8) | o[3]).toString(16);
		text = `${text.slice(0, idx + 1)}${hi}:${lo}`;
	}

	const halves = text.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;

	let groups: string[];
	if (tail === null) {
		groups = head;
	} else {
		const missing = 8 - (head.length + tail.length);
		if (missing < 0) return null;
		groups = [...head, ...new Array<string>(missing).fill("0"), ...tail];
	}
	if (groups.length !== 8) return null;

	const bytes: number[] = [];
	for (const g of groups) {
		if (g === "") return null;
		const n = Number.parseInt(g, 16);
		if (Number.isNaN(n) || n < 0 || n > 0xffff) return null;
		bytes.push((n >> 8) & 0xff, n & 0xff);
	}
	return bytes;
}

/**
 * Classifies four IPv4 bytes: `true` only for globally-routable public unicast space.
 * Blocks loopback, RFC1918 private, link-local (incl. the 169.254.169.254 metadata IP),
 * CGNAT, unspecified, documentation/benchmark ranges, multicast, and reserved/broadcast.
 */
function isPublicUnicastV4(bytes: number[]): boolean {
	const [a, b, c] = bytes;
	if (a === 0) return false; // 0.0.0.0/8 "this network" / unspecified
	if (a === 10) return false; // 10.0.0.0/8 private
	if (a === 127) return false; // 127.0.0.0/8 loopback
	if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local (metadata)
	if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
	if (a === 192 && b === 168) return false; // 192.168.0.0/16 private
	if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
	if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
	if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
	if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 anycast
	if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmark
	if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
	if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
	if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
	return true;
}

/**
 * Classifies sixteen IPv6 bytes: `true` only for globally-routable public unicast space.
 * Unwraps IPv4-mapped / IPv4-compatible / NAT64 / 6to4 forms and re-classifies the
 * embedded IPv4; blocks unspecified (::), loopback (::1), ULA (fc00::/7), link-local
 * (fe80::/10), multicast (ff00::/8), and documentation (2001:db8::/32).
 */
function isPublicUnicastV6(bytes: number[]): boolean {
	const zeros = (start: number, end: number): boolean => {
		for (let i = start; i < end; i++) {
			if (bytes[i] !== 0) return false;
		}
		return true;
	};

	// ::ffff:a.b.c.d — IPv4-mapped: classify the embedded v4.
	if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
		return isPublicUnicastV4(bytes.slice(12, 16));
	}
	// First 96 bits zero: ::, ::1, or deprecated IPv4-compatible ::a.b.c.d.
	if (zeros(0, 12)) {
		const v4 = bytes.slice(12, 16);
		if (v4.every((x) => x === 0)) return false; // :: unspecified
		if (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 1) return false; // ::1
		return isPublicUnicastV4(v4); // IPv4-compatible (deprecated)
	}
	// 64:ff9b::/96 NAT64 — classify the embedded v4.
	if (
		bytes[0] === 0x00 &&
		bytes[1] === 0x64 &&
		bytes[2] === 0xff &&
		bytes[3] === 0x9b &&
		zeros(4, 12)
	) {
		return isPublicUnicastV4(bytes.slice(12, 16));
	}
	// 2002::/16 6to4 — the next 32 bits embed the v4; classify it.
	if (bytes[0] === 0x20 && bytes[1] === 0x02) {
		return isPublicUnicastV4(bytes.slice(2, 6));
	}
	if ((bytes[0] & 0xfe) === 0xfc) return false; // fc00::/7 unique-local (ULA)
	if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false; // fe80::/10 link-local
	if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return false; // fec0::/10 site-local (deprecated)
	if (bytes[0] === 0xff) return false; // ff00::/8 multicast
	if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
		return false; // 2001:db8::/32 documentation
	}
	if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
		return false; // 2001::/32 Teredo — a tunnel whose far end is not this address
	}
	if (bytes[0] === 0x01 && bytes[1] === 0x00 && zeros(2, 8)) return false; // 100::/64 discard
	// Anything else in 0000::/8 is reserved/unroutable — the legitimate ::/8 sub-forms (unspecified,
	// loopback, IPv4-mapped/-compatible, NAT64) are all decoded and returned above, and global
	// unicast is 2000::/3 (never a 0x00 leading byte). Fail closed on the remainder (e.g. the odd
	// `::ffff:0:a.b.c.d` shape) rather than treating it as public.
	if (bytes[0] === 0x00) return false;
	return true;
}

/**
 * Returns `true` only if `ip` is a public, globally-routable unicast address. Any
 * loopback / private / link-local / CGNAT / reserved / multicast / unspecified address
 * (IPv4 or IPv6, including IPv4-mapped IPv6) returns `false`, as does unparseable input.
 */
export function isPublicUnicastIp(ip: string): boolean {
	const bytes = ipToBytes(ip);
	if (!bytes) return false;
	if (bytes.length === 4) return isPublicUnicastV4(bytes);
	if (bytes.length === 16) return isPublicUnicastV6(bytes);
	return false;
}

/**
 * Returns `true` for an address no listed private origin may resolve to, whatever the operator wrote:
 * unspecified, link-local (IPv4 169.254.0.0/16 — the cloud metadata service — and IPv6 fe80::/10),
 * multicast, reserved and broadcast. Loopback and the private ranges are NOT here: an internal IdP
 * lives there. An IPv4-mapped IPv6 address is judged by its IPv4. Unparseable input returns `true`.
 */
export function isNeverReachableIp(ip: string): boolean {
	const bytes = ipToBytes(ip);
	if (!bytes) return true;
	let v4: number[] | null = bytes.length === 4 ? bytes : null;
	if (bytes.length === 16) {
		const mapped = bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
		if (mapped) v4 = bytes.slice(12, 16);
	}
	if (v4) {
		const [a, b] = v4;
		return a === 0 || (a === 169 && b === 254) || a >= 224;
	}
	if (bytes.every((b) => b === 0)) return true; // :: unspecified
	if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
	if (bytes[0] === 0xff) return true; // ff00::/8 multicast
	return false;
}

/** Per-call options for {@link assertSafeUrl} and {@link safeFetch}. */
export interface GuardOptions {
	/**
	 * Exact origins (`URL.origin` form) whose hosts may resolve to private or loopback addresses. Only
	 * OIDC discovery passes this, with the operator's allowlist (lib/sso/private-issuers.ts). Empty or
	 * absent: every address must be public unicast.
	 */
	privateOrigins?: ReadonlySet<string>;
}

/** Returns `true` if an HTTP status is a redirect that carries a `Location`. */
export function isRedirectStatus(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Validates a single URL for outbound use: requires `https:`, DNS-resolves the host, and
 * asserts every resolved address is public unicast — or, for a URL whose exact origin is in
 * `options.privateOrigins`, that none is an address no IdP lives at ({@link isNeverReachableIp}).
 * Throws `SsrfError` on any violation; otherwise returns the parsed URL and the validated
 * addresses (to pin the connection).
 */
export async function assertSafeUrl(
	url: string,
	options: GuardOptions = {},
): Promise<{ url: URL; addresses: LookupAddress[] }> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new SsrfError("Invalid request URL.");
	}
	if (parsed.protocol !== "https:") {
		throw new SsrfError(`Refusing non-HTTPS request URL: ${parsed.protocol}`);
	}

	// Strip IPv6 brackets from the hostname before resolving/classifying.
	const host = parsed.hostname.replace(/^\[|\]$/g, "");

	let addresses: LookupAddress[];
	try {
		addresses = await lookupWithTimeout(host);
	} catch (err) {
		if (err instanceof SsrfError) throw err; // preserve the timeout reason
		throw new SsrfError(`Could not resolve host: ${parsed.hostname}`);
	}
	if (addresses.length === 0) {
		throw new SsrfError(`Host did not resolve to any address: ${parsed.hostname}`);
	}
	const listed = options.privateOrigins?.has(parsed.origin) === true;
	for (const { address } of addresses) {
		if (listed ? isNeverReachableIp(address) : !isPublicUnicastIp(address)) {
			throw new SsrfError(
				`Refusing to connect to non-public address ${address} for host ${parsed.hostname}`,
			);
		}
	}
	return { url: parsed, addresses };
}

/**
 * Builds a `lookup` that always resolves to the pre-validated addresses, so the socket
 * connects to exactly the IPs we classified — a second DNS lookup cannot rebind the host.
 * Handles both the single-address and `{ all: true }` (happy-eyeballs) call shapes.
 */
function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
	return (_hostname, options, callback) => {
		if (options.all) {
			callback(null, addresses);
		} else {
			const first = addresses[0];
			callback(null, first.address, first.family);
		}
	};
}

/**
 * SSRF-safe replacement for `fetch`, for requests to user-supplied hosts. Enforces
 * HTTPS, DNS-resolve-then-pin classification, and manual redirect re-validation (capped
 * at {@link MAX_REDIRECTS}). Honours the caller's `signal` and additionally enforces a
 * {@link DEFAULT_TIMEOUT_MS} timeout across the whole redirect chain.
 *
 * @param url  The user-supplied target URL.
 * @param init Standard fetch init (method/headers/body/signal). `redirect` and
 *             `dispatcher` are managed internally and ignored if supplied.
 * @param options `discardBody` for a status-only caller; `privateOrigins` (see {@link GuardOptions})
 *             applies to every hop, each judged by its own origin; `refuseRedirects` makes a redirect
 *             an error instead of a hop, for a caller whose URL must be answered where it points.
 * @throws {SsrfError} if the URL, any resolved address, or any redirect target is unsafe.
 */
export async function safeFetch(
	url: string,
	init?: RequestInit,
	options: { discardBody?: boolean; refuseRedirects?: boolean } & GuardOptions = {},
): Promise<Response> {
	// Combine the caller's signal with a request-wide timeout using a plain AbortController —
	// avoids AbortSignal.any/AbortSignal.timeout, which the jsdom test env (and older runtimes)
	// don't provide. Cleared in `finally` so the timer never leaks.
	const controller = new AbortController();
	const caller = init?.signal ?? null;
	const onCallerAbort = () => controller.abort();
	if (caller) {
		if (caller.aborted) controller.abort();
		else caller.addEventListener("abort", onCallerAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

	try {
		let currentUrl = url;
		for (let hop = 0; ; hop++) {
			const { url: parsed, addresses } = await assertSafeUrl(currentUrl, {
				privateOrigins: options.privateOrigins,
			});
			const agent = new Agent({
				connect: { lookup: pinnedLookup(addresses), timeout: DEFAULT_TIMEOUT_MS },
			});

			const requestInit: RequestInit = {
				...init,
				redirect: "manual",
				signal: controller.signal,
				dispatcher: agent,
			};

			// NB: undici's own fetch, not Node's global fetch. Node's built-in fetch ships
			// its own bundled undici, which rejects a dispatcher built from this (separately
			// installed) undici version — so the pinning dispatcher only works via this fetch.
			let res: Response;
			try {
				res = await undiciFetch(parsed, requestInit);
			} catch (err) {
				void agent.close().catch(() => {});
				throw err;
			}

			if (isRedirectStatus(res.status)) {
				const location = res.headers.get("location");
				if (location) {
					// Discard this hop's body and reap its connection pool before continuing.
					await res.body?.cancel().catch(() => {});
					void agent.close().catch(() => {});
					if (options.refuseRedirects) {
						throw new SsrfError("Refusing to follow a redirect.");
					}
					if (hop >= MAX_REDIRECTS) {
						throw new SsrfError(`Too many redirects (>${MAX_REDIRECTS}).`);
					}
					// Resolve relative Locations against the current URL; the next loop
					// iteration re-runs assertSafeUrl, rejecting a redirect to a private host.
					currentUrl = new URL(location, parsed).toString();
					continue;
				}
			}
			// Final response. A caller that only reads the status (`safeDeliver`) has the body
			// discarded and the per-request pool closed here, so the connection is released now
			// rather than whenever undici's keep-alive reaper runs. Otherwise the caller owns the
			// body, and the socket is left to that reaper rather than closed out from under it.
			if (options.discardBody) {
				await res.body?.cancel().catch(() => {});
				await agent.close().catch(() => {});
			}
			return res;
		}
	} finally {
		clearTimeout(timer);
		if (caller) caller.removeEventListener("abort", onCallerAbort);
	}
}

/**
 * {@link safeFetch} for a caller that reads only the response's status — an alert delivery or a
 * channel verification. The body is discarded and the per-request connection pool closed as soon as
 * the response arrives, so every delivery releases its connection.
 */
export function safeDeliver(url: string, init?: RequestInit): Promise<Response> {
	return safeFetch(url, init, { discardBody: true });
}
