// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `notifications.*` procedures. One file per router namespace
// (#8859); ../registry.ts composes them.

import { and, eq, inArray } from "drizzle-orm";
import { activityLastSeen } from "@/lib/db/schema";
import type { Org, TenancyFeature } from "../kit";

/**
 * The bell read mark of the CALLER U in each org, written by `seed` below at a distinct moment, so the
 * answer says which org's mark was read. W also has a mark in each org, at another moment again, so a
 * read that ignored the PERSON would answer W's.
 */
const SEEN_AT: Record<Org, Date> = {
	x: new Date("2026-12-01T10:00:00.000Z"),
	y: new Date("2026-12-02T10:00:00.000Z"),
};
const W_SEEN_AT = new Date("2026-12-03T10:00:00.000Z");

/** Whether the mark output (`{ seenAt }`) is the moment `at`. */
function markIs(out: unknown, at: Date): boolean {
	return typeof out === "object" && out !== null && "seenAt" in out && out.seenAt === at.toISOString();
}

/** The `notifications.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "notifications",
	fixtures: {
		// The bell's read mark (lib/notifications/read-mark.ts): the caller's own, in the addressed org.
		// In community every address resolves to U's personal scope, where U has no mark: neither marker.
		"notifications.mark": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: markIs(out, SEEN_AT.x), y: markIs(out, SEEN_AT.y) }),
		},
	},
	async seed({ db, orgs, users }) {
		await db.insert(activityLastSeen).values([
			{ org_id: orgs.x, user_id: users.u, surface: "notifications", seen_at: SEEN_AT.x },
			{ org_id: orgs.y, user_id: users.u, surface: "notifications", seen_at: SEEN_AT.y },
			{ org_id: orgs.x, user_id: users.w, surface: "notifications", seen_at: W_SEEN_AT },
			{ org_id: orgs.y, user_id: users.w, surface: "notifications", seen_at: W_SEEN_AT },
		]);
	},
	async cleanup({ db, orgs }) {
		await db
			.delete(activityLastSeen)
			.where(and(inArray(activityLastSeen.org_id, [orgs.x, orgs.y]), eq(activityLastSeen.surface, "notifications")));
	},
};
