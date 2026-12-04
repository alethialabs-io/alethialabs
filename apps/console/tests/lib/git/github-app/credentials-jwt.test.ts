// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The App's credentials (lib/git/github-app/credentials.ts) and the JWT it signs with them
// (lib/git/github-app/jwt.ts). The JWT is verified with the PUBLIC half of the key, so a token that
// GitHub would refuse — wrong algorithm, wrong issuer, a lifetime over ten minutes — fails here.

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { decodeProtectedHeader, importSPKI, jwtVerify } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import {
	GitHubAppNotConfiguredError,
	HOSTED_APP_ENV,
	hostedAppCredentials,
	parseAppPrivateKey,
	registrationCredentials,
} from "@/lib/git/github-app/credentials";
import type { GitAppRegistration } from "@/lib/db/schema";
import { APP_JWT_CLOCK_DRIFT_SECONDS, APP_JWT_TTL_SECONDS, signAppJwt } from "@/lib/git/github-app/jwt";
import { SHARED_KEY, testApp } from "./fake-github";

/** A full hosted configuration, with the key's line breaks escaped as an env file writes them. */
function fullEnv(): Record<string, string> {
	return {
		[HOSTED_APP_ENV.appId]: "777",
		[HOSTED_APP_ENV.slug]: "alethia",
		[HOSTED_APP_ENV.clientId]: "Iv1.abc",
		[HOSTED_APP_ENV.clientSecret]: "cs",
		[HOSTED_APP_ENV.privateKey]: SHARED_KEY.privatePem.replace(/\n/g, "\\n"),
		[HOSTED_APP_ENV.webhookSecret]: "ws",
	};
}

describe("hostedAppCredentials", () => {
	it("is null when no GITHUB_APP_* key is set", () => {
		expect(hostedAppCredentials(() => undefined)).toBeNull();
	});

	it("reads a full configuration, turning an escaped PEM back into a key", () => {
		const env = fullEnv();
		const app = hostedAppCredentials((k) => env[k]);
		expect(app).not.toBeNull();
		expect(app?.registrationId).toBeNull();
		expect(app?.appId).toBe("777");
		expect(app?.slug).toBe("alethia");
		expect(app?.apiBaseUrl).toBe("https://api.github.com");
		expect(app?.privateKey.asymmetricKeyType).toBe("rsa");
	});

	it("refuses a partial configuration, naming what is missing and printing no value", () => {
		const env = fullEnv();
		delete env[HOSTED_APP_ENV.webhookSecret];
		delete env[HOSTED_APP_ENV.clientSecret];
		let caught: unknown = null;
		try {
			hostedAppCredentials((k) => env[k]);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(GitHubAppNotConfiguredError);
		const message = caught instanceof Error ? caught.message : "";
		expect(message).toContain(HOSTED_APP_ENV.webhookSecret);
		expect(message).toContain(HOSTED_APP_ENV.clientSecret);
		expect(message).not.toContain("BEGIN");
		expect(message).not.toContain("Iv1.abc");
	});

	it("treats a blank value as missing", () => {
		const env: Record<string, string> = { ...fullEnv(), [HOSTED_APP_ENV.slug]: "   " };
		expect(() => hostedAppCredentials((k) => env[k])).toThrow(HOSTED_APP_ENV.slug);
	});
});

describe("parseAppPrivateKey", () => {
	it("refuses text that is not a key, without echoing it", () => {
		let caught: unknown = null;
		try {
			parseAppPrivateKey("not-a-key-secret-text", "SRC");
		} catch (err) {
			caught = err;
		}
		const message = caught instanceof Error ? caught.message : "";
		expect(message).toMatch(/SRC is not a PEM private key/);
		expect(message).not.toContain("secret-text");
	});

	it("refuses a key that is not RSA", () => {
		const { privateKey } = generateKeyPairSync("ec", {
			namedCurve: "P-256",
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		});
		expect(() => parseAppPrivateKey(privateKey, "SRC")).toThrow(/not an RSA private key/);
	});
});

describe("registrationCredentials", () => {
	const ORIGINAL = process.env.ALETHIA_CRED_ENCRYPTION_KEY;
	afterEach(async () => {
		if (ORIGINAL === undefined) delete process.env.ALETHIA_CRED_ENCRYPTION_KEY;
		else process.env.ALETHIA_CRED_ENCRYPTION_KEY = ORIGINAL;
		(await import("@/lib/crypto/secrets")).resetKeyringCache();
	});

	/** A registration row whose envelope holds `fields`. */
	async function row(fields: Record<string, string>): Promise<GitAppRegistration> {
		process.env.ALETHIA_CRED_ENCRYPTION_KEY = randomBytes(32).toString("base64");
		const secrets = await import("@/lib/crypto/secrets");
		secrets.resetKeyringCache();
		return {
			id: "11111111-1111-4111-8111-111111111111",
			host: "github.com",
			api_base_url: "https://api.github.com/",
			app_id: "42",
			slug: "alethia-acme",
			client_id: "Iv1.reg",
			secrets: secrets.encryptSecret(fields),
			name: "Alethia acme",
			owner_login: "acme",
			owner_type: "organization",
			created_by: "22222222-2222-4222-8222-222222222222",
			created_at: new Date(),
			updated_at: new Date(),
		};
	}

	it("decrypts the three secrets and keeps the registration id", async () => {
		const app = registrationCredentials(
			await row({ private_key: SHARED_KEY.privatePem, webhook_secret: "w", client_secret: "c" }),
		);
		expect(app.registrationId).toBe("11111111-1111-4111-8111-111111111111");
		expect(app.apiBaseUrl).toBe("https://api.github.com");
		expect(app.webhookSecret).toBe("w");
		expect(app.clientSecret).toBe("c");
	});

	it("refuses an envelope missing a secret, naming the field", async () => {
		const r = await row({ private_key: SHARED_KEY.privatePem, webhook_secret: "w" });
		expect(() => registrationCredentials(r)).toThrow(/has no client_secret/);
	});
});

describe("signAppJwt", () => {
	it("signs RS256 with the client id as issuer and a lifetime GitHub accepts", async () => {
		const now = new Date("2026-11-29T12:00:00Z");
		const jwt = await signAppJwt(testApp(), now);
		expect(decodeProtectedHeader(jwt).alg).toBe("RS256");
		const key = await importSPKI(SHARED_KEY.publicPem, "RS256");
		const { payload } = await jwtVerify(jwt, key, { issuer: "Iv1.testclient", currentDate: now });
		const seconds = Math.floor(now.getTime() / 1000);
		expect(payload.iat).toBe(seconds - APP_JWT_CLOCK_DRIFT_SECONDS);
		expect(payload.exp).toBe(seconds + APP_JWT_TTL_SECONDS);
		// GitHub's rule: exp no more than ten minutes after iat.
		expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBeLessThanOrEqual(600);
	});
});
