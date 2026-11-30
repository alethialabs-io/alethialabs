// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for lib/auth/onboarding.ts. The only boundaries stubbed are the
// service DB (a thenable drizzle-ish chain whose terminal awaits drain a results queue) and
// the PDP/OpenFGA owner-grant mirror. The pure slug helpers (lib/routing) and the real
// drizzle schema are kept REAL so the slug-collision + handle-precedence branches exercise
// the actual logic. Asserts: idempotency short-circuit, handle precedence + slug uniqueness,
// the org/member insert payloads, the grant call, getPrimaryOrg's row mapping + null coerce,
// and the onboarding read/write branches.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn() }));

import { ensureMemberGrant } from "@/lib/authz/grants";
import {
	completeOnboarding,
	ensurePrimaryOrg,
	getPrimaryOrg,
	hasSettledMembership,
	isOnboardingComplete,
	ONBOARDING_WINDOW_MS,
	provisionPrimaryOrg,
} from "@/lib/auth/onboarding";
import { getServiceDb } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema";

/**
 * Builds a thenable drizzle-ish db: every builder method returns the chain, and each
 * `await` (the chain is thenable) shifts the next value off `results`. Records the
 * insert targets, .values() / .set() payloads, and what columns .select() was called with.
 */
function makeDb(results: unknown[]) {
	const queue = [...results];
	const calls = {
		insertTargets: [] as unknown[],
		updateTargets: [] as unknown[],
		values: [] as unknown[],
		set: [] as unknown[],
		selects: [] as unknown[],
	};
	const chain: Record<string, unknown> = {};
	Object.assign(chain, {
		select: (cols?: unknown) => {
			calls.selects.push(cols);
			return chain;
		},
		from: () => chain,
		innerJoin: () => chain,
		where: () => chain,
		orderBy: () => chain,
		limit: () => chain,
		insert: (t: unknown) => {
			calls.insertTargets.push(t);
			return chain;
		},
		update: (t: unknown) => {
			calls.updateTargets.push(t);
			return chain;
		},
		set: (v: unknown) => {
			calls.set.push(v);
			return chain;
		},
		values: (v: unknown) => {
			calls.values.push(v);
			return chain;
		},
		returning: () => chain,
		then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
			Promise.resolve(queue.shift()).then(resolve, reject),
	});
	vi.mocked(getServiceDb).mockReturnValue(chain as never);
	return calls;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(ensureMemberGrant).mockResolvedValue(undefined as never);
});

describe("provisionPrimaryOrg", () => {
	it("is a no-op when the user already has a membership", async () => {
		const calls = makeDb([[{ id: "m-1" }]]); // existingMember non-empty
		await provisionPrimaryOrg({ id: "u-1", email: "bob@x.com", username: "bob" });

		expect(calls.insertTargets).toHaveLength(0);
		expect(ensureMemberGrant).not.toHaveBeenCalled();
	});

	it("provisions an org named after the username, owner member, and owner grant", async () => {
		const calls = makeDb([
			[], // existingMember: none
			[], // taken slugs: none
			[{ id: "org-1" }], // organization insert returning
			undefined, // member insert (void)
		]);

		await provisionPrimaryOrg({ id: "u-1", email: "bob@x.com", username: "bob" });

		// org insert first, then member insert, both against the real schema tables.
		expect(calls.insertTargets[0]).toBe(organization);
		expect(calls.insertTargets[1]).toBe(member);
		expect(calls.values[0]).toEqual({ name: "bob's Org", slug: "bob" });
		expect(calls.values[1]).toEqual({
			organizationId: "org-1",
			userId: "u-1",
			role: "owner",
			status: "active",
		});
		expect(ensureMemberGrant).toHaveBeenCalledWith("org-1", "u-1", "owner");
	});

	it("disambiguates the slug against already-taken org slugs (pickFreeSlug)", async () => {
		const calls = makeDb([
			[], // no existing membership
			[{ slug: "bob" }], // "bob" already taken
			[{ id: "org-2" }],
			undefined,
		]);

		await provisionPrimaryOrg({ id: "u-2", email: "x@x.com", username: "bob" });

		expect(calls.values[0]).toEqual({ name: "bob's Org", slug: "bob-2" });
	});

	it("avoids reserved slugs (e.g. docs) via RESERVED_SLUGS", async () => {
		const calls = makeDb([[], [], [{ id: "org-3" }], undefined]);
		await provisionPrimaryOrg({ id: "u-3", email: "x@x.com", username: "docs" });
		expect(calls.values[0]).toEqual({ name: "docs's Org", slug: "docs-2" });
	});

	it("falls back to display name, then email local-part, then 'user' for the handle", async () => {
		// name only
		let calls = makeDb([[], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "x@x.com", name: "Ada Lovelace" });
		expect(calls.values[0]).toEqual({ name: "Ada Lovelace's Org", slug: "ada-lovelace" });

		// email local-part only
		calls = makeDb([[], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "carol@x.com" });
		expect(calls.values[0]).toEqual({ name: "carol's Org", slug: "carol" });

		// nothing usable → "user"
		calls = makeDb([[], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "@x.com" });
		expect(calls.values[0]).toEqual({ name: "user's Org", slug: "user" });
	});

	it("bails (no member insert, no grant) when the org insert returns nothing", async () => {
		const calls = makeDb([
			[], // no membership
			[], // no taken slugs
			[], // org insert returning [] → undefined org
		]);

		await provisionPrimaryOrg({ id: "u-4", email: "x@x.com", username: "bob" });

		expect(calls.insertTargets).toEqual([organization]); // only the org insert attempted
		expect(calls.values).toHaveLength(1);
		expect(ensureMemberGrant).not.toHaveBeenCalled();
	});
});

describe("getPrimaryOrg", () => {
	it("maps the joined row into the PrimaryOrg shape", async () => {
		makeDb([
			[
				{
					id: "org-1",
					name: "Bob's Org",
					slug: "bob",
					logo: "logo.png",
					role: "owner",
				},
			],
		]);

		const r = await getPrimaryOrg("u-1");
		expect(r).toEqual({
			id: "org-1",
			name: "Bob's Org",
			slug: "bob",
			logo: "logo.png",
			role: "owner",
		});
	});

	it("coerces a null slug to an empty string", async () => {
		makeDb([[{ id: "o", name: "n", slug: null, logo: null, role: "member" }]]);
		const r = await getPrimaryOrg("u-1");
		expect(r?.slug).toBe("");
		expect(r?.logo).toBeNull();
	});

	it("returns null when the user has no membership", async () => {
		makeDb([[]]);
		expect(await getPrimaryOrg("nobody")).toBeNull();
	});
});

describe("isOnboardingComplete", () => {
	const NOW = new Date("2026-11-30T12:00:00Z");
	const SIGNED_UP_JUST_NOW = new Date("2026-11-30T11:58:00Z");
	const SIGNED_UP_LAST_WEEK = new Date("2026-11-22T09:00:00Z");

	it("is true when onboarding_completed_at is set, without reading memberships", async () => {
		const calls = makeDb([[{ at: new Date("2026-01-01T00:00:00Z"), createdAt: SIGNED_UP_LAST_WEEK }]]);
		expect(await isOnboardingComplete("u-1", NOW)).toBe(true);
		expect(calls.selects).toHaveLength(1);
		expect(calls.updateTargets).toEqual([]);
	});

	it("is false for a brand-new signup who holds only the org signup provisioned", async () => {
		const calls = makeDb([[{ at: null, createdAt: SIGNED_UP_JUST_NOW }], [{ role: "owner" }]]);
		expect(await isOnboardingComplete("u-1", NOW)).toBe(false);
		expect(calls.updateTargets).toEqual([]);
	});

	it("is false for a user with no membership at all, however old (/onboarding repairs the org)", async () => {
		makeDb([[{ at: null, createdAt: SIGNED_UP_LAST_WEEK }], []]);
		expect(await isOnboardingComplete("u-1", NOW)).toBe(false);
	});

	it("is true for a returning owner with no marker (#8270), and writes the marker once", async () => {
		const calls = makeDb([[{ at: null, createdAt: SIGNED_UP_LAST_WEEK }], [{ role: "owner" }], undefined]);
		expect(await isOnboardingComplete("u-1", NOW)).toBe(true);
		expect(calls.updateTargets).toEqual([user]);
		expect(calls.set).toEqual([{ onboardingCompletedAt: NOW }]);
	});

	it("is true for an invitee who just signed up and holds a second membership", async () => {
		const calls = makeDb([
			[{ at: null, createdAt: SIGNED_UP_JUST_NOW }],
			[{ role: "owner" }, { role: "member" }],
			undefined,
		]);
		expect(await isOnboardingComplete("u-1", NOW)).toBe(true);
		expect(calls.updateTargets).toEqual([user]);
	});

	it("is true for a member whose only membership is not an owner's", async () => {
		makeDb([[{ at: null, createdAt: SIGNED_UP_JUST_NOW }], [{ role: "member" }], undefined]);
		expect(await isOnboardingComplete("u-1", NOW)).toBe(true);
	});

	it("still answers true when the marker backfill fails", async () => {
		const calls = makeDb([[{ at: null, createdAt: SIGNED_UP_LAST_WEEK }], [{ role: "owner" }]]);
		const chain = vi.mocked(getServiceDb)();
		let reads = 0;
		Object.assign(chain, {
			then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
				reads += 1;
				if (reads === 3) return Promise.reject(new Error("db down")).then(resolve, reject);
				return Promise.resolve(
					reads === 1 ? [{ at: null, createdAt: SIGNED_UP_LAST_WEEK }] : [{ role: "owner" }],
				).then(resolve, reject);
			},
		});
		expect(await isOnboardingComplete("u-1", NOW)).toBe(true);
		expect(calls.updateTargets).toEqual([user]);
	});

	it("is false when the user row is missing", async () => {
		makeDb([[]]);
		expect(await isOnboardingComplete("ghost", NOW)).toBe(false);
	});
});

describe("hasSettledMembership", () => {
	const NOW = new Date("2026-11-30T12:00:00Z");

	it("is false with no membership", () => {
		expect(hasSettledMembership([], new Date("2020-01-01T00:00:00Z"), NOW)).toBe(false);
	});

	it("draws the line at the onboarding window for a sole owner", () => {
		const inside = new Date(NOW.getTime() - ONBOARDING_WINDOW_MS);
		const outside = new Date(NOW.getTime() - ONBOARDING_WINDOW_MS - 1);
		expect(hasSettledMembership([{ role: "owner" }], inside, NOW)).toBe(false);
		expect(hasSettledMembership([{ role: "owner" }], outside, NOW)).toBe(true);
	});
});

describe("completeOnboarding", () => {
	it("updates the user row, setting onboarding_completed_at to a Date", async () => {
		const calls = makeDb([undefined]);
		await completeOnboarding("u-1");

		expect(calls.updateTargets).toEqual([user]);
		expect(calls.set).toHaveLength(1);
		const payload = calls.set[0] as { onboardingCompletedAt: unknown };
		expect(payload.onboardingCompletedAt).toBeInstanceOf(Date);
	});
});

/**
 * The /dashboard <-> /onboarding loop.
 *
 * Org provisioning runs from the `user.create.after` hook, where a failure is logged
 * and swallowed so it cannot abort account creation. That leaves a user with no
 * `member` row and a NULL `onboarding_completed_at` — a pair that /dashboard answers
 * by routing to /onboarding and that /onboarding used to answer by routing back. The
 * user was signed in and bounced between the two forever, never reaching the app.
 *
 * `ensurePrimaryOrg` is the break: the read side REPAIRS instead of redirecting, and
 * reports failure as null so the page can dead-end readably rather than bounce. These
 * assert all three branches, including that the happy path stays write-free.
 */
describe("ensurePrimaryOrg (the /dashboard <-> /onboarding loop)", () => {
	it("returns the existing org and writes nothing", async () => {
		const calls = makeDb([
			[{ id: "org-1", name: "Bob's Org", slug: "bob", logo: null, role: "owner" }],
		]);

		const r = await ensurePrimaryOrg("u-1");

		expect(r?.slug).toBe("bob");
		// The repair path must not cost a write on every /onboarding render.
		expect(calls.insertTargets).toHaveLength(0);
		expect(ensureMemberGrant).not.toHaveBeenCalled();
	});

	it("provisions the missing org and returns it, rather than redirecting", async () => {
		const calls = makeDb([
			[], // getPrimaryOrg: none -> this is the wedged user
			[{ email: "bob@x.com", name: null, username: "bob" }], // user row
			[], // provisionPrimaryOrg: existingMember none
			[], // taken slugs
			[{ id: "org-1" }], // organization insert returning
			undefined, // member insert
			[{ id: "org-1", name: "bob's Org", slug: "bob", logo: null, role: "owner" }],
		]);

		const r = await ensurePrimaryOrg("u-1");

		expect(r?.slug).toBe("bob");
		expect(calls.insertTargets[0]).toBe(organization);
		expect(calls.insertTargets[1]).toBe(member);
		expect(ensureMemberGrant).toHaveBeenCalledWith("org-1", "u-1", "owner");
	});

	it("returns null when the repair itself fails, so the caller can dead-end", async () => {
		makeDb([
			[], // getPrimaryOrg: none
			[{ email: "bob@x.com", name: null, username: "bob" }], // user row
			[], // existingMember none
			[], // taken slugs
			[{ id: "org-1" }], // organization insert
			undefined, // member insert
		]);
		// The PDP mirror is down — provisionPrimaryOrg rejects.
		vi.mocked(ensureMemberGrant).mockRejectedValueOnce(new Error("fga down"));

		await expect(ensurePrimaryOrg("u-1")).resolves.toBeNull();
	});

	it("returns null when the session has no user row to provision against", async () => {
		const calls = makeDb([
			[], // getPrimaryOrg: none
			[], // user row: gone
		]);

		await expect(ensurePrimaryOrg("u-1")).resolves.toBeNull();
		expect(calls.insertTargets).toHaveLength(0);
	});
});
