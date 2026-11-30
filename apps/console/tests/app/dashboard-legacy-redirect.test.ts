// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `/dashboard` is where sign-in lands. It used to send every user without the onboarding marker to
// /onboarding, so an org member whose marker was never written (an invitee, a staff-provisioned org,
// an account that reached its org from `/`) was offered "Create your organization" again (#8270).
// The real `isOnboardingComplete` runs here against a queued DB, so this pins the gate and the
// decision together: a member lands on their org, a brand-new signup still goes through onboarding.
// A member who predates the fix and holds only their own org was given the marker by
// scripts/backfill-onboarding-marker.ts, which is the last case below.

import { beforeEach, describe, expect, it, vi } from "vitest";

const redirect = vi.fn((to: string) => {
	throw new Error(`NEXT_REDIRECT ${to}`);
});

vi.mock("next/navigation", () => ({ redirect: (to: string) => redirect(to) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn() }));
vi.mock("@/app/server/actions/resolve", () => ({ getActiveOrgSlug: vi.fn() }));

import DashboardLegacyRedirect from "@/app/(private)/dashboard/[[...rest]]/page";
import { getActiveOrgSlug } from "@/app/server/actions/resolve";
import { getOwner } from "@/lib/auth/owner";
import { getServiceDb } from "@/lib/db";

/** A drizzle-ish db whose every awaited query takes the next answer off `answers`. */
function queueDb(answers: unknown[]): { writes: unknown[] } {
	const queue = [...answers];
	const writes: unknown[] = [];
	const chain: Record<string, unknown> = {};
	Object.assign(chain, {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: () => chain,
		update: () => chain,
		set: (v: unknown) => {
			writes.push(v);
			return chain;
		},
		then: (resolve: (v: unknown) => void) => resolve(queue.shift()),
	});
	vi.mocked(getServiceDb).mockReturnValue(chain as never);
	return { writes };
}

/** Opens `/dashboard/<rest>` and returns where it redirected. */
async function open(rest?: string[]): Promise<string> {
	try {
		await DashboardLegacyRedirect({
			params: Promise.resolve({ rest }),
			searchParams: Promise.resolve({}),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : "";
		if (message.startsWith("NEXT_REDIRECT ")) return message.slice("NEXT_REDIRECT ".length);
		throw err;
	}
	throw new Error("the page rendered instead of redirecting");
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(getOwner).mockResolvedValue("user-1");
	vi.mocked(getActiveOrgSlug).mockResolvedValue("acme");
});

describe("/dashboard after sign-in", () => {
	it("lands an invitee without the marker on their org, and writes the marker", async () => {
		const db = queueDb([[{ at: null }], [{ role: "owner" }, { role: "member" }], undefined]);
		expect(await open(["projects"])).toBe("/acme/~/projects");
		expect(db.writes).toHaveLength(1);
	});

	it("still sends a brand-new signup through onboarding", async () => {
		const db = queueDb([[{ at: null }], [{ role: "owner" }]]);
		expect(await open()).toBe("/onboarding");
		expect(db.writes).toEqual([]);
		expect(getActiveOrgSlug).not.toHaveBeenCalled();
	});

	it("sends a user with no org to onboarding, which provisions one", async () => {
		queueDb([[{ at: null }], []]);
		expect(await open()).toBe("/onboarding");
	});

	it("lands a member with the marker (set at onboarding or by the backfill) on their org", async () => {
		queueDb([[{ at: new Date("2026-06-01T00:00:00Z") }]]);
		expect(await open()).toBe("/acme");
	});
});
