// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Verifies the projected ServiceAccount token an in-cluster ArgoCD git credential refresher presents
// (#9423). This is the first channel on which something running INSIDE a customer cluster calls the
// console, so the rules are spelled out and each one is a check below:
//
//   - The key set is the one the DEPLOY recorded for that environment (`gitops_credential_bindings`),
//     never one the token points at. The issuer is the recorded one too: a token naming another
//     issuer fails `iss`.
//   - `alg` is RS256 or ES256 — what Kubernetes signs ServiceAccount tokens with.
//   - `aud` is the binding's audience (`<console origin>/api/gitops`), `sub` the binding's
//     ServiceAccount, and the token lives at most an hour (`exp - iat <= 3600`); the refresher asks the
//     kubelet for 600 s.
//   - When the recorded keys miss the token's `kid` — managed clouds rotate their signing key (EKS
//     every 7 days) — the keys are re-read from the RECORDED issuer's discovery document, and only
//     when that issuer's host is a managed cloud's OIDC host. The read goes through the SSRF guard,
//     and its `jwks_uri` must be on the issuer's own host. Any other cluster (Talos, vcluster, a
//     private endpoint) gets `jwks_stale` until its next deploy records the new keys.
//   - A miss is re-read on the call that sees it. Nothing about the binding's own timestamps holds the
//     re-read back: the only limit is the caller's per-binding rate limit (JWKS_REREAD_WINDOW_MS), which
//     is what bounds the outbound requests an unauthenticated caller can cause (#10045).
//   - A binding keeps two key sets apart (GitopsBindingKeySet): the deploy's in-cluster read, which
//     only the next deploy replaces, and the issuer's last-read keys, which each read replaces WHOLE.
//     A token verifies against their union, so a key the issuer stops publishing stops verifying after
//     the next read, and a re-read never removes a deploy key.
//   - At registration the binding route records a managed issuer's published keys beside the deploy's
//     read, so such a token verifies without any re-read at all (#9434).
//
// Nothing here logs the token.

import {
	type JSONWebKeySet,
	createLocalJWKSet,
	decodeProtectedHeader,
	errors as joseErrors,
	jwtVerify,
} from "jose";
import { z } from "zod";
import { safeFetch } from "@/lib/net/ssrf-guard";
import type { GitopsBindingJwk, GitopsBindingJwks, GitopsBindingKeySet } from "@/types/jsonb.types";

/** The signature algorithms a ServiceAccount token may use. */
export const SA_JWT_ALGORITHMS = ["RS256", "ES256"] as const;

/** The longest lifetime (`exp - iat`) a refresher token may have, in seconds. */
export const SA_JWT_MAX_TTL_SECONDS = 3600;

/**
 * The window of the token route's per-binding limit on discovery re-reads: at most one per window.
 * Shorter than the refresher's 300 s wait after a refusal, so each of its retries can re-read (#10045).
 */
export const JWKS_REREAD_WINDOW_MS = 60 * 1000;

/** A JWK member that only a PRIVATE or symmetric key carries. */
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k", "oth"] as const;

/** Largest discovery document or key set read from an issuer, in bytes. */
const DISCOVERY_MAX_BYTES = 64 * 1024;

/** Time budget for each discovery request. */
const DISCOVERY_TIMEOUT_MS = 5_000;

/** The most keys one key set holds — the deploy's read or one issuer read ({@link gitopsJwksSchema}). */
export const GITOPS_JWKS_MAX_KEYS = 16;

/** One public JWK: the public members are kept, a private member refuses the whole key. */
const publicJwkSchema = z
	.looseObject({
		kty: z.enum(["RSA", "EC"]),
		kid: z.string().max(256).optional(),
		alg: z.string().max(16).optional(),
		use: z.string().max(16).optional(),
		n: z.string().max(4096).optional(),
		e: z.string().max(16).optional(),
		crv: z.string().max(16).optional(),
		x: z.string().max(256).optional(),
		y: z.string().max(256).optional(),
	})
	.refine((key) => PRIVATE_JWK_MEMBERS.every((member) => !(member in key)), {
		message: "a key set may hold public keys only",
	})
	.transform((key): GitopsBindingJwk => {
		const out: GitopsBindingJwk = { kty: key.kty };
		if (key.kid !== undefined) out.kid = key.kid;
		if (key.alg !== undefined) out.alg = key.alg;
		if (key.use !== undefined) out.use = key.use;
		if (key.n !== undefined) out.n = key.n;
		if (key.e !== undefined) out.e = key.e;
		if (key.crv !== undefined) out.crv = key.crv;
		if (key.x !== undefined) out.x = key.x;
		if (key.y !== undefined) out.y = key.y;
		return out;
	});

/**
 * A cluster's ServiceAccount key set as the deploy reports it or a managed issuer serves it: 1 to 16
 * keys, public members only. A binding stores one such set from each source ({@link GitopsBindingKeySet}).
 */
export const gitopsJwksSchema = z.object({
	keys: z.array(publicJwkSchema).min(1).max(GITOPS_JWKS_MAX_KEYS),
});

/** The identity of one key for de-duplication: its id AND its material, so no key is ever dropped. */
function keyIdentity(key: GitopsBindingJwk): string {
	return [key.kid ?? "", key.kty, key.n ?? "", key.e ?? "", key.crv ?? "", key.x ?? "", key.y ?? ""].join("|");
}

/**
 * The keys a binding's token is verified against: the deploy's in-cluster read and the managed issuer's
 * last-read keys, each identical key once (#9434, #10045). A managed cluster's API server answers
 * `/openid/v1/jwks` from its own key material, which need not carry the key ids the managed issuer signs
 * ServiceAccount tokens with, so neither set alone is enough. Each set is at most
 * {@link GITOPS_JWKS_MAX_KEYS} keys, so the union is at most twice that; nothing is evicted here.
 */
export function verificationKeys(stored: GitopsBindingKeySet): GitopsBindingJwks {
	const out: GitopsBindingJwk[] = [];
	const seen = new Set<string>();
	for (const key of [...(stored.issuer_keys ?? []), ...stored.keys]) {
		const id = keyIdentity(key);
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(key);
	}
	return { keys: out };
}

/**
 * Hosts whose ServiceAccount issuer the console may re-read keys from: the managed clouds' public OIDC
 * endpoints (EKS, GKE, AKS, ACK RRSA). A cluster that rotates keys elsewhere waits for its next deploy.
 */
const DISCOVERY_HOSTS: readonly RegExp[] = [
	/^oidc\.eks\.[a-z0-9-]+\.amazonaws\.com$/,
	/^container\.googleapis\.com$/,
	/^[a-z0-9-]+\.oic\.prod-aks\.azure\.com$/,
	/^oidc-ack-[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/,
];

/** Whether `issuer` is an https URL on one of the {@link DISCOVERY_HOSTS}. */
export function issuerAllowsDiscovery(issuer: string): boolean {
	let url: URL;
	try {
		url = new URL(issuer);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.port !== "") return false;
	const host = url.hostname.toLowerCase();
	return DISCOVERY_HOSTS.some((pattern) => pattern.test(host));
}

/** The binding facts a token is verified against. */
export interface SaJwtBinding {
	issuer: string;
	audience: string;
	subject: string;
	/** The stored key sets; the token verifies against {@link verificationKeys} of them. */
	jwks: GitopsBindingKeySet;
}

/** Why a token was refused. `jwks_stale`: no recorded key matches and none could be re-read. */
export type SaJwtFailureCode = "jwt_invalid" | "jwks_stale";

/**
 * The verdict on one token. `refreshedJwks` is set when a discovery re-read returned keys: the deploy's
 * keys unchanged, and the issuer keys REPLACED by the ones just read, for the caller to store — whether
 * or not the token then verified, since the issuer's current keys are worth recording either way.
 */
export type SaJwtVerdict =
	| { ok: true; refreshedJwks: GitopsBindingKeySet | null }
	| { ok: false; code: SaJwtFailureCode; message: string; refreshedJwks: GitopsBindingKeySet | null };

/**
 * Re-reads an issuer's key set; injected so tests need no network. Null when it could not, or when the
 * caller's rate limit held the re-read back.
 */
export type IssuerJwksFetcher = (issuer: string) => Promise<GitopsBindingJwks | null>;

/** The JOSE error code of `err`, or null when it is not a JOSE error. */
function joseCode(err: unknown): string | null {
	return err instanceof joseErrors.JOSEError ? err.code : null;
}

/** Converts a stored key set to the shape jose reads. */
function toJoseKeySet(jwks: GitopsBindingJwks): JSONWebKeySet {
	return { keys: jwks.keys.map((key) => ({ ...key })) };
}

/**
 * Verifies `token` against one key set. Returns null when it verifies; otherwise the failure, with
 * `noMatchingKey` set when the only problem is that no key carries the token's `kid`.
 */
async function verifyWith(
	token: string,
	binding: SaJwtBinding,
	jwks: GitopsBindingJwks,
): Promise<{ noMatchingKey: boolean; message: string } | null> {
	try {
		const { payload } = await jwtVerify(token, createLocalJWKSet(toJoseKeySet(jwks)), {
			algorithms: [...SA_JWT_ALGORITHMS],
			issuer: binding.issuer,
			audience: binding.audience,
			subject: binding.subject,
			requiredClaims: ["exp", "iat", "sub", "aud", "iss"],
			clockTolerance: 30,
		});
		const { exp, iat } = payload;
		if (typeof exp !== "number" || typeof iat !== "number" || exp - iat > SA_JWT_MAX_TTL_SECONDS) {
			return { noMatchingKey: false, message: `the token lives longer than ${SA_JWT_MAX_TTL_SECONDS} s` };
		}
		return null;
	} catch (err: unknown) {
		const code = joseCode(err);
		if (code === "ERR_JWKS_NO_MATCHING_KEY") {
			return { noMatchingKey: true, message: "no recorded key matches the token's key id" };
		}
		return { noMatchingKey: false, message: code ?? "the token could not be verified" };
	}
}

/**
 * Verifies a refresher's projected ServiceAccount token against its binding (see the file header for
 * every rule). `fetchJwks` re-reads a managed issuer's keys; it is called at most once, only when no
 * recorded key carries the token's `kid`, and only for an issuer {@link issuerAllowsDiscovery} admits.
 * Rate-limiting it is the caller's job. The caller stores `refreshedJwks` when it is set.
 */
export async function verifyServiceAccountJwt(
	token: string,
	binding: SaJwtBinding,
	fetchJwks: IssuerJwksFetcher,
): Promise<SaJwtVerdict> {
	let alg: string | undefined;
	try {
		alg = decodeProtectedHeader(token).alg;
	} catch {
		return { ok: false, code: "jwt_invalid", message: "the token is not a JWT", refreshedJwks: null };
	}
	if (!SA_JWT_ALGORITHMS.some((allowed) => allowed === alg)) {
		return { ok: false, code: "jwt_invalid", message: "the token's algorithm is not allowed", refreshedJwks: null };
	}

	const first = await verifyWith(token, binding, verificationKeys(binding.jwks));
	if (first === null) return { ok: true, refreshedJwks: null };
	if (!first.noMatchingKey) {
		return { ok: false, code: "jwt_invalid", message: first.message, refreshedJwks: null };
	}

	if (!issuerAllowsDiscovery(binding.issuer)) {
		return { ok: false, code: "jwks_stale", message: first.message, refreshedJwks: null };
	}
	const read = await fetchJwks(binding.issuer);
	if (read === null) {
		return { ok: false, code: "jwks_stale", message: "the issuer's keys could not be re-read", refreshedJwks: null };
	}
	const refreshed: GitopsBindingKeySet = { keys: binding.jwks.keys, issuer_keys: read.keys };
	const second = await verifyWith(token, binding, verificationKeys(refreshed));
	if (second === null) return { ok: true, refreshedJwks: refreshed };
	return {
		ok: false,
		code: second.noMatchingKey ? "jwks_stale" : "jwt_invalid",
		message: second.message,
		refreshedJwks: refreshed,
	};
}

/**
 * The part of a response {@link readCappedText} reads. Structural, so both the platform `Response` and
 * undici's (what safeFetch returns) satisfy it.
 */
export interface StreamingResponse {
	body: {
		getReader(): {
			read(): Promise<{ done: boolean; value?: Uint8Array }>;
			cancel(reason?: unknown): Promise<void>;
		};
	} | null;
}

/**
 * Reads `response`'s body as UTF-8, aborting as soon as it passes `maxBytes` or `signal` fires — so an
 * oversized or slow answer is cut off while it streams, never buffered whole first. Null on either.
 */
export async function readCappedText(
	response: StreamingResponse,
	maxBytes: number,
	signal: AbortSignal,
): Promise<string | null> {
	const body = response.body;
	if (body === null) return "";
	const reader = body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	if (signal.aborted) onAbort();
	signal.addEventListener("abort", onAbort, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (signal.aborted) return null;
			if (done) break;
			if (value === undefined) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} catch {
		return null;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
	const joined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(joined);
}

/** Why one GET of {@link getJson} produced no JSON. */
type JsonFailure = "unreachable" | "http" | "unreadable" | "not_json";

/** What one GET of {@link getJson} produced: the parsed JSON, or why there is none. */
type JsonRead = { ok: true; value: unknown } | { ok: false; failure: JsonFailure; status?: number };

/**
 * GETs `url` through the SSRF guard and parses at most {@link DISCOVERY_MAX_BYTES} of JSON. A redirect
 * is refused (the discovery document and the key set must be answered where they are named), the body
 * is capped while it streams, and the whole exchange — headers and body — shares one
 * {@link DISCOVERY_TIMEOUT_MS} deadline. A failure says which of those it was, for the log.
 */
async function getJson(url: string): Promise<JsonRead> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
	try {
		let response: Awaited<ReturnType<typeof safeFetch>>;
		try {
			response = await safeFetch(
				url,
				{ method: "GET", headers: { accept: "application/json" }, signal: controller.signal },
				{ refuseRedirects: true },
			);
		} catch {
			return { ok: false, failure: "unreachable" };
		}
		if (response.status < 200 || response.status >= 300) {
			await response.body?.cancel().catch(() => {});
			return { ok: false, failure: "http", status: response.status };
		}
		const text = await readCappedText(response, DISCOVERY_MAX_BYTES, controller.signal);
		if (text === null) return { ok: false, failure: "unreadable" };
		try {
			return { ok: true, value: JSON.parse(text) };
		} catch {
			return { ok: false, failure: "not_json" };
		}
	} catch {
		return { ok: false, failure: "unreachable" };
	} finally {
		clearTimeout(timer);
	}
}

/** The `jwks_uri` member of a discovery document. */
const discoverySchema = z.object({ jwks_uri: z.string().url() });

/**
 * Why a managed issuer's keys could not be read: the issuer is not a managed cloud's, the discovery
 * document's `jwks_uri` leaves the issuer's host, or one of the two GETs (`discovery_*`, `keys_*`) was
 * unreachable, answered a non-2xx status, was over the size cap or the deadline, was not JSON, or was
 * JSON of the wrong shape (`invalid`). Logged by the callers; never shown to a refresher.
 */
export type IssuerJwksFailure =
	| "not_managed"
	| "jwks_uri_off_host"
	| `${"discovery" | "keys"}_${JsonFailure | "invalid"}`;

/** What {@link readIssuerJwks} produced: the issuer's keys, or why there are none. */
export type IssuerJwksRead =
	| { ok: true; jwks: GitopsBindingJwks }
	| { ok: false; reason: IssuerJwksFailure; status?: number };

/**
 * Re-reads a managed issuer's public keys: its discovery document, then the `jwks_uri` it names, which
 * must be https on the issuer's own host. Never throws; a failure names its reason (and the HTTP status
 * when there was one) so the log says which step failed (#10045).
 */
export async function readIssuerJwks(issuer: string): Promise<IssuerJwksRead> {
	if (!issuerAllowsDiscovery(issuer)) return { ok: false, reason: "not_managed" };
	const base = issuer.replace(/\/+$/, "");
	const doc = await getJson(`${base}/.well-known/openid-configuration`);
	if (!doc.ok) return { ok: false, reason: `discovery_${doc.failure}`, status: doc.status };
	const discovery = discoverySchema.safeParse(doc.value);
	if (!discovery.success) return { ok: false, reason: "discovery_invalid" };
	let jwksUrl: URL;
	try {
		jwksUrl = new URL(discovery.data.jwks_uri);
	} catch {
		return { ok: false, reason: "discovery_invalid" };
	}
	if (jwksUrl.protocol !== "https:" || jwksUrl.host !== new URL(issuer).host) {
		return { ok: false, reason: "jwks_uri_off_host" };
	}
	const body = await getJson(jwksUrl.toString());
	if (!body.ok) return { ok: false, reason: `keys_${body.failure}`, status: body.status };
	const keys = gitopsJwksSchema.safeParse(body.value);
	return keys.success ? { ok: true, jwks: keys.data } : { ok: false, reason: "keys_invalid" };
}
