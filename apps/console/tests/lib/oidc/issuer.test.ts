// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The workload-identity issuer is the trust root for keyless Azure + Alibaba federation, so these tests
// pin the contract a cloud relies on: a minted assertion verifies against the PUBLISHED JWKS with the
// right iss/sub/aud, the JWKS never leaks private key material, expiry is enforced, and audience scoping
// prevents cross-cloud replay.

import { createPublicKey } from "node:crypto";
import * as jose from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	__resetIssuerCache,
	discoveryDocument,
	getPublicJwks,
	issuerUrl,
	mintWorkloadToken,
	oidcIssuerConfigured,
} from "@/lib/oidc/issuer";
import { testRsaKey } from "../../fixtures/rsa-keys";

const APP_URL = "https://alethialabs.io";
const ORG_A = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const ORG_B = "5d0c2f7a-1e4b-4c8d-a2f6-9b3e7c1d0e22";
/** Organization A's connector subject — what its cloud trust pins. */
const SUBJECT = `alethia:connector:org:${ORG_A}`;
const saved: Record<string, string | undefined> = {};

/**
 * An RSA-2048 test key as PKCS8 PEM + its base64 (the env-var encoding), cached per slot.
 *
 * `slot` matters only to the rotation suite below, which needs a primary and a DISTINCT previous
 * key: it asserts the JWKS publishes BOTH, so one shared key would silently dedupe to a single entry
 * and make that assertion vacuous. Every other caller wants slot 0.
 */
function makeKey(slot = 0): { pem: string; b64: string } {
	return testRsaKey(slot);
}

/** Generates an RSA-2048 keypair and installs its base64(PKCS8 PEM) as the signing key env. */
function installKey() {
	process.env.ALETHIA_OIDC_SIGNING_KEY = makeKey().b64;
	process.env.NEXT_PUBLIC_APP_URL = APP_URL;
	__resetIssuerCache();
}

/** Signs a minimal assertion directly with a raw PEM — simulates a token minted by another key (kid set). */
async function signWith(pem: string, audience: string): Promise<string> {
	const key = await jose.importPKCS8(pem, "RS256");
	const publicJwk = await jose.exportJWK(createPublicKey(pem));
	const kid = await jose.calculateJwkThumbprint(publicJwk);
	return new jose.SignJWT({})
		.setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
		.setIssuer(`${APP_URL}/api/oidc`)
		.setSubject(SUBJECT)
		.setAudience(audience)
		.setIssuedAt()
		.setExpirationTime("5m")
		.sign(key);
}

beforeEach(() => {
	for (const k of [
		"ALETHIA_OIDC_SIGNING_KEY",
		"ALETHIA_OIDC_SIGNING_KEY_PREVIOUS",
		"NEXT_PUBLIC_APP_URL",
		"BETTER_AUTH_URL",
	]) {
		saved[k] = process.env[k];
	}
});
afterEach(() => {
	for (const k of [
		"ALETHIA_OIDC_SIGNING_KEY",
		"ALETHIA_OIDC_SIGNING_KEY_PREVIOUS",
		"NEXT_PUBLIC_APP_URL",
		"BETTER_AUTH_URL",
	]) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	__resetIssuerCache();
});

describe("OIDC workload-identity issuer", () => {
	it("is unconfigured without the signing key", () => {
		delete process.env.ALETHIA_OIDC_SIGNING_KEY;
		expect(oidcIssuerConfigured()).toBe(false);
	});

	it("mints an assertion that verifies against the published JWKS", async () => {
		installKey();
		expect(oidcIssuerConfigured()).toBe(true);

		const token = await mintWorkloadToken({ audience: "api://AzureADTokenExchange", subject: SUBJECT });
		const jwks = jose.createLocalJWKSet(
			(await getPublicJwks()) as unknown as jose.JSONWebKeySet,
		);
		const { payload, protectedHeader } = await jose.jwtVerify(token, jwks, {
			issuer: `${APP_URL}/api/oidc`,
			audience: "api://AzureADTokenExchange",
		});
		expect(payload.sub).toBe(SUBJECT);
		expect(payload.iss).toBe(`${APP_URL}/api/oidc`);
		expect(protectedHeader.alg).toBe("RS256");
		expect(protectedHeader.kid).toBeTruthy();
	});

	it("scopes the audience so a token for one cloud can't be replayed at another", async () => {
		installKey();
		const token = await mintWorkloadToken({ audience: "sts.aliyuncs.com", subject: SUBJECT });
		const jwks = jose.createLocalJWKSet(
			(await getPublicJwks()) as unknown as jose.JSONWebKeySet,
		);
		await expect(
			jose.jwtVerify(token, jwks, { audience: "api://AzureADTokenExchange" }),
		).rejects.toThrow();
	});

	it("the JWKS exposes only public key material (no private fields)", async () => {
		installKey();
		const { keys } = await getPublicJwks();
		expect(keys).toHaveLength(1);
		const jwk = keys[0];
		expect(jwk.kty).toBe("RSA");
		expect(jwk.n).toBeTruthy();
		expect(jwk.e).toBeTruthy();
		expect(jwk.use).toBe("sig");
		expect(jwk.kid).toBeTruthy();
		for (const priv of ["d", "p", "q", "dp", "dq", "qi"]) {
			expect(jwk[priv as keyof typeof jwk]).toBeUndefined();
		}
	});

	it("enforces expiry", async () => {
		installKey();
		const token = await mintWorkloadToken({ audience: "aud", subject: SUBJECT, ttlSeconds: 60 });
		const jwks = jose.createLocalJWKSet(
			(await getPublicJwks()) as unknown as jose.JSONWebKeySet,
		);
		// 61s in the future → past the 60s TTL.
		await expect(
			jose.jwtVerify(token, jwks, {
				audience: "aud",
				currentDate: new Date(Date.now() + 61_000),
			}),
		).rejects.toThrow(/exp/i);
	});

	it("mints each organization's own subject, so one organization's assertion cannot satisfy another's trust", async () => {
		installKey();
		const jwks = jose.createLocalJWKSet((await getPublicJwks()) as unknown as jose.JSONWebKeySet);
		const subjectOf = async (org: string) => {
			const token = await mintWorkloadToken({
				audience: "sts.amazonaws.com",
				subject: `alethia:connector:org:${org}`,
			});
			return (await jose.jwtVerify(token, jwks, { audience: "sts.amazonaws.com" })).payload.sub;
		};
		expect(await subjectOf(ORG_A)).toBe(`alethia:connector:org:${ORG_A}`);
		expect(await subjectOf(ORG_B)).toBe(`alethia:connector:org:${ORG_B}`);
		expect(await subjectOf(ORG_A)).not.toBe(await subjectOf(ORG_B));
	});

	it("also mints the audit stream's organization-scoped subject", async () => {
		installKey();
		const token = await mintWorkloadToken({
			audience: "sts.amazonaws.com",
			subject: `alethia:audit-stream:org:${ORG_A}`,
		});
		expect(jose.decodeJwt(token).sub).toBe(`alethia:audit-stream:org:${ORG_A}`);
	});

	it.each(["alethia-connector", "", "*", "alethia:connector:org:*", `org:${ORG_A}`])(
		"refuses to mint a subject that names no single organization (%j)",
		async (subject) => {
			installKey();
			await expect(mintWorkloadToken({ audience: "sts.amazonaws.com", subject })).rejects.toThrow(
				/organization-scoped subject/,
			);
		},
	);

	it("discovery advertises the issuer + jwks_uri", async () => {
		installKey();
		const doc = await discoveryDocument();
		expect(doc.issuer).toBe(`${APP_URL}/api/oidc`);
		expect(doc.jwks_uri).toBe(`${APP_URL}/api/oidc/jwks`);
		expect(doc.id_token_signing_alg_values_supported).toContain("RS256");
		expect(issuerUrl()).toBe(`${APP_URL}/api/oidc`);
	});
});

describe("OIDC issuer key rotation (overlap JWKS)", () => {
	/** Installs a primary (signing) key + a published-only previous key — the mid-rotation state. */
	function installRotating(): { primary: { pem: string; b64: string }; previous: { pem: string; b64: string } } {
		const primary = makeKey(0);
		const previous = makeKey(1); // MUST differ from the primary — the JWKS is asserted to hold both
		process.env.ALETHIA_OIDC_SIGNING_KEY = primary.b64; // gitleaks:allow — freshly generated in-test, not a secret
		process.env.ALETHIA_OIDC_SIGNING_KEY_PREVIOUS = previous.b64; // gitleaks:allow — freshly generated in-test, not a secret
		process.env.NEXT_PUBLIC_APP_URL = APP_URL;
		__resetIssuerCache();
		return { primary, previous };
	}

	it("publishes BOTH keys but signs new assertions with the primary", async () => {
		const { primary } = installRotating();
		const { keys } = await getPublicJwks();
		expect(keys).toHaveLength(2);

		const token = await mintWorkloadToken({ audience: "api://AzureADTokenExchange", subject: SUBJECT });
		const primaryKid = await jose.calculateJwkThumbprint(
			await jose.exportJWK(createPublicKey(primary.pem)),
		);
		// The minted token is signed by (and carries the kid of) the primary key, never the previous one.
		expect(jose.decodeProtectedHeader(token).kid).toBe(primaryKid);

		// And it verifies against the published (2-key) JWKS.
		const jwks = jose.createLocalJWKSet((await getPublicJwks()) as unknown as jose.JSONWebKeySet);
		await expect(
			jose.jwtVerify(token, jwks, {
				issuer: `${APP_URL}/api/oidc`,
				audience: "api://AzureADTokenExchange",
			}),
		).resolves.toBeTruthy();
	});

	it("still verifies an in-flight assertion signed by the OUTGOING (previous) key", async () => {
		const { previous } = installRotating();
		// A token minted before the roll — signed by the old key — must keep verifying through the overlap.
		const oldToken = await signWith(previous.pem, "sts.aliyuncs.com");
		const jwks = jose.createLocalJWKSet((await getPublicJwks()) as unknown as jose.JSONWebKeySet);
		const { payload } = await jose.jwtVerify(oldToken, jwks, {
			issuer: `${APP_URL}/api/oidc`,
			audience: "sts.aliyuncs.com",
		});
		expect(payload.sub).toBe(SUBJECT);
	});

	it("dedupes when the previous slot is blank or equals the primary (half-applied roll)", async () => {
		installKey();
		const primaryB64 = process.env.ALETHIA_OIDC_SIGNING_KEY;
		// Blank previous → one key.
		process.env.ALETHIA_OIDC_SIGNING_KEY_PREVIOUS = "";
		__resetIssuerCache();
		expect((await getPublicJwks()).keys).toHaveLength(1);
		// Previous identical to primary → still one key (no duplicate kid published).
		process.env.ALETHIA_OIDC_SIGNING_KEY_PREVIOUS = primaryB64;
		__resetIssuerCache();
		expect((await getPublicJwks()).keys).toHaveLength(1);
	});
});
