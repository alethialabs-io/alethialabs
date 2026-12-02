// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The two GitHub App install routes (app/api/git/github/{install,callback}/route.ts): the HTTP half.
// What the callback decides is tested in tests/lib/git/github-app/install-callback.test.ts; this file
// holds the route to its edges — who is let in, what cookie is set and cleared, where the person
// lands, and that a bind is recorded only when it happened.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import {
	decodePendingInstall,
	encodePendingInstall,
	INSTALL_STATE_COOKIE,
	newPendingInstall,
} from "@/lib/git/github-app/install-state";

const ACTOR = { userId: "u-1", orgId: "org-1" };
const INSTALL = "https://console.test/api/git/github/install";

const m = vi.hoisted(() => {
	const mocks: {
		authorizeQuiet: ReturnType<typeof vi.fn>;
		authorizeDeferred: ReturnType<typeof vi.fn>;
		recordAllowed: ReturnType<typeof vi.fn>;
		loadAppCredentials: ReturnType<typeof vi.fn>;
		completeInstallCallback: ReturnType<typeof vi.fn>;
		cookie: string | undefined;
	} = {
		authorizeQuiet: vi.fn(),
		authorizeDeferred: vi.fn(),
		recordAllowed: vi.fn(),
		loadAppCredentials: vi.fn(),
		completeInstallCallback: vi.fn(),
		cookie: undefined,
	};
	return mocks;
});

vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: m.authorizeQuiet, authorizeDeferred: m.authorizeDeferred }));
vi.mock("@/lib/authz/activity", () => ({ recordAllowed: m.recordAllowed }));
vi.mock("next/headers", () => ({
	cookies: async () => ({ get: (name: string) => (name === "alethia_github_install" && m.cookie ? { value: m.cookie } : undefined) }),
}));
vi.mock("@/lib/git/github-app/credentials", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/credentials")>()),
	loadAppCredentials: m.loadAppCredentials,
}));
vi.mock("@/lib/git/github-app/install-callback", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/install-callback")>()),
	completeInstallCallback: m.completeInstallCallback,
}));

beforeEach(() => {
	vi.clearAllMocks();
	m.cookie = undefined;
	m.authorizeQuiet.mockResolvedValue(ACTOR);
	m.authorizeDeferred.mockResolvedValue(ACTOR);
	m.loadAppCredentials.mockResolvedValue({ webHost: "github.com", slug: "alethia-test" });
});

describe("GET /api/git/github/install", () => {
	it("sends the person to the App's install page with a state it also keeps in a cookie", async () => {
		const { GET } = await import("@/app/api/git/github/install/route");
		const res = await GET(new Request(INSTALL));
		expect(res.status).toBe(303);
		const location = new URL(res.headers.get("location") ?? "");
		expect(location.origin + location.pathname).toBe("https://github.com/apps/alethia-test/installations/new");
		const cookie = res.cookies.get(INSTALL_STATE_COOKIE);
		const pending = decodePendingInstall(cookie?.value);
		expect(pending?.state).toBe(location.searchParams.get("state"));
		expect(pending?.orgId).toBe("org-1");
		expect(cookie?.httpOnly).toBe(true);
		expect(cookie?.path).toBe("/api/git/github");
		expect(m.authorizeQuiet).toHaveBeenCalledWith("manage_connectors", { type: "connector" });
		expect(pending?.returnTo).toBeNull();
	});

	it("keeps an allowed return_to in the cookie and drops anything else", async () => {
		const { GET } = await import("@/app/api/git/github/install/route");
		const kept = await GET(new Request(`${INSTALL}?return_to=${encodeURIComponent("/acme/~/connectors")}`));
		expect(decodePendingInstall(kept.cookies.get(INSTALL_STATE_COOKIE)?.value)?.returnTo).toBe("/acme/~/connectors");
		for (const bad of ["https://evil.example/acme/~/connectors", "//evil.example", "/acme/~/settings", "/acme/~/new?x=1"]) {
			const res = await GET(new Request(`${INSTALL}?return_to=${encodeURIComponent(bad)}`));
			expect(decodePendingInstall(res.cookies.get(INSTALL_STATE_COOKIE)?.value)?.returnTo).toBeNull();
		}
	});

	it("returns a refusal to an allowed return_to", async () => {
		m.authorizeQuiet.mockRejectedValue(new ForbiddenError("manage_connectors", { type: "connector" }, "no"));
		const { GET } = await import("@/app/api/git/github/install/route");
		const res = await GET(new Request(`${INSTALL}?return_to=${encodeURIComponent("/acme/~/new")}`));
		expect(res.headers.get("location")).toBe("/acme/~/new?github_app=forbidden");
	});

	it("sends a person who may not manage connectors back with forbidden, and sets no cookie", async () => {
		m.authorizeQuiet.mockRejectedValue(new ForbiddenError("manage_connectors", { type: "connector" }, "no"));
		const { GET } = await import("@/app/api/git/github/install/route");
		const res = await GET(new Request(INSTALL));
		expect(res.headers.get("location")).toBe("/dashboard?github_app=forbidden");
		expect(res.cookies.get(INSTALL_STATE_COOKIE)).toBeUndefined();
	});

	it("sends a signed-out person to sign in, and says when there is no App", async () => {
		const { GET } = await import("@/app/api/git/github/install/route");
		m.authorizeQuiet.mockRejectedValueOnce(new UnauthorizedError());
		expect((await GET(new Request(INSTALL))).headers.get("location")).toBe("/login");
		m.loadAppCredentials.mockResolvedValueOnce(null);
		expect((await GET(new Request(INSTALL))).headers.get("location")).toBe("/dashboard?github_app=not_configured");
	});
});

describe("GET /api/git/github/callback", () => {
	const url = "https://console.test/api/git/github/callback?state=s&code=c&installation_id=99&setup_action=install";

	it("records the bind, clears the cookie and lands on the outcome", async () => {
		m.completeInstallCallback.mockResolvedValue({ outcome: "bound", gitInstallationId: "gi-1" });
		const { GET } = await import("@/app/api/git/github/callback/route");
		const res = await GET(new Request(url));
		expect(res.headers.get("location")).toBe("/dashboard?github_app=bound");
		expect(res.cookies.get(INSTALL_STATE_COOKIE)?.value).toBe("");
		expect(m.recordAllowed).toHaveBeenCalledWith(
			ACTOR,
			"manage_connectors",
			{ type: "connector", id: "gi-1" },
			{ recordAs: "bind_github_installation" },
		);
		const [query] = m.completeInstallCallback.mock.calls[0] ?? [];
		expect(query).toEqual({ state: "s", code: "c", installationId: "99", setupAction: "install" });
	});

	it("records nothing for a refusal, and still clears the cookie", async () => {
		m.completeInstallCallback.mockResolvedValue({ outcome: "installation_not_visible" });
		const { GET } = await import("@/app/api/git/github/callback/route");
		const res = await GET(new Request(url));
		expect(res.headers.get("location")).toBe("/dashboard?github_app=installation_not_visible");
		expect(res.cookies.get(INSTALL_STATE_COOKIE)?.value).toBe("");
		expect(m.recordAllowed).not.toHaveBeenCalled();
	});

	it("returns to where the install started", async () => {
		m.cookie = encodePendingInstall(newPendingInstall(ACTOR, new Date(), "/acme/~/connectors"));
		m.completeInstallCallback.mockResolvedValue({ outcome: "pending_owner" });
		const { GET } = await import("@/app/api/git/github/callback/route");
		const res = await GET(new Request(url));
		expect(res.headers.get("location")).toBe("/acme/~/connectors?github_app=pending_owner");
	});

	it("binds nothing for a person who may not manage connectors", async () => {
		m.authorizeDeferred.mockRejectedValue(new ForbiddenError("manage_connectors", { type: "connector" }, "no"));
		const { GET } = await import("@/app/api/git/github/callback/route");
		const res = await GET(new Request(url));
		expect(res.headers.get("location")).toBe("/dashboard?github_app=forbidden");
		expect(m.completeInstallCallback).not.toHaveBeenCalled();
	});
});
