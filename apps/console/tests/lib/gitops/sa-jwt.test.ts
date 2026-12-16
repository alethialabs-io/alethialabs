// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins how a refresher's projected ServiceAccount token is verified (#9423), with real RS256 keys:
// every claim the file header names refuses in its failing direction, a key set with a private member
// never parses, and a discovery re-read happens only for a managed issuer — and at most once.

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	type SaJwtBinding,
	gitopsJwksSchema,
	issuerAllowsDiscovery,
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

/** A binding with the recorded keys, last read `fetchedAgoMs` ago. */
function binding(overrides: Partial<SaJwtBinding> = {}): SaJwtBinding {
	return {
		issuer: ISSUER,
		audience: AUDIENCE,
		subject: SUBJECT,
		jwks,
		jwksFetchedAt: new Date(Date.now() - 60 * 60 * 1000),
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
		expect(verdict).toEqual({ ok: true, refreshedJwks: otherJwks });
		expect(fetchJwks).toHaveBeenCalledTimes(1);
		expect(fetchJwks).toHaveBeenCalledWith(ISSUER);
	});

	it("does not re-read keys that were read within the last five minutes", async () => {
		const fetchJwks = vi.fn(async () => otherJwks);
		const verdict = await verifyServiceAccountJwt(
			await token({ kid: "kid-b", key: otherSigner }),
			binding({ jwksFetchedAt: new Date() }),
			fetchJwks,
		);
		expect(verdict).toMatchObject({ ok: false, code: "jwks_stale" });
		expect(fetchJwks).not.toHaveBeenCalled();
	});

	it("is jwks_stale when the re-read fails", async () => {
		const verdict = await verifyServiceAccountJwt(await token({ kid: "kid-b", key: otherSigner }), binding(), noFetch);
		expect(verdict).toMatchObject({ ok: false, code: "jwks_stale" });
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
