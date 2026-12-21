// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The internal AWS-token route makes managed AWS provisioning keyless: an authenticated runner (which has
// no ambient AWS identity) gets a freshly-minted OIDC assertion and exchanges it DIRECTLY for the customer's
// role via AssumeRoleWithWebIdentity — the customer's IAM role trusts the Alethia issuer, so there is no
// platform AWS account in the path. These tests pin the contract — a real minted token that verifies against
// the JWKS (audience sts.amazonaws.com), 501 when the issuer is missing, and 401 when unauthenticated.

import * as jose from "jose";
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetIssuerCache, getPublicJwks } from "@/lib/oidc/issuer";
import { testRsaKey } from "../../fixtures/rsa-keys";

const verifyRunnerToken = vi.fn();
vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: (req: Request) => verifyRunnerToken(req),
}));
// The runner (a self-hosted one minting without a job) belongs to one organization; the mint is bound
// to it, so the assertion carries that organization's connector subject.
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: () => ({ limit: async () => [{ org_id: "7c1d0e22-5d0c-4f7a-a2f6-9b3e1e4b4c8d" }] }),
			}),
		}),
	}),
}));

const APP_URL = "https://alethialabs.io";
const ENV_KEYS = [
	"ALETHIA_OIDC_SIGNING_KEY",
	"AWS_REGION",
	"NEXT_PUBLIC_APP_URL",
	"BETTER_AUTH_URL",
];
const saved: Record<string, string | undefined> = {};

function installConfigured() {
	process.env.ALETHIA_OIDC_SIGNING_KEY = testRsaKey().b64;
	process.env.AWS_REGION = "eu-central-1";
	process.env.NEXT_PUBLIC_APP_URL = APP_URL;
	__resetIssuerCache();
}

beforeEach(() => {
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	verifyRunnerToken.mockReset();
	verifyRunnerToken.mockResolvedValue({ runnerId: "runner-1", tokenHash: "h", error: null });
});
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	__resetIssuerCache();
});

async function post() {
	const { POST } = await import("@/app/api/runners/aws-token/route");
	return POST(new Request("https://console.local/api/runners/aws-token", { method: "POST" }));
}

describe("POST /api/runners/aws-token", () => {
	it("mints an AWS assertion that verifies against the JWKS", async () => {
		installConfigured();
		const res = await post();
		expect(res.status).toBe(200);
		const body = (await res.json()) as { token: string; region: string };
		expect(body.region).toBe("eu-central-1");
		// No platform role ARN in the path any more — the runner assumes the customer role directly.
		expect((body as Record<string, unknown>).platform_role_arn).toBeUndefined();

		const jwks = jose.createLocalJWKSet((await getPublicJwks()) as unknown as jose.JSONWebKeySet);
		const { payload } = await jose.jwtVerify(body.token, jwks, {
			issuer: `${APP_URL}/api/oidc`,
			audience: "sts.amazonaws.com",
		});
		expect(payload.sub).toBe("alethia:connector:org:7c1d0e22-5d0c-4f7a-a2f6-9b3e1e4b4c8d");
	});

	it("is 501 when the issuer is not configured", async () => {
		installConfigured();
		delete process.env.ALETHIA_OIDC_SIGNING_KEY;
		__resetIssuerCache();
		expect((await post()).status).toBe(501);
	});

	it("propagates the 401 from runner auth", async () => {
		installConfigured();
		verifyRunnerToken.mockResolvedValue({
			runnerId: "",
			tokenHash: "",
			error: NextResponse.json({ error: "Invalid runner ID or token" }, { status: 401 }),
		});
		expect((await post()).status).toBe(401);
	});
});
