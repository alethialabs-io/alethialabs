// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6872: the two scan ceilings of the abuse table. The daily count is Hobby-only and counts the
// org's ANALYZE_REPO jobs since 00:00 UTC; the size ceiling reads the host's reported size and
// refuses past `repository_size_mb`, stating both numbers. Both read their number from the table, so
// an operator override moves the refusal.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ plan: "community", used: 0, throws: false }));

vi.mock("@/lib/billing/queries", () => ({ getOrgBilling: vi.fn(async () => ({ plan: state.plan })) }));
vi.mock("@/lib/abuse/platform-alert", () => ({
	COST_GUARD_FAILED_OPEN_EVENT: "system.platform.cost_guard_failed_open",
	raisePlatformAbuseAlert: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		const chain = {
			select: () => chain,
			from: () => chain,
			where: async () => {
				if (state.throws) throw new Error("db down");
				return [{ c: state.used }];
			},
		};
		return chain;
	},
}));
const getValidProviderToken = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock("@/app/server/actions/identities", () => ({ getValidProviderToken }));
// The org's GitHub App installation token for a repository it lists (#8231); none by default.
const githubReadTokenForOrg = vi.hoisted(() =>
	vi.fn(async (): Promise<{ kind: "token"; token: string } | { kind: "not_installed" }> => ({ kind: "not_installed" })),
);
vi.mock("@/lib/git/runtime-token", () => ({ githubReadTokenForOrg }));

const { raisePlatformAbuseAlert } = await import("@/lib/abuse/platform-alert");
const { UsageLimitError } = await import("@/lib/billing/usage-guard");
const {
	assertRepositorySizeAllowed,
	assertScanQuotaAllowed,
	readScanAllowance,
	repositorySizeMb,
	RepositoryTooLargeError,
	utcDayStart,
} = await import("@/lib/scanner/scan-limits");

beforeEach(() => {
	state.plan = "community";
	state.used = 0;
	state.throws = false;
	vi.mocked(raisePlatformAbuseAlert).mockClear();
	getValidProviderToken.mockClear();
	githubReadTokenForOrg.mockClear();
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("assertScanQuotaAllowed", () => {
	it("admits a Hobby org under its daily scans and refuses it at the ceiling", async () => {
		state.used = 19;
		await expect(assertScanQuotaAllowed("org-1")).resolves.toBeUndefined();
		state.used = 20;
		await expect(assertScanQuotaAllowed("org-1")).rejects.toBeInstanceOf(UsageLimitError);
	});

	it("reads the ceiling from the abuse table's override", async () => {
		vi.stubEnv("ALETHIA_SCANS_PER_ORG_DAILY", "3");
		state.used = 3;
		await expect(assertScanQuotaAllowed("org-1")).rejects.toThrow("3 repository scans per day");
	});

	it("does not count a paid org", async () => {
		state.plan = "pro";
		state.used = 10_000;
		await expect(assertScanQuotaAllowed("org-1")).resolves.toBeUndefined();
	});

	it("admits the scan and raises the fail-open alert when the count cannot be read", async () => {
		state.throws = true;
		await expect(assertScanQuotaAllowed("org-1")).resolves.toBeUndefined();
		expect(raisePlatformAbuseAlert).toHaveBeenCalledWith(expect.objectContaining({ subject: "scans_per_org_daily" }));
	});

	it("counts from 00:00 UTC", () => {
		expect(utcDayStart(new Date("2026-11-29T23:59:00+05:00")).toISOString()).toBe("2026-11-29T00:00:00.000Z");
	});
});

describe("readScanAllowance", () => {
	it("says how many scans a Hobby org has left today, never fewer than none", async () => {
		vi.stubEnv("ALETHIA_SCANS_PER_ORG_DAILY", "3");
		state.used = 1;
		await expect(readScanAllowance("org-1")).resolves.toEqual({ left: 2, cap: 3 });
		state.used = 5;
		await expect(readScanAllowance("org-1")).resolves.toEqual({ left: 0, cap: 3 });
	});

	it("says nothing for a paid org, or when the count cannot be read", async () => {
		state.plan = "pro";
		await expect(readScanAllowance("org-1")).resolves.toBeNull();
		state.plan = "community";
		state.throws = true;
		await expect(readScanAllowance("org-1")).resolves.toBeNull();
		expect(raisePlatformAbuseAlert).not.toHaveBeenCalled();
	});
});

describe("assertRepositorySizeAllowed", () => {
	it("refuses a repository over the ceiling with both sizes, and admits one at it", async () => {
		await expect(assertRepositorySizeAllowed("https://github.com/a/b", "org-1", async () => 501)).rejects.toThrow(
			new RepositoryTooLargeError(501, 500).message,
		);
		await expect(assertRepositorySizeAllowed("https://github.com/a/b", "org-1", async () => 500)).resolves.toBeUndefined();
	});

	it("admits a repository whose host reports no size", async () => {
		await expect(assertRepositorySizeAllowed("https://git.example.com/a/b", "org-1", async () => null)).resolves.toBeUndefined();
	});
});

describe("repositorySizeMb", () => {
	it("reads GitHub's size, which is in KiB", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ size: 2048 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		expect(await repositorySizeMb("https://github.com/acme/api.git", "org-1")).toBe(2);
		expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/acme/api", expect.anything());
	});

	it("asks GitHub with the org's installation token, never the person's OAuth token (#8231)", async () => {
		getValidProviderToken.mockResolvedValue("CANARY-oauth");
		githubReadTokenForOrg.mockResolvedValueOnce({ kind: "token", token: "inst-token" });
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ size: 1024 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		expect(await repositorySizeMb("https://github.com/acme/api", "org-1")).toBe(1);
		expect(githubReadTokenForOrg).toHaveBeenCalledWith("org-1", "https://github.com/acme/api");
		expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/acme/api", {
			headers: { Accept: "application/json", Authorization: "Bearer inst-token" },
			signal: expect.anything(),
		});
		expect(getValidProviderToken).not.toHaveBeenCalledWith("github");
	});

	it("asks GitHub with no token when no installation lists the repository, even with an OAuth link", async () => {
		getValidProviderToken.mockResolvedValue("CANARY-oauth");
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ size: 1024 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		expect(await repositorySizeMb("https://github.com/acme/api", "org-1")).toBe(1);
		expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/acme/api", {
			headers: { Accept: "application/json" },
			signal: expect.anything(),
		});
		expect(getValidProviderToken).not.toHaveBeenCalled();
	});

	it("is null for another host, and when the host does not answer", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
		expect(await repositorySizeMb("https://git.example.com/acme/api", "org-1")).toBeNull();
		expect(await repositorySizeMb("https://github.com/acme/api", "org-1")).toBeNull();
	});
});
