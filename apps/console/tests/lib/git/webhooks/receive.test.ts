// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G2 acceptance, at the route's seam: a bad signature is a 401 and writes NO row; a repeated
// delivery id runs the handler once; a handler failure is recorded and answered 500.

import { createHmac, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { GitHubAppNotConfiguredError } from "@/lib/git/github-app/credentials";
import type { ClaimResult } from "@/lib/git/webhooks/deliveries";
import type { DispatchResult } from "@/lib/git/webhooks/dispatch";
import { type ReceiveDeps, receiveGitHubWebhook } from "@/lib/git/webhooks/receive";

const SECRET = "whsec-test";
const ORG_A = { gitInstallationId: "gi-a", orgId: "org-a", status: "active" as const };

const APP: GitHubAppCredentials = {
	registrationId: null,
	webHost: "github.com",
	apiBaseUrl: "https://api.github.com",
	appId: "1",
	slug: "alethia",
	clientId: "c",
	clientSecret: "s",
	webhookSecret: SECRET,
	privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
};

const BODY = JSON.stringify({ action: "opened", installation: { id: 100 }, repository: { id: 7 } });

/** A POST of `body` signed with `secret`, carrying delivery id `deliveryId`. */
function request(body = BODY, secret = SECRET, deliveryId = "d-1"): Request {
	return new Request("https://console.test/api/webhooks/github", {
		method: "POST",
		body,
		headers: {
			"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
			"x-github-delivery": deliveryId,
			"x-github-event": "pull_request",
		},
	});
}

/**
 * Collaborators over an in-memory delivery table that claims each id once, as the unique key does,
 * and a dispatcher that counts its runs.
 */
function fakes(dispatch: () => Promise<DispatchResult> = async () => ({ outcome: "processed", installation: ORG_A })) {
	const claimed = new Set<string>();
	const deps = {
		loadApp: vi.fn(async (): Promise<GitHubAppCredentials | null> => APP),
		claim: vi.fn(async (d: { deliveryId: string }): Promise<ClaimResult> => {
			if (claimed.has(d.deliveryId)) return { claimed: false, outcome: "processed" };
			claimed.add(d.deliveryId);
			return { claimed: true, id: `row-${d.deliveryId}` };
		}),
		dispatch: vi.fn(dispatch),
		record: vi.fn(async () => {}),
	};
	const typed: ReceiveDeps = deps;
	return { deps, typed, claimed };
}

let f: ReturnType<typeof fakes>;
beforeEach(() => {
	f = fakes();
});

describe("receiveGitHubWebhook", () => {
	it("a bad signature is a 401 and claims no row", async () => {
		const res = await receiveGitHubWebhook(request(BODY, "wrong-secret"), f.typed);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "bad_signature" });
		expect(f.deps.claim).not.toHaveBeenCalled();
		expect(f.deps.dispatch).not.toHaveBeenCalled();
	});

	it("an unsigned delivery is a 401 and claims no row", async () => {
		const req = new Request("https://console.test/api/webhooks/github", { method: "POST", body: BODY });
		const res = await receiveGitHubWebhook(req, f.typed);
		expect(res.status).toBe(401);
		expect(f.deps.claim).not.toHaveBeenCalled();
	});

	it("a signed but malformed delivery is a 400 and claims no row", async () => {
		const res = await receiveGitHubWebhook(request("not json"), f.typed);
		expect(res.status).toBe(400);
		expect(f.deps.claim).not.toHaveBeenCalled();
	});

	it("claims, dispatches and records a verified delivery", async () => {
		const res = await receiveGitHubWebhook(request(), f.typed);
		expect(res.status).toBe(200);
		expect(f.deps.claim).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: "d-1", installationId: "100" }), null);
		expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
		expect(f.deps.record).toHaveBeenCalledWith("row-d-1", "processed", ORG_A);
	});

	it("a repeated delivery id runs the handler once", async () => {
		const first = await receiveGitHubWebhook(request(), f.typed);
		const second = await receiveGitHubWebhook(request(), f.typed);
		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(await second.json()).toEqual({ received: true, duplicate: true });
		expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
	});

	it("records an ignored delivery with what it resolved to, and says why", async () => {
		f = fakes(async () => ({ outcome: "ignored", reason: "unbound_installation", installation: null }));
		const res = await receiveGitHubWebhook(request(), f.typed);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ received: true, ignored: "unbound_installation" });
		expect(f.deps.record).toHaveBeenCalledWith("row-d-1", "ignored", null);
	});

	it("a handler failure is recorded failed and answered 500", async () => {
		f = fakes(async () => {
			throw new Error("boom");
		});
		const res = await receiveGitHubWebhook(request(), f.typed);
		expect(res.status).toBe(500);
		expect(f.deps.record).toHaveBeenCalledWith("row-d-1", "failed", null);
	});

	it("a console with no GitHub App answers 503 and verifies nothing", async () => {
		f.deps.loadApp.mockResolvedValueOnce(null);
		expect((await receiveGitHubWebhook(request(), f.typed)).status).toBe(503);
		f.deps.loadApp.mockRejectedValueOnce(new GitHubAppNotConfiguredError("partly configured"));
		expect((await receiveGitHubWebhook(request(), f.typed)).status).toBe(503);
		expect(f.deps.claim).not.toHaveBeenCalled();
	});
});
