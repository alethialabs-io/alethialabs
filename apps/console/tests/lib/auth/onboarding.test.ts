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

	it("provisions an org named after the person, owner member, and owner grant", async () => {
		const calls = makeDb([
			[], // existingMember: none
			[], // no invitation waiting for the address
			[], // taken slugs: none
			[{ id: "org-1" }], // organization insert returning
			undefined, // member insert (void)
		]);

		await provisionPrimaryOrg({ id: "u-1", email: "bob@gmail.com", username: "bob" });

		// org insert first, then member insert, both against the real schema tables.
		expect(calls.insertTargets[0]).toBe(organization);
		expect(calls.insertTargets[1]).toBe(member);
		expect(calls.values[0]).toEqual({ name: "bob", slug: "bob" });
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
			[], // no invitation waiting
			[{ slug: "bob" }], // "bob" already taken
			[{ id: "org-2" }],
			undefined,
		]);

		await provisionPrimaryOrg({ id: "u-2", email: "x@gmail.com", username: "bob" });

		expect(calls.values[0]).toEqual({ name: "bob", slug: "bob-2" });
	});

	it("avoids reserved slugs (e.g. docs) via RESERVED_SLUGS", async () => {
		const calls = makeDb([[], [], [], [{ id: "org-3" }], undefined]);
		await provisionPrimaryOrg({ id: "u-3", email: "x@gmail.com", username: "docs" });
		expect(calls.values[0]).toEqual({ name: "docs", slug: "docs-2" });
	});

	it("for a personal address, falls back to display name, then email local-part, then 'user'", async () => {
		// name only
		let calls = makeDb([[], [], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "x@gmail.com", name: "Ada Lovelace" });
		expect(calls.values[0]).toEqual({ name: "Ada Lovelace", slug: "ada-lovelace" });

		// email local-part only
		calls = makeDb([[], [], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "carol@gmail.com" });
		expect(calls.values[0]).toEqual({ name: "carol", slug: "carol" });

		// nothing usable → "user"
		calls = makeDb([[], [], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "@gmail.com" });
		expect(calls.values[0]).toEqual({ name: "user", slug: "user" });
	});

	// Founder ruling 2026-12-29 (F3): a company address names the company; the onboarding form asks
	// for the name once, with this prefilled.
	it("names the company for a company address, and the person when an invitation waits for them", async () => {
		let calls = makeDb([[], [], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "dana@acme.io", name: "Dana Okoye" });
		expect(calls.values[0]).toEqual({ name: "Acme", slug: "acme" });

		calls = makeDb([[], [{ id: "inv-1" }], [], [{ id: "o" }], undefined]);
		await provisionPrimaryOrg({ id: "u", email: "mei@acme.io", name: "Mei Lin" });
		expect(calls.values[0]).toEqual({ name: "Mei Lin", slug: "mei-lin" });
	});

	it("bails (no member insert, no grant) when the org insert returns nothing", async () => {
		const calls = makeDb([
			[], // no membership
			[], // no invitation waiting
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
	it("is true when onboarding_completed_at is set, without reading memberships", async () => {
		const calls = makeDb([[{ at: new Date("2026-01-01T00:00:00Z") }]]);
		expect(await isOnboardingComplete("u-1")).toBe(true);
		expect(calls.selects).toHaveLength(1);
		expect(calls.updateTargets).toEqual([]);
	});

	it("is false for a signup who holds only the org signup provisioned", async () => {
		const calls = makeDb([[{ at: null }], [{ role: "owner" }]]);
		expect(await isOnboardingComplete("u-1")).toBe(false);
		expect(calls.updateTargets).toEqual([]);
	});

	it("is false for a user with no membership at all (/onboarding repairs the org)", async () => {
		makeDb([[{ at: null }], []]);
		expect(await isOnboardingComplete("u-1")).toBe(false);
	});

	it("is true for an invitee holding a second membership (#8270), and writes the marker once", async () => {
		const calls = makeDb([[{ at: null }], [{ role: "owner" }, { role: "member" }], undefined]);
		expect(await isOnboardingComplete("u-1")).toBe(true);
		expect(calls.updateTargets).toEqual([user]);
		const payload = calls.set[0] as { onboardingCompletedAt: unknown };
		expect(payload.onboardingCompletedAt).toBeInstanceOf(Date);
	});

	it("is true for a member whose only membership is not an owner's", async () => {
		makeDb([[{ at: null }], [{ role: "member" }], undefined]);
		expect(await isOnboardingComplete("u-1")).toBe(true);
	});

	it("still answers true when the marker backfill fails", async () => {
		const calls = makeDb([]);
		const chain = vi.mocked(getServiceDb)();
		const answers: unknown[] = [[{ at: null }], [{ role: "owner" }, { role: "admin" }]];
		Object.assign(chain, {
			then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
				answers.length > 0
					? Promise.resolve(answers.shift()).then(resolve, reject)
					: Promise.reject(new Error("db down")).then(resolve, reject),
		});
		expect(await isOnboardingComplete("u-1")).toBe(true);
		expect(calls.updateTargets).toEqual([user]);
	});

	it("is false when the user row is missing", async () => {
		makeDb([[]]);
		expect(await isOnboardingComplete("ghost")).toBe(false);
	});
});

describe("hasSettledMembership", () => {
	it("is false with no membership, and for the sole owner membership signup provisions", () => {
		expect(hasSettledMembership([])).toBe(false);
		expect(hasSettledMembership([{ role: "owner" }])).toBe(false);
	});

	it("is true for a second membership or a non-owner one", () => {
		expect(hasSettledMembership([{ role: "owner" }, { role: "owner" }])).toBe(true);
		expect(hasSettledMembership([{ role: "member" }])).toBe(true);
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
			[], // no invitation waiting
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
			[], // no invitation waiting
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
