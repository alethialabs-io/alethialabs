// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// scripts/backfill-onboarding-marker.ts (#8270): the one-off that gives every EXISTING org member the
// onboarding marker, so sign-in stops sending them to /onboarding. The database is an in-memory
// stand-in for the two operations the script needs. Pinned: a dry run counts and writes nothing, a
// real run sets the marker, a second run changes 0, the cutoff is respected (also when the query
// returns a user it should not have), and the `--created-before` argument parses strictly.

import { describe, expect, it } from "vitest";
import {
	backfillOnboardingMarker,
	type BackfillCandidate,
	type MarkerDb,
	parseCreatedBefore,
} from "../../../scripts/backfill-onboarding-marker";

interface FakeUser {
	id: string;
	createdAt: Date;
	marker: Date | null;
	memberships: number;
}

const CUTOFF = new Date("2026-12-01T00:00:00Z");

/** The users the fake database starts with. */
function seed(): FakeUser[] {
	return [
		// An owner from before the cutoff with no marker: the prod case.
		{ id: "00000000-0000-0000-0000-000000000001", createdAt: new Date("2026-11-22T09:00:00Z"), marker: null, memberships: 1 },
		// An invitee from before the cutoff with no marker.
		{ id: "00000000-0000-0000-0000-000000000002", createdAt: new Date("2026-10-01T00:00:00Z"), marker: null, memberships: 2 },
		// Already onboarded: never rewritten.
		{ id: "00000000-0000-0000-0000-000000000003", createdAt: new Date("2026-09-01T00:00:00Z"), marker: new Date("2026-09-02T00:00:00Z"), memberships: 1 },
		// No membership: nothing to land on, so not marked.
		{ id: "00000000-0000-0000-0000-000000000004", createdAt: new Date("2026-11-01T00:00:00Z"), marker: null, memberships: 0 },
		// A signup after the deploy: must stay in onboarding.
		{ id: "00000000-0000-0000-0000-000000000005", createdAt: new Date("2026-12-01T00:00:01Z"), marker: null, memberships: 1 },
		// Exactly at the cutoff: "before" is strict.
		{ id: "00000000-0000-0000-0000-000000000006", createdAt: CUTOFF, marker: null, memberships: 1 },
	];
}

/**
 * An in-memory {@link MarkerDb} with the query's semantics. `ignoreCutoff` makes the query return
 * users regardless of the cutoff, to prove the script's own check refuses them.
 */
function fakeDb(users: FakeUser[], ignoreCutoff = false): MarkerDb & { writes: number } {
	const db = {
		writes: 0,
		async candidates(cutoff: Date, cursor: string, limit: number): Promise<BackfillCandidate[]> {
			return users
				.filter((u) => u.id > cursor && u.marker === null && u.memberships > 0)
				.filter((u) => ignoreCutoff || u.createdAt.getTime() < cutoff.getTime())
				.sort((a, b) => a.id.localeCompare(b.id))
				.slice(0, limit)
				.map((u) => ({ id: u.id, createdAt: u.createdAt }));
		},
		async mark(userId: string, at: Date): Promise<boolean> {
			const u = users.find((x) => x.id === userId);
			if (!u || u.marker !== null) return false;
			u.marker = at;
			db.writes++;
			return true;
		},
	};
	return db;
}

/** The ids of users whose marker is set. */
function marked(users: FakeUser[]): string[] {
	return users.filter((u) => u.marker !== null).map((u) => u.id.slice(-1));
}

describe("backfillOnboardingMarker", () => {
	it("dry run counts the eligible members and writes nothing", async () => {
		const users = seed();
		const db = fakeDb(users);
		const c = await backfillOnboardingMarker(db, { createdBefore: CUTOFF, dryRun: true, batch: 500 });
		expect(c).toEqual({ scanned: 2, marked: 2, raced: 0, refused: 0 });
		expect(db.writes).toBe(0);
		expect(marked(users)).toEqual(["3"]);
	});

	it("a real run sets the marker to the user's created_at, and a second run changes 0", async () => {
		const users = seed();
		const db = fakeDb(users);
		const first = await backfillOnboardingMarker(db, { createdBefore: CUTOFF, dryRun: false, batch: 1 });
		expect(first).toEqual({ scanned: 2, marked: 2, raced: 0, refused: 0 });
		expect(marked(users)).toEqual(["1", "2", "3"]);
		expect(users[0]?.marker).toEqual(users[0]?.createdAt);
		expect(users[2]?.marker).toEqual(new Date("2026-09-02T00:00:00Z"));

		const second = await backfillOnboardingMarker(db, { createdBefore: CUTOFF, dryRun: false, batch: 1 });
		expect(second).toEqual({ scanned: 0, marked: 0, raced: 0, refused: 0 });
		expect(db.writes).toBe(2);
	});

	it("never marks a user created at or after the cutoff, even when the query returns them", async () => {
		const users = seed();
		const c = await backfillOnboardingMarker(fakeDb(users, true), {
			createdBefore: CUTOFF,
			dryRun: false,
			batch: 500,
		});
		expect(c).toEqual({ scanned: 4, marked: 2, raced: 0, refused: 2 });
		expect(marked(users)).toEqual(["1", "2", "3"]);
	});

	it("counts a user marked by someone else between the read and the write as raced", async () => {
		const users = seed();
		const db = fakeDb(users);
		const racing: MarkerDb = {
			candidates: (cutoff, cursor, limit) => db.candidates(cutoff, cursor, limit),
			mark: async (userId) => {
				const u = users.find((x) => x.id === userId);
				if (u) u.marker = new Date("2026-11-30T00:00:00Z");
				return false;
			},
		};
		const c = await backfillOnboardingMarker(racing, { createdBefore: CUTOFF, dryRun: false, batch: 500 });
		expect(c).toEqual({ scanned: 2, marked: 0, raced: 2, refused: 0 });
	});
});

describe("parseCreatedBefore", () => {
	it("reads an ISO instant", () => {
		expect(parseCreatedBefore(["node", "x", "--created-before=2026-12-01T00:00:00Z"])).toEqual(CUTOFF);
	});

	it("is null when the flag is missing, empty or not a date", () => {
		expect(parseCreatedBefore(["node", "x", "--dry-run"])).toBeNull();
		expect(parseCreatedBefore(["--created-before="])).toBeNull();
		expect(parseCreatedBefore(["--created-before=tomorrow"])).toBeNull();
	});
});
