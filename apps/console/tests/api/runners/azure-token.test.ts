// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The internal Azure-token route is what makes runner provisioning keyless: an authenticated runner
// gets a freshly-minted OIDC assertion it hands to OpenTofu's azurerm provider. These tests pin the
// contract — a real minted token that verifies against the published JWKS (audience scoped to the
// Azure exchange), 501 when the issuer isn't configured, and 401 when the runner isn't authenticated.

import * as jose from "jose";
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetIssuerCache, getPublicJwks } from "@/lib/oidc/issuer";
import { testRsaKey } from "../../fixtures/rsa-keys";

// Runner auth is exercised by its own suite; here we stub it to isolate the mint behaviour.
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
const saved: Record<string, string | undefined> = {};

function installKey() {
	process.env.ALETHIA_OIDC_SIGNING_KEY = testRsaKey().b64;
	process.env.NEXT_PUBLIC_APP_URL = APP_URL;
	__resetIssuerCache();
}

beforeEach(() => {
	for (const k of ["ALETHIA_OIDC_SIGNING_KEY", "NEXT_PUBLIC_APP_URL", "BETTER_AUTH_URL"]) {
		saved[k] = process.env[k];
	}
	verifyRunnerToken.mockReset();
	verifyRunnerToken.mockResolvedValue({ runnerId: "runner-1", tokenHash: "h", error: null });
});
afterEach(() => {
	for (const k of ["ALETHIA_OIDC_SIGNING_KEY", "NEXT_PUBLIC_APP_URL", "BETTER_AUTH_URL"]) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	__resetIssuerCache();
});

/** Loads the route handler fresh (it reads the mocked auth + real issuer). */
async function post() {
	const { POST } = await import("@/app/api/runners/azure-token/route");
	return POST(new Request("https://console.local/api/runners/azure-token", { method: "POST" }));
}

describe("POST /api/runners/azure-token", () => {
	it("mints an Azure assertion that verifies against the JWKS", async () => {
		installKey();
		const res = await post();
		expect(res.status).toBe(200);
		const { token } = (await res.json()) as { token: string };

		const jwks = jose.createLocalJWKSet(
			(await getPublicJwks()) as unknown as jose.JSONWebKeySet,
		);
		const { payload } = await jose.jwtVerify(token, jwks, {
			issuer: `${APP_URL}/api/oidc`,
			audience: "api://AzureADTokenExchange",
		});
		expect(payload.sub).toBe("alethia:connector:org:7c1d0e22-5d0c-4f7a-a2f6-9b3e1e4b4c8d");
	});

	it("is 501 when the issuer is not configured", async () => {
		delete process.env.ALETHIA_OIDC_SIGNING_KEY;
		__resetIssuerCache();
		const res = await post();
		expect(res.status).toBe(501);
	});

	it("propagates the 401 from runner auth", async () => {
		installKey();
		verifyRunnerToken.mockResolvedValue({
			runnerId: "",
			tokenHash: "",
			error: NextResponse.json({ error: "Invalid runner ID or token" }, { status: 401 }),
		});
		const res = await post();
		expect(res.status).toBe(401);
	});
});
