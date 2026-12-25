// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins how a refresher's projected ServiceAccount token is verified (#9423), with real RS256 keys:
// every claim the file header names refuses in its failing direction, a key set with a private member
// never parses, and a discovery re-read happens only for a managed issuer — at most once, on the call
// that misses. A read replaces the issuer's key set whole and never touches the deploy's (#10045).

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	type SaJwtBinding,
	GITOPS_JWKS_MAX_KEYS,
	gitopsJwksSchema,
	issuerAllowsDiscovery,
	verificationKeys,
	verifyServiceAccountJwt,
} from "@/lib/gitops/sa-jwt";
import type { GitopsBindingJwks } from "@/types/jsonb.types";

vi.mock("@/lib/net/ssrf-guard", () => ({
	safeFetch: () => Promise.reject(new Error("no network in unit tests")),
}));

const ISSUER = "https://oidc.eks.eu-west-1.amazonaws.com/id/ABC123";
const AUDIENCE = "https://console.example.com/api/gitops";
const SUBJECT = "system:serviceaccount:argocd:alethia-git-repo-token-0123456789ab";

type Signer = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let signer: Signer;
let otherSigner: Signer;
let jwks: GitopsBindingJwks;
let otherJwks: GitopsBindingJwks;

/** A public key set holding one key with `kid`. */
async function keySet(publicKey: Awaited<ReturnType<typeof generateKeyPair>>["publicKey"], kid: string) {
	const jwk = await exportJWK(publicKey);
	return gitopsJwksSchema.parse({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] });
}

beforeAll(async () => {
	const a = await generateKeyPair("RS256");
	const b = await generateKeyPair("RS256");
	signer = a.privateKey;
	otherSigner = b.privateKey;
	jwks = await keySet(a.publicKey, "kid-a");
	otherJwks = await keySet(b.publicKey, "kid-b");
});

/** A binding with the recorded keys. */
function binding(overrides: Partial<SaJwtBinding> = {}): SaJwtBinding {
	return {
		issuer: ISSUER,
		audience: AUDIENCE,
		subject: SUBJECT,
		jwks,
		...overrides,
	};
}

/** Signs a token like the kubelet would, with each claim overridable. */
async function token(
	opts: { aud?: string; sub?: string; iss?: string; ttl?: number; iatOffset?: number; kid?: string; key?: Signer } = {},
) {
	const now = Math.floor(Date.now() / 1000) + (opts.iatOffset ?? 0);
	return new SignJWT({})
		.setProtectedHeader({ alg: "RS256", kid: opts.kid ?? "kid-a" })
		.setIssuer(opts.iss ?? ISSUER)
		.setAudience(opts.aud ?? AUDIENCE)
		.setSubject(opts.sub ?? SUBJECT)
		.setIssuedAt(now)
		.setExpirationTime(now + (opts.ttl ?? 600))
		.sign(opts.key ?? signer);
}

const noFetch = vi.fn(async () => null);

describe("verifyServiceAccountJwt", () => {
	it("accepts the token the kubelet projects for the binding's ServiceAccount", async () => {
		const verdict = await verifyServiceAccountJwt(await token(), binding(), noFetch);
		expect(verdict).toEqual({ ok: true, refreshedJwks: null });
		expect(noFetch).not.toHaveBeenCalled();
	});

	it.each([
		["another audience", { aud: "https://sts.amazonaws.com" }],
		["another ServiceAccount", { sub: "system:serviceaccount:argocd:argocd-server" }],
		["another issuer", { iss: "https://kubernetes.default.svc" }],
		["an expired token", { iatOffset: -7200 }],
		["a lifetime over an hour", { ttl: 3601 }],
	])("refuses %s as jwt_invalid", async (_name, opts) => {
		const verdict = await verifyServiceAccountJwt(await token(opts), binding(), noFetch);
		expect(verdict).toMatchObject({ ok: false, code: "jwt_invalid" });
	});

	it("refuses a token signed by a key under a recorded kid it does not match", async () => {
		const verdict = await verifyServiceAccountJwt(await token({ key: otherSigner }), binding(), noFetch);
		expect(verdict).toMatchObject({ ok: false, code: "jwt_invalid" });
	});

	it("refuses an HS256 token without reading a key", async () => {
		const hs = await new SignJWT({})
			.setProtectedHeader({ alg: "HS256" })
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setSubject(SUBJECT)
			.setIssuedAt()
			.setExpirationTime("10m")
			.sign(new TextEncoder().encode("a-shared-secret-of-enough-length-000"));
		const verdict = await verifyServiceAccountJwt(hs, binding(), noFetch);
		expect(verdict).toMatchObject({ ok: false, code: "jwt_invalid" });
	});

	it("refuses a string that is not a JWT", async () => {
		expect(await verifyServiceAccountJwt("not-a-jwt", binding(), noFetch)).toMatchObject({
			ok: false,
			code: "jwt_invalid",
		});
	});

	it("an unknown kid on an issuer outside the allowlist is jwks_stale, and nothing is fetched", async () => {
		const fetchJwks = vi.fn(async () => otherJwks);
		const verdict = await verifyServiceAccountJwt(
			await token({ kid: "kid-b", key: otherSigner, iss: "https://203.0.113.10:6443" }),
			binding({ issuer: "https://203.0.113.10:6443" }),
			fetchJwks,
		);
		expect(verdict).toMatchObject({ ok: false, code: "jwks_stale" });
		expect(fetchJwks).not.toHaveBeenCalled();
	});

	it("an unknown kid on a managed issuer re-reads its keys once, from the RECORDED issuer", async () => {
		const fetchJwks = vi.fn(async () => otherJwks);
		const verdict = await verifyServiceAccountJwt(await token({ kid: "kid-b", key: otherSigner }), binding(), fetchJwks);
		expect(verdict).toEqual({ ok: true, refreshedJwks: { keys: jwks.keys, issuer_keys: otherJwks.keys } });
		expect(fetchJwks).toHaveBeenCalledTimes(1);
		expect(fetchJwks).toHaveBeenCalledWith(ISSUER);
	});

	it("records the keys read as the issuer's set, beside the deploy's, even when the token still does not verify (#10045)", async () => {
		const third = await generateKeyPair("RS256");
		const unrelated = await keySet(third.publicKey, "kid-c");
		const verdict = await verifyServiceAccountJwt(
			await token({ kid: "kid-b", key: otherSigner }),
			binding(),
			vi.fn(async () => unrelated),
		);
		expect(verdict).toMatchObject({ ok: false, code: "jwks_stale" });
		expect(verdict.refreshedJwks).toEqual({ keys: jwks.keys, issuer_keys: unrelated.keys });
	});

	it("a key the issuer stopped publishing stops verifying after the next re-read (#10045)", async () => {
		// The issuer published kid-b; a later read no longer carries it (kid-c instead).
		const third = await generateKeyPair("RS256");
		const later = await keySet(third.publicKey, "kid-c");
		const missFetch = vi.fn(async () => later);
		const miss = await verifyServiceAccountJwt(
			await token({ kid: "kid-c", key: third.privateKey }),
			binding({ jwks: { keys: jwks.keys, issuer_keys: otherJwks.keys } }),
			missFetch,
		);
		expect(miss).toMatchObject({ ok: true, refreshedJwks: { keys: jwks.keys, issuer_keys: later.keys } });
		const stored = miss.refreshedJwks;
		expect(stored).not.toBeNull();
		const withdrawn = await verifyServiceAccountJwt(
			await token({ kid: "kid-b", key: otherSigner }),
			binding({ jwks: stored ?? { keys: [] } }),
			noFetch,
		);
		expect(withdrawn).toMatchObject({ ok: false, code: "jwks_stale" });
		// The deploy's key is untouched by either read.
		expect(await verifyServiceAccountJwt(await token(), binding({ jwks: stored ?? { keys: [] } }), noFetch)).toEqual({
			ok: true,
			refreshedJwks: null,
		});
	});

	it("deploy keys survive an issuer read at the cap (#10045)", async () => {
		const full = {
			keys: Array.from({ length: GITOPS_JWKS_MAX_KEYS }, (_, i) => ({ ...otherJwks.keys[0], kid: `issuer-${i}` })),
		};
		expect(gitopsJwksSchema.safeParse(full).success).toBe(true);
		const verdict = await verifyServiceAccountJwt(
			await token({ kid: "kid-b", key: otherSigner }),
			binding(),
			vi.fn(async () => full),
		);
		expect(verdict.refreshedJwks?.keys).toEqual(jwks.keys);
		expect(verdict.refreshedJwks?.issuer_keys).toHaveLength(GITOPS_JWKS_MAX_KEYS);
		expect(verificationKeys(verdict.refreshedJwks ?? { keys: [] }).keys).toHaveLength(GITOPS_JWKS_MAX_KEYS + 1);
		expect(
			await verifyServiceAccountJwt(await token(), binding({ jwks: verdict.refreshedJwks ?? { keys: [] } }), noFetch),
		).toEqual({ ok: true, refreshedJwks: null });
	});

	it("is jwks_stale when the re-read fails", async () => {
		const verdict = await verifyServiceAccountJwt(await token({ kid: "kid-b", key: otherSigner }), binding(), noFetch);
		expect(verdict).toMatchObject({ ok: false, code: "jwks_stale" });
	});
});

// An EKS cluster's two key sets, in the shapes each is published in. The API server's `/openid/v1/
// jwks` (what the deploy reads from inside the cluster) names a key by Kubernetes' own id, base64url of
// a SHA-256; the managed issuer's public `<issuer>/keys` names its signing key by a 40-hex id, and the
// tokens the kubelet projects carry the issuer's id. Only the merged set verifies such a token without
// a re-read (#9434).
describe("an EKS-shaped binding (#9434)", () => {
	const EKS_ISSUER = "https://oidc.eks.eu-west-1.amazonaws.com/id/F2D6CB0D89C9828DF9D6F9D16FE0ABFD";
	const ISSUER_KID = "ccd0e64ebe79c2997e7141bd5b68ca81a9e0029d";
	const API_SERVER_KID = "Xk9pY2VudGx5LWEtc2hhMjU2LWtleS1pZC1iYXNlNjR1";
	const SUB = "system:serviceaccount:argocd:alethia-git-repo-token-76f6293b9649";
	const AUD = "https://alethialabs.io/api/gitops";
	let eksSigner: Signer;
	let issuerKeys: GitopsBindingJwks;
	let apiServerKeys: GitopsBindingJwks;

	beforeAll(async () => {
		const signing = await generateKeyPair("RS256");
		const other = await generateKeyPair("RS256");
		eksSigner = signing.privateKey;
		issuerKeys = await keySet(signing.publicKey, ISSUER_KID);
		apiServerKeys = await keySet(other.publicKey, API_SERVER_KID);
	});

	/** A token as EKS projects it for the refresher: 600 s, the issuer's kid, the Kubernetes claims. */
	async function eksToken() {
		const now = Math.floor(Date.now() / 1000);
		return new SignJWT({ "kubernetes.io": { namespace: "argocd", serviceaccount: { name: SUB.split(":").at(-1) } } })
			.setProtectedHeader({ alg: "RS256", kid: ISSUER_KID })
			.setIssuer(EKS_ISSUER)
			.setAudience([AUD])
			.setSubject(SUB)
			.setIssuedAt(now)
			.setNotBefore(now)
			.setExpirationTime(now + 600)
			.setJti("2f8a")
			.sign(eksSigner);
	}

	const eksBinding = (overrides: Partial<SaJwtBinding>): SaJwtBinding => ({
		issuer: EKS_ISSUER,
		audience: AUD,
		subject: SUB,
		jwks: apiServerKeys,
		...overrides,
	});

	it("verifies against the merged keys the binding route records, with no re-read", async () => {
		const fetchJwks = vi.fn(async () => null);
		const verdict = await verifyServiceAccountJwt(
			await eksToken(),
			eksBinding({ jwks: { keys: apiServerKeys.keys, issuer_keys: issuerKeys.keys } }),
			fetchJwks,
		);
		expect(verdict).toEqual({ ok: true, refreshedJwks: null });
		expect(fetchJwks).not.toHaveBeenCalled();
	});

	it("re-reads the issuer at once when only the deploy's in-cluster read is recorded, keeping that read", async () => {
		const fetchJwks = vi.fn(async () => issuerKeys);
		const verdict = await verifyServiceAccountJwt(await eksToken(), eksBinding({}), fetchJwks);
		expect(verdict).toEqual({ ok: true, refreshedJwks: { keys: apiServerKeys.keys, issuer_keys: issuerKeys.keys } });
		expect(fetchJwks).toHaveBeenCalledWith(EKS_ISSUER);
	});

	it("the in-cluster read alone refuses the token while the caller holds the re-read back, or it fails", async () => {
		expect(
			await verifyServiceAccountJwt(await eksToken(), eksBinding({}), vi.fn(async () => null)),
		).toMatchObject({ ok: false, code: "jwks_stale", refreshedJwks: null });
	});
});

describe("verificationKeys", () => {
	it("is the issuer's keys then the deploy's, each identical key once, and the deploy's alone when never read", () => {
		const union = verificationKeys({ keys: jwks.keys, issuer_keys: [...otherJwks.keys, ...jwks.keys] });
		expect(union.keys.map((k) => k.kid)).toEqual(["kid-b", "kid-a"]);
		expect(verificationKeys({ keys: jwks.keys }).keys).toEqual(jwks.keys);
	});

	it("keeps two different keys that share an id, so neither source can push the other's key out", () => {
		const clash = { ...otherJwks.keys[0], kid: "kid-a" };
		expect(verificationKeys({ keys: jwks.keys, issuer_keys: [clash] }).keys).toHaveLength(2);
	});
});

describe("gitopsJwksSchema", () => {
	it.each(["d", "p", "q", "dp", "dq", "qi", "k"])("refuses a key carrying the private member %s", (member) => {
		const key = { ...jwks.keys[0], [member]: "secret" };
		expect(gitopsJwksSchema.safeParse({ keys: [key] }).success).toBe(false);
	});

	it("drops members it does not store, and keeps the public ones", () => {
		const parsed = gitopsJwksSchema.parse({ keys: [{ ...jwks.keys[0], x5c: ["cert"] }] });
		expect(parsed.keys[0]).toEqual(jwks.keys[0]);
	});

	it("refuses a symmetric key type and an empty set", () => {
		expect(gitopsJwksSchema.safeParse({ keys: [{ kty: "oct" }] }).success).toBe(false);
		expect(gitopsJwksSchema.safeParse({ keys: [] }).success).toBe(false);
	});
});

describe("issuerAllowsDiscovery", () => {
	it.each([
		"https://oidc.eks.eu-west-1.amazonaws.com/id/ABC",
		"https://container.googleapis.com/v1/projects/p/locations/l/clusters/c",
		"https://westeurope.oic.prod-aks.azure.com/tenant/guid/",
		"https://oidc-ack-cn-hangzhou.oss-cn-hangzhou.aliyuncs.com/c123",
	])("admits the managed issuer %s", (issuer) => {
		expect(issuerAllowsDiscovery(issuer)).toBe(true);
	});

	it.each([
		"http://oidc.eks.eu-west-1.amazonaws.com/id/ABC",
		"https://oidc.eks.eu-west-1.amazonaws.com:8443/id/ABC",
		"https://kubernetes.default.svc",
		"https://203.0.113.10:6443",
		"https://oidc.eks.eu-west-1.amazonaws.com.attacker.example/id/ABC",
		"not a url",
	])("refuses %s", (issuer) => {
		expect(issuerAllowsDiscovery(issuer)).toBe(false);
	});
});
