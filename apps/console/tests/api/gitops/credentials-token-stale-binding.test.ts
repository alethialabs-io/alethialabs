// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// An EKS binding registered BEFORE #10038 renews on the refresher's next call, with no redeploy (#10045).
//
// Live on 2026-12-25 such a binding kept answering 401 every five minutes after #10038 shipped, until
// a redeploy re-registered it. Its row is reproduced here as it stood: the deploy's in-cluster read
// (a Kubernetes-style `kid`, not the managed issuer's), and a `jwks_fetched_at` that an earlier
// re-read moved away from `updated_at` and that is less than five minutes old. #10038 re-read at once
// only when the two timestamps were equal, and otherwise waited five minutes from `jwks_fetched_at` —
// measured from a write made AFTER the outbound fetch, against a refresher that retries exactly 300 s
// after its previous attempt began. The re-read also wrote over the deploy's keys; it now replaces only
// the issuer's set.
//
// Unlike credentials-token.test.ts, the verifier here is the real one (real RS256 keys, real jose),
// and only the network, the database and the rate limiter are faked.

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gitopsJwksSchema } from "@/lib/gitops/sa-jwt";
import type { GitopsBindingJwks } from "@/types/jsonb.types";

const BINDING = "4d0b3f6e-9c1a-4e8b-8f00-6a2b1c3d4e5f";
const REPO = "https://gitlab.com/acme/apps";
const EKS_ISSUER = "https://oidc.eks.eu-west-1.amazonaws.com/id/F2D6CB0D89C9828DF9D6F9D16FE0ABFD";
const ISSUER_KID = "ccd0e64ebe79c2997e7141bd5b68ca81a9e0029d";
const API_SERVER_KID = "Xk9pY2VudGx5LWEtc2hhMjU2LWtleS1pZC1iYXNlNjR1";
const SUB = "system:serviceaccount:argocd:alethia-git-repo-token-76f6293b9649";
const AUD = "https://console.example.com/api/gitops";

/** The managed issuer's two documents, as safeFetch answers them; replaced per test. */
const network = vi.hoisted(() => ({
	answer: (_url: string): Response => new Response("", { status: 503 }),
	urls: [] as string[],
}));
vi.mock("@/lib/net/ssrf-guard", () => ({
	safeFetch: async (url: string) => {
		network.urls.push(url);
		return network.answer(url);
	},
}));

/** A fixed-window limiter in memory: `limit` hits per key until {@link resetWindows}. */
const windows = new Map<string, number>();
function resetWindows() {
	windows.clear();
}
vi.mock("@/lib/rate-limit", () => ({
	checkRateLimit: async (key: string, limit: number) => {
		const hits = windows.get(key) ?? 0;
		if (hits >= limit) return { ok: false, remaining: 0 };
		windows.set(key, hits + 1);
		return { ok: true, remaining: limit - hits - 1 };
	},
}));

vi.mock("@/lib/git/runtime-token", () => ({ githubReadTokenForOrg: vi.fn() }));
vi.mock("@/lib/git/bot-token/mint", () => ({
	botProviderFor: (repo: string) => (repo.startsWith("https://gitlab.com/") ? { provider: "gitlab", host: "gitlab.com" } : null),
	botReadTokenForOrg: async () => ({
		kind: "token",
		token: "CANARY-bot-token",
		username: "oauth2",
		expiresAt: new Date("2026-12-26T12:00:00Z"),
	}),
}));

const logCalls: [string, Record<string, unknown>][] = [];
vi.mock("@/lib/observability/log", () => {
	const record = (msg: string, fields: Record<string, unknown> = {}) => {
		logCalls.push([msg, fields]);
	};
	const l = { info: record, debug: record, warn: record, error: record, child: () => l };
	return { log: l };
});

/** The binding row, as the select reads it, and every `set(...)` an update made. */
let row: Record<string, unknown>;
const updates: Record<string, unknown>[] = [];
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([row]) }) }) }),
		update: () => ({
			set: (values: Record<string, unknown>) => {
				updates.push(values);
				if ("jwks" in values) row = { ...row, jwks: values.jwks };
				return { where: () => Object.assign(Promise.resolve(), { returning: () => Promise.resolve([]) }) };
			},
		}),
	}),
}));
vi.mock("@/lib/alerts/gitops-credential-alerts", () => ({ applyRefreshOutcome: vi.fn() }));

type Signer = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let eksSigner: Signer;
let issuerKeys: GitopsBindingJwks;
let apiServerKeys: GitopsBindingJwks;

/** A public key set holding one RS256 key under `kid`. */
async function keySet(publicKey: Awaited<ReturnType<typeof generateKeyPair>>["publicKey"], kid: string) {
	return gitopsJwksSchema.parse({ keys: [{ ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" }] });
}

beforeAll(async () => {
	const signing = await generateKeyPair("RS256");
	const apiServer = await generateKeyPair("RS256");
	eksSigner = signing.privateKey;
	issuerKeys = await keySet(signing.publicKey, ISSUER_KID);
	apiServerKeys = await keySet(apiServer.publicKey, API_SERVER_KID);
});

/** The refresher's projected token as EKS signs it: the managed issuer's `kid`. */
async function eksToken() {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT({})
		.setProtectedHeader({ alg: "RS256", kid: ISSUER_KID })
		.setIssuer(EKS_ISSUER)
		.setAudience([AUD])
		.setSubject(SUB)
		.setIssuedAt(now)
		.setExpirationTime(now + 600)
		.sign(eksSigner);
}

/** The managed issuer answering its discovery document and its keys. */
function issuerUp(url: string): Response {
	if (url === `${EKS_ISSUER}/.well-known/openid-configuration`) {
		return Response.json({ issuer: EKS_ISSUER, jwks_uri: `${EKS_ISSUER}/keys` });
	}
	if (url === `${EKS_ISSUER}/keys`) return Response.json(issuerKeys);
	return new Response("", { status: 404 });
}

/** One refresher call. */
async function refresherCall() {
	const { POST } = await import("@/app/api/gitops/credentials/token/route");
	return POST(
		new Request("https://console.example.com/api/gitops/credentials/token", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${await eksToken()}` },
			body: JSON.stringify({ binding_id: BINDING, repo: REPO }),
		}),
	);
}

beforeEach(() => {
	resetWindows();
	logCalls.length = 0;
	updates.length = 0;
	network.urls.length = 0;
	network.answer = issuerUp;
	// The pre-#10038 row: the deploy's in-cluster read only, and a jwks_fetched_at an earlier re-read
	// moved off updated_at, 30 s ago.
	row = {
		id: BINDING,
		org_id: "org-1",
		issuer: EKS_ISSUER,
		subject: SUB,
		audience: AUD,
		jwks: apiServerKeys,
		jwks_fetched_at: new Date(Date.now() - 30_000),
		updated_at: new Date(Date.now() - 6 * 60 * 60 * 1000),
		repos: [REPO],
	};
});

describe("a binding registered before #10038 (#10045)", () => {
	it("renews on the refresher's next call: the issuer is re-read at once and recorded apart from the deploy's keys", async () => {
		const res = await refresherCall();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ token: "CANARY-bot-token", username: "oauth2" });
		expect(network.urls).toEqual([`${EKS_ISSUER}/.well-known/openid-configuration`, `${EKS_ISSUER}/keys`]);
		expect(updates.find((u) => "jwks" in u)?.jwks).toEqual({ keys: apiServerKeys.keys, issuer_keys: issuerKeys.keys });
	});

	it("then verifies from the recorded keys with no further re-read", async () => {
		expect((await refresherCall()).status).toBe(200);
		network.urls.length = 0;
		resetWindows();
		expect((await refresherCall()).status).toBe(200);
		expect(network.urls).toEqual([]);
	});

	it("still re-reads at most once per window per binding, and says so when it holds one back", async () => {
		network.answer = () => new Response("", { status: 503 });
		expect((await refresherCall()).status).toBe(401);
		expect((await refresherCall()).status).toBe(401);
		expect(network.urls).toHaveLength(1);
		expect(logCalls.map(([msg]) => msg)).toContain(
			"gitops-token: an issuer re-read was held back by the per-binding limit",
		);
		// The next window admits a re-read, and the issuer answering again renews.
		resetWindows();
		network.answer = issuerUp;
		expect((await refresherCall()).status).toBe(200);
	});

	it("logs which step of a failed re-read failed, with the binding id only", async () => {
		network.answer = () => new Response("", { status: 503 });
		expect((await refresherCall()).status).toBe(401);
		const failure = logCalls.find(([msg]) => msg === "gitops-token: the issuer's keys could not be re-read");
		expect(failure?.[1]).toEqual({ binding_id: BINDING, reason: "discovery_http", status: 503 });
		expect(row.jwks).toBe(apiServerKeys);
	});
});
