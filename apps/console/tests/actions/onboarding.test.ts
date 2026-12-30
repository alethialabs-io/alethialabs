// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the onboarding actions: the rich validation guards on
// configureOnboardingOrg, the completion flag, and the getting-started checklist derivation.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn() }));
vi.mock("@/lib/auth/onboarding", () => ({
	getPrimaryOrg: vi.fn(),
	completeOnboarding: vi.fn(),
	resolveOnboarding: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ currentActor: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
// The setup guide's facts have their own suite (tests/lib/onboarding/first-run.test.ts); here the
// action's composition is under test: whose facts, which projects, the plan's entitlement.
vi.mock("@/lib/onboarding/first-run", () => ({ readOrgSetupFacts: vi.fn() }));
vi.mock("@/lib/onboarding/viewer-setup-access", () => ({ readViewerSetupAccess: vi.fn() }));
vi.mock("@/lib/cli/project-access", () => ({ cliViewableProjectIds: vi.fn() }));
vi.mock("@/lib/cloud-providers/availability", () => ({ offeredClouds: () => ["aws", "hetzner"] }));
// The module also holds `finishOnboarding`, which calls into billing, legal and the workspace scope.
// Those have their own suites (tests/lib/auth/onboarding-finish.test.ts drives finishOnboarding);
// here they are stubbed so loading the module does not load them.
vi.mock("@/app/server/actions/billing", () => ({ startProTrial: vi.fn() }));
vi.mock("@/app/server/actions/legal", () => ({ acceptLegalDocuments: vi.fn(), declarePayer: vi.fn() }));
vi.mock("@/app/server/actions/workspace", () => ({ setActiveOrganization: vi.fn() }));
vi.mock("@/lib/billing/eligibility", () => ({
	hasAcceptedCurrentDocuments: vi.fn(),
	PaidConversionNotAllowedError: class extends Error {},
}));

import {
	configureOnboardingOrg,
	getGettingStartedState,
	markOnboardingComplete,
} from "@/app/server/actions/onboarding";
import { getOwner } from "@/lib/auth/owner";
import { completeOnboarding, getPrimaryOrg } from "@/lib/auth/onboarding";
import { currentActor } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { getServiceDb } from "@/lib/db";
import { readOrgSetupFacts } from "@/lib/onboarding/first-run";
import { readViewerSetupAccess } from "@/lib/onboarding/viewer-setup-access";

/** A drizzle-ish chain that awaits to `rows`. */
function mockDb(rows: unknown[]) {
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: () => db,
		limit: () => db,
		update: () => db,
		set: () => db,
		then: (resolve: (v: unknown) => void) => resolve(rows),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(getOwner).mockResolvedValue("user-1" as never);
	vi.mocked(getPrimaryOrg).mockResolvedValue({ id: "org-1", role: "owner" } as never);
	mockDb([]); // no slug collision by default
});

describe("configureOnboardingOrg — guards", () => {
	const ok = { name: "Acme Cloud", slug: "acme" };

	it("rejects an unauthenticated caller", async () => {
		vi.mocked(getOwner).mockResolvedValue(null as never);
		await expect(configureOnboardingOrg(ok)).rejects.toThrow(/Not authenticated/);
	});

	it("rejects when there's no primary org", async () => {
		vi.mocked(getPrimaryOrg).mockResolvedValue(null as never);
		await expect(configureOnboardingOrg(ok)).rejects.toThrow(/No organization/);
	});

	it("rejects a non-owner", async () => {
		vi.mocked(getPrimaryOrg).mockResolvedValue({ id: "org-1", role: "admin" } as never);
		await expect(configureOnboardingOrg(ok)).rejects.toThrow(/owner/);
	});

	// The four refusals a user can fix are RETURNED, never thrown: a throw out of a "use server"
	// export is redacted to a digest + HTTP 500 in a production build, so the form could never say
	// which one it was (#5415, the #4644 class). Each case below asserted `.rejects.toThrow` before.

	it("refuses a too-short name with a readable reason", async () => {
		expect(await configureOnboardingOrg({ name: "A", slug: "acme" })).toEqual({
			ok: false,
			error: expect.stringMatching(/name/),
		});
	});

	it("refuses an invalid slug with a readable reason", async () => {
		expect(await configureOnboardingOrg({ name: "Acme", slug: "Bad Slug!" })).toEqual({
			ok: false,
			error: expect.stringMatching(/lowercase/),
		});
	});

	// #5453 lets the form hold `acme-` while it is typed; the form finishes it before submitting.
	// The action must still refuse one that arrives unfinished.
	it.each(["acme-", "-acme"])("refuses the unfinished slug %j with a readable reason", async (slug) => {
		expect(await configureOnboardingOrg({ name: "Acme", slug })).toEqual({
			ok: false,
			error: expect.stringMatching(/lowercase/),
		});
	});

	// #5509: the shared org-slug rule carries its length. Before it, onboarding checked the shape
	// alone, so a 64-character slug — longer than any other path into an org slug allows — was written.
	it("refuses a slug longer than the org-slug limit, saying so rather than blaming the characters", async () => {
		expect(await configureOnboardingOrg({ name: "Acme", slug: "a".repeat(64) })).toEqual({
			ok: false,
			error: "Use at most 63 characters.",
		});
		expect(await configureOnboardingOrg({ name: "Acme", slug: "a".repeat(63) })).toEqual({
			ok: true,
			slug: "a".repeat(63),
		});
	});

	it.each(["dashboard", "docs", "DOCS", " docs "])(
		"refuses the reserved slug %j with a readable reason",
		async (slug) => {
			expect(await configureOnboardingOrg({ name: "Acme", slug })).toEqual({
				ok: false,
				error: "That slug is reserved — try another.",
			});
		},
	);

	it("refuses a slug already taken by another org with a readable reason", async () => {
		mockDb([{ id: "other-org" }]); // collision
		expect(await configureOnboardingOrg(ok)).toEqual({
			ok: false,
			error: expect.stringMatching(/taken/),
		});
	});

	it("answers 'taken' when another org takes the slug between the check and the write", async () => {
		let updating = false;
		const db: Record<string, unknown> = {};
		Object.assign(db, {
			select: () => db,
			from: () => db,
			where: () => db,
			limit: () => db,
			update: () => {
				updating = true;
				return db;
			},
			set: () => db,
			then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
				updating
					? reject(Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }))
					: resolve([]),
		});
		vi.mocked(getServiceDb).mockReturnValue(db as never);
		expect(await configureOnboardingOrg(ok)).toEqual({ ok: false, error: expect.stringMatching(/taken/) });
	});

	it("does not write the org when it refuses", async () => {
		const update = vi.fn();
		const db: Record<string, unknown> = {};
		Object.assign(db, {
			select: () => db,
			from: () => db,
			where: () => db,
			limit: () => db,
			update: (...args: unknown[]) => {
				update(...args);
				return db;
			},
			set: () => db,
			then: (resolve: (v: unknown) => void) => resolve([]),
		});
		vi.mocked(getServiceDb).mockReturnValue(db as never);
		await configureOnboardingOrg({ name: "Acme", slug: "docs" });
		expect(update).not.toHaveBeenCalled();
	});

	it("persists and returns the slug on success", async () => {
		expect(await configureOnboardingOrg(ok)).toEqual({ ok: true, slug: "acme" });
	});
});

describe("markOnboardingComplete", () => {
	it("requires authentication", async () => {
		vi.mocked(getOwner).mockResolvedValue(null as never);
		await expect(markOnboardingComplete()).rejects.toThrow(/Not authenticated/);
	});

	it("marks the user complete", async () => {
		await markOnboardingComplete();
		expect(completeOnboarding).toHaveBeenCalledWith("user-1");
	});
});

describe("getGettingStartedState", () => {
	/** The org facts the reader returns, with everything not done. */
	const FACTS = {
		cloud: "none" as const,
		cloudAccount: null,
		hasProject: false,
		hasPreviewed: false,
		hasProvisioned: false,
		focus: null,
		git: "none" as const,
		terminal: false,
		memberCount: 1,
		pendingInvites: 0,
		newestPendingInviteEmail: null,
	};

	/** What an owner may do; the guide's Δ1 sentences are about the viewer, read beside the facts. */
	const OWNER = {
		orgName: "Acme",
		role: "Owner",
		may: { connectCloud: true, connectGit: true, invite: true },
	};

	beforeEach(() => {
		vi.mocked(currentActor).mockResolvedValue({ orgId: "org-1", userId: "user-1", entitlements: undefined } as never);
		vi.mocked(cliViewableProjectIds).mockResolvedValue(["p-visible"]);
		vi.mocked(readOrgSetupFacts).mockResolvedValue(FACTS);
		vi.mocked(readViewerSetupAccess).mockResolvedValue(OWNER);
	});

	it("carries what the viewer may do, and names a pending invitation only to one who may invite", async () => {
		vi.mocked(readOrgSetupFacts).mockResolvedValue({ ...FACTS, pendingInvites: 1, newestPendingInviteEmail: "mei@acme.test" });
		const owner = await getGettingStartedState();
		expect(owner.viewer).toEqual(OWNER);
		expect(owner.pendingInviteEmail).toBe("mei@acme.test");

		const viewer = { orgName: "Acme", role: "Viewer", may: { connectCloud: false, connectGit: false, invite: false } };
		vi.mocked(readViewerSetupAccess).mockResolvedValue(viewer);
		const member = await getGettingStartedState();
		expect(member.viewer).toEqual(viewer);
		expect(member.pendingInviteEmail).toBeNull();
		expect(member.pendingInvites).toBe(1);
	});

	it("reads the addressed org's facts, naming only projects the viewer may see", async () => {
		await getGettingStartedState();
		expect(readOrgSetupFacts).toHaveBeenCalledWith(expect.anything(), "org-1", ["p-visible"]);
	});

	it("is all-false with an empty org, and community cannot invite", async () => {
		const s = await getGettingStartedState();
		expect(s).toMatchObject({ hasCloud: false, cloud: "none", hasProject: false, hasProvisioned: false, terminal: false });
		expect(s.canInvite).toBe(false);
	});

	it("hasCloud is a VERIFIED cloud only — an account still being checked does not tick it", async () => {
		vi.mocked(readOrgSetupFacts).mockResolvedValue({
			...FACTS,
			cloud: "verifying",
			cloudAccount: { provider: "aws", accountId: null },
		});
		const s = await getGettingStartedState();
		expect(s.hasCloud).toBe(false);
		expect(s.cloud).toBe("verifying");
	});

	it("passes the facts through, gates invite on the plan, and lists the clouds this deployment offers", async () => {
		vi.mocked(readOrgSetupFacts).mockResolvedValue({
			...FACTS,
			cloud: "verified",
			hasProject: true,
			hasPreviewed: true,
			hasProvisioned: true,
			git: "active",
			terminal: true,
			memberCount: 2,
		});
		vi.mocked(currentActor).mockResolvedValue({
			orgId: "org-1",
			userId: "user-1",
			entitlements: { organizations: true },
		} as never);
		const s = await getGettingStartedState();
		expect(s).toMatchObject({ hasCloud: true, hasProject: true, hasPreviewed: true, hasProvisioned: true, git: "active", terminal: true });
		expect(s.canInvite).toBe(true);
		expect(s.memberCount).toBe(2);
		expect(s.offeredClouds).toEqual(["aws", "hetzner"]);
	});
});
