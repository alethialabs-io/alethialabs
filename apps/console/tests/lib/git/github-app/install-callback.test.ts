// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The install callback (lib/git/github-app/install-callback.ts), its state (install-state.ts) and
// the person-side calls it makes (user-client.ts), against a fake GitHub.
//
// GIT-G1's acceptance criteria are each a case here:
//   · an `installation_id` the signed-in user cannot see on GitHub is refused, and nothing is bound;
//   · binding a second org to one installation is refused (the binding answers so; the database
//     half is tests/integration/git-app-binding.test.ts);
//   · tokens are requested for one repository (tests/lib/git/github-app/app-client.test.ts).

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BindingResult, bindInstallation } from "@/lib/git/github-app/binding";
import {
	completeInstallCallback,
	type InstallCallbackQuery,
	installReturnLocation,
	readInstallCallbackQuery,
} from "@/lib/git/github-app/install-callback";
import {
	decodePendingInstall,
	encodePendingInstall,
	INSTALL_STATE_COOKIE_PATH,
	INSTALL_STATE_TTL_SECONDS,
	newPendingInstall,
	parseInstallReturnTo,
	pendingInstallProblem,
} from "@/lib/git/github-app/install-state";
import type { recordInstallRequest, resolveInstallRequestsForOrg } from "@/lib/git/github-app/install-requests";
import { exchangeUserCode, userCanSeeInstallation } from "@/lib/git/github-app/user-client";
import { fakeGitHub, type FakeRoute, testApp } from "./fake-github";

const ACTOR = { userId: "u-1", orgId: "org-1" };
const NOW = new Date("2026-11-29T12:00:00Z");
const EXPIRES = "2026-11-29T13:00:00Z";

/** A GitHub that accepts the code and lists `visible` as the user's installations. */
function github(visible: number[], overrides: Record<string, FakeRoute> = {}) {
	return fakeGitHub({
		"POST github.com/login/oauth/access_token": (req) =>
			req.body !== null && typeof req.body === "object" && "code" in req.body && req.body.code === "good"
				? { body: { access_token: "ghu_user", token_type: "bearer" } }
				: { body: { error: "bad_verification_code" } },
		"GET /user/installations": { body: { total_count: visible.length, installations: visible.map((id) => ({ id })) } },
		"GET /app/installations/99": {
			body: {
				id: 99,
				account: { id: 7, login: "acme", type: "Organization" },
				repository_selection: "selected",
				permissions: { contents: "write", metadata: "read" },
				suspended_at: null,
			},
		},
		"POST /app/installations/99/access_tokens": {
			status: 201,
			body: { token: "ghs_meta", expires_at: EXPIRES, permissions: { metadata: "read" } },
		},
		"GET /installation/repositories": {
			body: { total_count: 1, repositories: [{ id: 5, full_name: "acme/shop", default_branch: "main", private: true }] },
		},
		...overrides,
	});
}

/** A started install for ACTOR, issued a minute before NOW. */
function pending() {
	return newPendingInstall(ACTOR, new Date(NOW.getTime() - 60_000));
}

/** A query carrying `p`'s state. */
function query(p: { state: string }, extra: Partial<InstallCallbackQuery> = {}): InstallCallbackQuery {
	return { state: p.state, code: "good", installationId: "99", setupAction: "install", ...extra };
}

/** A binder that records its input and answers `result`. */
function binder(result: BindingResult) {
	return vi.fn<typeof bindInstallation>(async () => result);
}

describe("install state", () => {
	it("round-trips through the cookie value", () => {
		const p = pending();
		expect(decodePendingInstall(encodePendingInstall(p))).toEqual(p);
	});

	it("reads garbage, absence and a wrong shape as no pending install", () => {
		expect(decodePendingInstall(undefined)).toBeNull();
		expect(decodePendingInstall("%%%")).toBeNull();
		expect(decodePendingInstall(Buffer.from('{"s":1}').toString("base64url"))).toBeNull();
	});

	it("names each reason a callback may not proceed", () => {
		const p = pending();
		expect(pendingInstallProblem(p, p.state, ACTOR, NOW)).toBeNull();
		expect(pendingInstallProblem(null, p.state, ACTOR, NOW)).toBe("missing");
		expect(pendingInstallProblem(p, null, ACTOR, NOW)).toBe("missing");
		expect(pendingInstallProblem(p, `${p.state}x`, ACTOR, NOW)).toBe("mismatch");
		expect(pendingInstallProblem(p, p.state.slice(1), ACTOR, NOW)).toBe("mismatch");
		const late = new Date(p.issuedAtMs + (INSTALL_STATE_TTL_SECONDS + 1) * 1000);
		expect(pendingInstallProblem(p, p.state, ACTOR, late)).toBe("expired");
		expect(pendingInstallProblem(p, p.state, { ...ACTOR, userId: "u-2" }, NOW)).toBe("different_person");
		expect(pendingInstallProblem(p, p.state, { ...ACTOR, orgId: "org-2" }, NOW)).toBe("different_org");
	});

	it("scopes the cookie to the routes under /api/git/github", () => {
		expect(INSTALL_STATE_COOKIE_PATH).toBe("/api/git/github");
	});

	it("mints a different state every time", () => {
		expect(newPendingInstall(ACTOR).state).not.toBe(newPendingInstall(ACTOR).state);
	});

	it("carries an allowed return path through the cookie, and drops one edited into another shape", () => {
		const p = newPendingInstall(ACTOR, NOW, "/acme/~/new");
		expect(p.returnTo).toBe("/acme/~/new");
		expect(decodePendingInstall(encodePendingInstall(p))).toEqual(p);
		const edited = Buffer.from(
			JSON.stringify({ s: p.state, o: p.orgId, u: p.userId, t: p.issuedAtMs, r: "https://evil.example/" }),
		).toString("base64url");
		expect(decodePendingInstall(edited)?.returnTo).toBeNull();
		expect(newPendingInstall(ACTOR, NOW, "//evil.example").returnTo).toBeNull();
	});
});

describe("parseInstallReturnTo", () => {
	it("accepts exactly the Connectors board and the create flow of an org", () => {
		expect(parseInstallReturnTo("/acme/~/connectors")).toBe("/acme/~/connectors");
		expect(parseInstallReturnTo("/acme-cloud-2/~/new")).toBe("/acme-cloud-2/~/new");
	});

	it("refuses every other shape, and anything that could leave the console", () => {
		for (const bad of [
			null,
			undefined,
			"",
			"https://evil.example/acme/~/connectors",
			"//evil.example/~/connectors",
			"/\\evil.example/~/new",
			"/acme/~/connectors/",
			"/acme/~/connectors?x=1",
			"/acme/~/connectors#x",
			"/acme/~/settings",
			"/acme/~/../connectors",
			"/ACME/~/connectors",
			"/ac%2fme/~/new",
			"/acme//connectors",
			"acme/~/connectors",
			"/dashboard",
			`/${"a".repeat(130)}/~/new`,
		]) {
			expect({ bad, parsed: parseInstallReturnTo(bad) }).toEqual({ bad, parsed: null });
		}
	});
});

describe("completeInstallCallback", () => {
	const recordRequest = vi.fn<typeof recordInstallRequest>(async () => undefined);
	const resolveRequests = vi.fn<typeof resolveInstallRequestsForOrg>(async () => undefined);
	const deps = (gh: ReturnType<typeof github>, bind = binder({ ok: true, gitInstallationId: "gi-1", created: true })) => ({
		fetchImpl: gh.fetch,
		loadApp: async () => testApp(),
		bind,
		recordRequest,
		resolveRequests,
		now: NOW,
	});
	beforeEach(() => {
		recordRequest.mockClear();
		resolveRequests.mockClear();
	});

	it("binds an installation the signed-in user can see, with its repositories", async () => {
		const gh = github([12, 99]);
		const bind = binder({ ok: true, gitInstallationId: "gi-1", created: true });
		const p = pending();
		const res = await completeInstallCallback(query(p), p, ACTOR, deps(gh, bind));
		expect(res).toEqual({ outcome: "bound", gitInstallationId: "gi-1" });
		expect(bind).toHaveBeenCalledOnce();
		const input = bind.mock.calls[0]?.[0];
		expect(input?.actor).toEqual(ACTOR);
		expect(input?.registrationId).toBeNull();
		expect(input?.installation.account.login).toBe("acme");
		expect(input?.repositories).toEqual([{ repositoryId: "5", fullName: "acme/shop", defaultBranch: "main", private: true }]);
		// The user token is what asked which installations the user can see.
		const listing = gh.requests.find((r) => r.url.pathname === "/user/installations");
		expect(listing?.authorization).toBe("Bearer ghu_user");
		// Binding ends any request the org had pending for this App.
		expect(resolveRequests).toHaveBeenCalledWith(ACTOR, null, NOW);
	});

	it("refuses an installation the signed-in user cannot see, before reading it as the App", async () => {
		const gh = github([12]);
		const bind = binder({ ok: true, gitInstallationId: "gi-1", created: true });
		const p = pending();
		const res = await completeInstallCallback(query(p), p, ACTOR, deps(gh, bind));
		expect(res.outcome).toBe("installation_not_visible");
		expect(bind).not.toHaveBeenCalled();
		expect(gh.requests.some((r) => r.url.pathname.startsWith("/app/"))).toBe(false);
	});

	it("reports an installation already bound to another org", async () => {
		const gh = github([99]);
		const p = pending();
		const res = await completeInstallCallback(query(p), p, ACTOR, deps(gh, binder({ ok: false, reason: "bound_to_another_org" })));
		expect(res.outcome).toBe("bound_to_another_org");
	});

	it("refuses a callback this person did not start, without calling GitHub", async () => {
		const gh = github([99]);
		const p = pending();
		const forged = await completeInstallCallback(query({ state: "forged" }), p, ACTOR, deps(gh));
		expect(forged.outcome).toBe("state_invalid");
		const noCookie = await completeInstallCallback(query(p), null, ACTOR, deps(gh));
		expect(noCookie.outcome).toBe("state_invalid");
		const other = await completeInstallCallback(query(p), p, { ...ACTOR, orgId: "org-2" }, deps(gh));
		expect(other.outcome).toBe("state_invalid");
		expect(gh.requests).toHaveLength(0);
	});

	it("stops a request-only install at pending_owner", async () => {
		const gh = github([99]);
		const p = pending();
		const res = await completeInstallCallback(
			query(p, { setupAction: "request", installationId: null, code: null }),
			p,
			ACTOR,
			deps(gh),
		);
		expect(res.outcome).toBe("pending_owner");
		expect(gh.requests).toHaveLength(0);
		// Recorded, unmatched: with no code there is nothing that names the requester on GitHub.
		expect(recordRequest).toHaveBeenCalledWith(ACTOR, null, null, NOW);
		expect(resolveRequests).not.toHaveBeenCalled();
	});

	it("matches a request to the GitHub user behind the code, and to no one else", async () => {
		const requests = [
			{ id: 501, account: { id: 7, login: "acme" }, requester: { id: 41, login: "someone" }, created_at: "2026-11-29T11:59:30Z" },
			{ id: 502, account: { id: 7, login: "acme" }, requester: { id: 42, login: "me" }, created_at: "2026-11-29T11:00:00Z" },
			{ id: 503, account: { id: 8, login: "acme-labs" }, requester: { id: 42, login: "me" }, created_at: "2026-11-29T11:59:00Z" },
		];
		const gh = github([], {
			"GET /user": { body: { id: 42, login: "me" } },
			"GET /app/installation-requests": { body: requests },
		});
		const p = pending();
		const res = await completeInstallCallback(query(p, { setupAction: "request", installationId: null }), p, ACTOR, deps(gh));
		expect(res.outcome).toBe("pending_owner");
		expect(recordRequest).toHaveBeenCalledWith(
			ACTOR,
			null,
			{ requestId: "503", account: { id: "8", login: "acme-labs" }, requester: { id: "42", login: "me" }, createdAt: "2026-11-29T11:59:00Z" },
			NOW,
		);
		// The listing is made as the App, not with the person's token.
		const listing = gh.requests.find((r) => r.url.pathname === "/app/installation-requests");
		expect(listing?.authorization).not.toBe("Bearer ghu_user");
	});

	it("stores a request unmatched when GitHub cannot match it, and still reports pending_owner", async () => {
		const p = pending();
		const q = query(p, { setupAction: "request", installationId: null });
		for (const gh of [
			github([], { "GET /user": { body: { id: 42, login: "me" } }, "GET /app/installation-requests": { body: [] } }),
			github([], { "GET /user": { body: { id: 42, login: "me" } }, "GET /app/installation-requests": { status: 503 } }),
			github([], { "GET /user": { status: 500 } }),
		]) {
			recordRequest.mockClear();
			expect((await completeInstallCallback(q, p, ACTOR, deps(gh))).outcome).toBe("pending_owner");
			expect(recordRequest).toHaveBeenCalledWith(ACTOR, null, null, NOW);
		}
		const stale = github([]);
		recordRequest.mockClear();
		await completeInstallCallback({ ...q, code: "stale" }, p, ACTOR, deps(stale));
		expect(recordRequest).toHaveBeenCalledWith(ACTOR, null, null, NOW);
	});

	it("records no request for a callback this person did not start", async () => {
		const gh = github([]);
		const p = pending();
		const res = await completeInstallCallback(
			query({ state: "forged" }, { setupAction: "request", installationId: null }),
			p,
			ACTOR,
			deps(gh),
		);
		expect(res.outcome).toBe("state_invalid");
		expect(recordRequest).not.toHaveBeenCalled();
	});

	it("refuses a query with no usable installation id or no code", async () => {
		const gh = github([99]);
		const p = pending();
		for (const extra of [{ installationId: null }, { installationId: "99/../1" }, { code: null }, { code: "" }]) {
			const res = await completeInstallCallback(query(p, extra), p, ACTOR, deps(gh));
			expect(res.outcome).toBe("bad_request");
		}
		expect(gh.requests).toHaveLength(0);
	});

	it("says when the console has no App", async () => {
		const gh = github([99]);
		const p = pending();
		const res = await completeInstallCallback(query(p), p, ACTOR, { ...deps(gh), loadApp: async () => null });
		expect(res.outcome).toBe("not_configured");
	});

	it("refuses a code GitHub does not accept", async () => {
		const gh = github([99]);
		const p = pending();
		const res = await completeInstallCallback(query(p, { code: "stale" }), p, ACTOR, deps(gh));
		expect(res.outcome).toBe("user_not_verified");
	});

	it("maps GitHub being down, and an installation the App cannot read", async () => {
		const p = pending();
		const down = github([99], { "GET /user/installations": { status: 503 } });
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(down))).outcome).toBe("github_unavailable");
		const revoked = github([99], { "GET /user/installations": { status: 401 } });
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(revoked))).outcome).toBe("user_not_verified");
		const otherApp = github([99], { "GET /app/installations/99": { status: 404 } });
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(otherApp))).outcome).toBe("installation_not_visible");
		const enterprise = github([99], {
			"GET /app/installations/99": {
				body: { id: 99, account: { id: 1, login: "e", type: "Enterprise" }, repository_selection: "all", permissions: {} },
			},
		});
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(enterprise))).outcome).toBe("unsupported_account");
		const appDown = github([99], { "GET /app/installations/99": { status: 500 } });
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(appDown))).outcome).toBe("github_unavailable");
		const listDown = github([99], { "GET /installation/repositories": { status: 500 } });
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(listDown))).outcome).toBe("github_unavailable");
		const tokenDown = github([99], { "POST github.com/login/oauth/access_token": { status: 500 } });
		expect((await completeInstallCallback(query(p), p, ACTOR, deps(tokenDown))).outcome).toBe("github_unavailable");
	});
});

describe("user-client", () => {
	it("sends the code with the App's client credentials, as JSON", async () => {
		const gh = github([]);
		const res = await exchangeUserCode(testApp(), "good", gh.fetch);
		expect(res).toEqual({ ok: true, value: "ghu_user" });
		expect(gh.requests[0]?.body).toEqual({ client_id: "Iv1.testclient", client_secret: "client-secret-value", code: "good" });
	});

	it("treats a malformed token answer and a network error as unavailable", async () => {
		const shape = fakeGitHub({ "POST github.com/login/oauth/access_token": { body: { nope: true } } });
		expect(await exchangeUserCode(testApp(), "c", shape.fetch)).toMatchObject({ ok: false, reason: "unavailable" });
		const thrown = await exchangeUserCode(testApp(), "c", async () => {
			throw new Error("net");
		});
		expect(thrown).toMatchObject({ ok: false, reason: "unavailable" });
		const html = await exchangeUserCode(testApp(), "c", async () => new Response("<html>", { status: 200 }));
		expect(html).toMatchObject({ ok: false, reason: "unavailable" });
	});

	it("finds an installation on a later page", async () => {
		const gh = fakeGitHub({
			"GET /user/installations": (req) =>
				req.url.searchParams.get("page") === "1"
					? { body: { installations: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) } }
					: { body: { installations: [{ id: 500 }] } },
		});
		expect(await userCanSeeInstallation(testApp(), "t", "500", gh.fetch)).toEqual({ ok: true, value: true });
		expect(await userCanSeeInstallation(testApp(), "t", "501", gh.fetch)).toEqual({ ok: true, value: false });
	});
});

describe("installReturnLocation", () => {
	it("is a relative path carrying the outcome", () => {
		expect(installReturnLocation("bound")).toBe("/dashboard?github_app=bound");
		expect(installReturnLocation("forbidden")).toBe("/dashboard?github_app=forbidden");
	});

	it("returns to where the install started, when that is an allowed return path", () => {
		expect(installReturnLocation("pending_owner", "/acme/~/connectors")).toBe("/acme/~/connectors?github_app=pending_owner");
		expect(installReturnLocation("bound", "/acme/~/new")).toBe("/acme/~/new?github_app=bound");
		expect(installReturnLocation("bound", "https://evil.example/")).toBe("/dashboard?github_app=bound");
	});

	it("reads the callback's query", () => {
		expect(readInstallCallbackQuery(new URLSearchParams("state=s&code=c&installation_id=9&setup_action=install"))).toEqual({
			state: "s",
			code: "c",
			installationId: "9",
			setupAction: "install",
		});
	});
});
