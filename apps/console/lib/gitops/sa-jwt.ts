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
//     private endpoint) gets `jwks_stale` until its next deploy records the new keys. A re-read waits
//     JWKS_REFETCH_MIN_INTERVAL_MS after the last one, except when the recorded keys are the deploy's
//     own in-cluster read (`keysFromDeploy`): an EKS API server publishes its keys under other ids than
//     the managed issuer signs with, so that miss says nothing about the issuer (#9434).
//   - At registration the binding route records a managed issuer's published keys beside the deploy's
//     read (`mergeJwks`), so such a token verifies without any re-read at all.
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
import type { GitopsBindingJwk, GitopsBindingJwks } from "@/types/jsonb.types";

/** The signature algorithms a ServiceAccount token may use. */
export const SA_JWT_ALGORITHMS = ["RS256", "ES256"] as const;

/** The longest lifetime (`exp - iat`) a refresher token may have, in seconds. */
export const SA_JWT_MAX_TTL_SECONDS = 3600;

/** The fewest seconds between two discovery re-reads for one binding. */
export const JWKS_REFETCH_MIN_INTERVAL_MS = 5 * 60 * 1000;

/** A JWK member that only a PRIVATE or symmetric key carries. */
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k", "oth"] as const;

/** Largest discovery document or key set read from an issuer, in bytes. */
const DISCOVERY_MAX_BYTES = 64 * 1024;

/** Time budget for each discovery request. */
const DISCOVERY_TIMEOUT_MS = 5_000;

/** The most keys a recorded key set holds ({@link gitopsJwksSchema}). */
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
 * keys, public members only. What it parses to is what `gitops_credential_bindings.jwks` stores.
 */
export const gitopsJwksSchema = z.object({
	keys: z.array(publicJwkSchema).min(1).max(GITOPS_JWKS_MAX_KEYS),
});

/**
 * The union of the key set a deploy read from inside the cluster and the one its managed issuer
 * publishes, for a binding to record (#9434). A managed cluster's API server answers
 * `/openid/v1/jwks` from its own key material, which need not carry the key ids the managed issuer
 * signs ServiceAccount tokens with; recording both means a token verifies against the recorded keys
 * without depending on a re-read from the console. The issuer's keys come first and a key id already
 * present is not added twice; the result is capped at {@link GITOPS_JWKS_MAX_KEYS}.
 */
export function mergeJwks(reported: GitopsBindingJwks, issuer: GitopsBindingJwks | null): GitopsBindingJwks {
	if (issuer === null) return reported;
	const out: GitopsBindingJwk[] = [];
	const seen = new Set<string>();
	for (const key of [...issuer.keys, ...reported.keys]) {
		const id = key.kid ?? `${key.kty}:${key.n ?? ""}:${key.x ?? ""}:${key.y ?? ""}`;
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(key);
	}
	return { keys: out.slice(0, GITOPS_JWKS_MAX_KEYS) };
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
	jwks: GitopsBindingJwks;
	/** When the key set was last read; a re-read is refused inside {@link JWKS_REFETCH_MIN_INTERVAL_MS}. */
	jwksFetchedAt: Date | null;
	/**
	 * True when the recorded keys are the ones the DEPLOY read from inside the cluster, not a re-read of
	 * the issuer. A managed cluster's API server may publish its keys under other ids than the managed
	 * issuer signs with, so a miss against the deploy's read is no evidence that a re-read is pointless:
	 * the re-read is then made without waiting {@link JWKS_REFETCH_MIN_INTERVAL_MS}. The caller still
	 * rate-limits it. Absent: false.
	 */
	keysFromDeploy?: boolean;
}

/** Why a token was refused. `jwks_stale`: no recorded key matches and none could be re-read. */
export type SaJwtFailureCode = "jwt_invalid" | "jwks_stale";

/** The verdict on one token. `refreshedJwks` is set when the verdict needed a discovery re-read. */
export type SaJwtVerdict =
	| { ok: true; refreshedJwks: GitopsBindingJwks | null }
	| { ok: false; code: SaJwtFailureCode; message: string; refreshedJwks: GitopsBindingJwks | null };

/** Re-reads an issuer's key set; injected so tests need no network. Null when it could not. */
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
 * every rule). `fetchJwks` re-reads a managed issuer's keys; it is called at most once, only for an
 * issuer {@link issuerAllowsDiscovery} admits, and only when the recorded keys are older than
 * {@link JWKS_REFETCH_MIN_INTERVAL_MS}. The caller stores `refreshedJwks` when it is set.
 */
export async function verifyServiceAccountJwt(
	token: string,
	binding: SaJwtBinding,
	fetchJwks: IssuerJwksFetcher = fetchIssuerJwks,
	now: Date = new Date(),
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

	const first = await verifyWith(token, binding, binding.jwks);
	if (first === null) return { ok: true, refreshedJwks: null };
	if (!first.noMatchingKey) {
		return { ok: false, code: "jwt_invalid", message: first.message, refreshedJwks: null };
	}

	const fresh =
		binding.keysFromDeploy === true ||
		binding.jwksFetchedAt === null ||
		now.getTime() - binding.jwksFetchedAt.getTime() >= JWKS_REFETCH_MIN_INTERVAL_MS;
	if (!issuerAllowsDiscovery(binding.issuer) || !fresh) {
		return { ok: false, code: "jwks_stale", message: first.message, refreshedJwks: null };
	}
	const refreshed = await fetchJwks(binding.issuer);
	if (refreshed === null) {
		return { ok: false, code: "jwks_stale", message: "the issuer's keys could not be re-read", refreshedJwks: null };
	}
	const second = await verifyWith(token, binding, refreshed);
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

/**
 * GETs `url` through the SSRF guard and parses at most {@link DISCOVERY_MAX_BYTES} of JSON, or null.
 * A redirect is refused (the discovery document and the key set must be answered where they are
 * named), the body is capped while it streams, and the whole exchange — headers and body — shares
 * one {@link DISCOVERY_TIMEOUT_MS} deadline.
 */
async function getJson(url: string): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
	try {
		const response = await safeFetch(
			url,
			{ method: "GET", headers: { accept: "application/json" }, signal: controller.signal },
			{ refuseRedirects: true },
		);
		if (response.status < 200 || response.status >= 300) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		const text = await readCappedText(response, DISCOVERY_MAX_BYTES, controller.signal);
		return text === null ? null : JSON.parse(text);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** The `jwks_uri` member of a discovery document. */
const discoverySchema = z.object({ jwks_uri: z.string().url() });

/**
 * Re-reads a managed issuer's public keys: its discovery document, then the `jwks_uri` it names, which
 * must be https on the issuer's own host. Null on any refusal or failure; never throws.
 */
export async function fetchIssuerJwks(issuer: string): Promise<GitopsBindingJwks | null> {
	if (!issuerAllowsDiscovery(issuer)) return null;
	const base = issuer.replace(/\/+$/, "");
	const discovery = discoverySchema.safeParse(await getJson(`${base}/.well-known/openid-configuration`));
	if (!discovery.success) return null;
	let jwksUrl: URL;
	try {
		jwksUrl = new URL(discovery.data.jwks_uri);
	} catch {
		return null;
	}
	if (jwksUrl.protocol !== "https:" || jwksUrl.host !== new URL(issuer).host) return null;
	const keys = gitopsJwksSchema.safeParse(await getJson(jwksUrl.toString()));
	return keys.success ? keys.data : null;
}
