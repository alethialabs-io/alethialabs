// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the shared team-roster write path (#8316), against real Postgres. The console's
// manage-team dialog and `alethia teams members add|remove` both call it, so the checks it repeats
// from the organization plugin, the rows it writes and the tuple it mirrors are the whole of what
// either surface does. The members, teams and memberships are real rows; the tuple writer is a
// recording fake, because which calls it receives — and that it receives none on a refusal — is the
// property under test.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	addTeamMembership,
	listTeamMembership,
	removeTeamMembership,
	teamMembershipKey,
	type TeamRosterSync,
} from "@/lib/authz/team-membership";
import { getServiceDb } from "@/lib/db";
import { member, organization, team, teamMember, user } from "@/lib/db/schema";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const ADMIN = randomUUID();
const OPERATOR = randomUUID();
const SUSPENDED_ADMIN = randomUUID();
const ACTIVE = randomUUID();
const SUSPENDED = randomUUID();
const OUTSIDER = randomUUID();
const TEAM = randomUUID();
const OTHER_TEAM = randomUUID();
const USERS = [ADMIN, OPERATOR, SUSPENDED_ADMIN, ACTIVE, SUSPENDED, OUTSIDER];

/** A tuple writer that records each call it receives, in order. */
function recordingSync(): { sync: TeamRosterSync; calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		sync: {
			async syncTeamMember(teamId, userId) {
				calls.push(`add ${teamId} ${userId}`);
			},
			async removeTeamMember(teamId, userId) {
				calls.push(`remove ${teamId} ${userId}`);
			},
		},
	};
}

/** The user ids on team `teamId`, sorted. */
async function rosterOf(teamId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ userId: teamMember.userId })
		.from(teamMember)
		.where(eq(teamMember.teamId, teamId));
	return rows.map((r) => r.userId).sort();
}

/** Team `teamId`'s stored member_count. */
async function storedCount(teamId: string): Promise<number> {
	const [row] = await getServiceDb()
		.select({ n: team.memberCount })
		.from(team)
		.where(eq(team.id, teamId));
	return row?.n ?? -1;
}

describeIfDb("the shared team-roster write path", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db
			.insert(user)
			.values(USERS.map((id) => ({ id, email: `it-roster-${id}@example.test`, name: `n-${id.slice(0, 4)}` })));
		await db.insert(organization).values([
			{ id: ORG, name: "roster", slug: `it-roster-${ORG.slice(0, 8)}` },
			{ id: OTHER_ORG, name: "roster-other", slug: `it-roster-${OTHER_ORG.slice(0, 8)}` },
		]);
		await db.insert(member).values([
			{ organizationId: ORG, userId: ADMIN, role: "admin", status: "active" },
			{ organizationId: ORG, userId: OPERATOR, role: "operator", status: "active" },
			{ organizationId: ORG, userId: SUSPENDED_ADMIN, role: "admin", status: "suspended" },
			{ organizationId: ORG, userId: ACTIVE, role: "viewer", status: "active" },
			{ organizationId: ORG, userId: SUSPENDED, role: "viewer", status: "suspended" },
			{ organizationId: OTHER_ORG, userId: OUTSIDER, role: "owner", status: "active" },
		]);
		await db.insert(team).values([
			{ id: TEAM, name: "ops", organizationId: ORG },
			{ id: OTHER_TEAM, name: "elsewhere", organizationId: OTHER_ORG },
		]);
	});

	beforeEach(async () => {
		await getServiceDb()
			.delete(teamMember)
			.where(inArray(teamMember.teamId, [TEAM, OTHER_TEAM]));
		await getServiceDb()
			.update(team)
			.set({ memberCount: 0 })
			.where(inArray(team.id, [TEAM, OTHER_TEAM]));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(teamMember).where(inArray(teamMember.teamId, [TEAM, OTHER_TEAM]));
		await db.delete(team).where(inArray(team.id, [TEAM, OTHER_TEAM]));
		await db.delete(member).where(inArray(member.organizationId, [ORG, OTHER_ORG]));
		await db.delete(organization).where(inArray(organization.id, [ORG, OTHER_ORG]));
		await db.delete(user).where(inArray(user.id, USERS));
	});

	describe("add", () => {
		it("writes the row with the plugin's membership key, re-counts the team, and mirrors the tuple", async () => {
			const { sync, calls } = recordingSync();
			const out = await addTeamMembership(
				{ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE },
				sync,
			);
			expect(out).toEqual({
				ok: true,
				value: {
					added: true,
					member: { userId: ACTIVE, email: `it-roster-${ACTIVE}@example.test`, name: `n-${ACTIVE.slice(0, 4)}` },
				},
			});
			const [row] = await getServiceDb()
				.select({ key: teamMember.membershipKey })
				.from(teamMember)
				.where(and(eq(teamMember.teamId, TEAM), eq(teamMember.userId, ACTIVE)));
			expect(row?.key).toBe(teamMembershipKey(TEAM, ACTIVE));
			expect(await storedCount(TEAM)).toBe(1);
			expect(calls).toEqual([`add ${TEAM} ${ACTIVE}`]);
		});

		it("is idempotent: a second add answers added: false and leaves one row", async () => {
			const { sync } = recordingSync();
			const req = { actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE };
			await addTeamMembership(req, sync);
			const again = await addTeamMembership(req, sync);
			expect(again.ok && again.value.added).toBe(false);
			expect(await rosterOf(TEAM)).toEqual([ACTIVE]);
			expect(await storedCount(TEAM)).toBe(1);
		});

		it("two concurrent adds of one person collapse to one row", async () => {
			const { sync } = recordingSync();
			const req = { actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE };
			const results = await Promise.all([addTeamMembership(req, sync), addTeamMembership(req, sync)]);
			expect(results.every((r) => r.ok)).toBe(true);
			expect(await rosterOf(TEAM)).toEqual([ACTIVE]);
		});

		it.each([
			["an operator", OPERATOR],
			["a suspended admin", SUSPENDED_ADMIN],
			["a member of another org", OUTSIDER],
		])("refuses %s as the caller, writes nothing and mirrors nothing", async (_who, actor) => {
			const { sync, calls } = recordingSync();
			const out = await addTeamMembership({ actorUserId: actor, orgId: ORG, teamId: TEAM, userId: ACTIVE }, sync);
			expect(out).toEqual({
				ok: false,
				refusal: { kind: "forbidden", message: "Only an organization owner or admin can add people to a team." },
			});
			expect(await rosterOf(TEAM)).toEqual([]);
			expect(calls).toEqual([]);
		});

		it.each([
			["a suspended member", SUSPENDED],
			["someone who is not a member of the org", OUTSIDER],
		])("refuses to add %s", async (_who, person) => {
			const { sync, calls } = recordingSync();
			const out = await addTeamMembership({ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: person }, sync);
			expect(out.ok).toBe(false);
			expect(!out.ok && out.refusal.kind).toBe("invalid");
			expect(await rosterOf(TEAM)).toEqual([]);
			expect(calls).toEqual([]);
		});

		it("answers a team of another org as not found and writes nothing there", async () => {
			const { sync, calls } = recordingSync();
			const out = await addTeamMembership(
				{ actorUserId: ADMIN, orgId: ORG, teamId: OTHER_TEAM, userId: ACTIVE },
				sync,
			);
			expect(out).toEqual({ ok: false, refusal: { kind: "not-found", message: "Team not found." } });
			expect(await rosterOf(OTHER_TEAM)).toEqual([]);
			expect(calls).toEqual([]);
		});
	});

	describe("remove", () => {
		it("deletes the row, re-counts the team, and removes the tuple", async () => {
			const { sync, calls } = recordingSync();
			await addTeamMembership({ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE }, sync);
			calls.length = 0;
			const out = await removeTeamMembership(
				{ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE },
				sync,
			);
			expect(out).toEqual({ ok: true, value: { removed: true } });
			expect(await rosterOf(TEAM)).toEqual([]);
			expect(await storedCount(TEAM)).toBe(0);
			expect(calls).toEqual([`remove ${TEAM} ${ACTIVE}`]);
		});

		it("removes a SUSPENDED member who is on the team (the roster may be cleaned up while they are out)", async () => {
			await getServiceDb()
				.insert(teamMember)
				.values({ teamId: TEAM, userId: SUSPENDED, membershipKey: teamMembershipKey(TEAM, SUSPENDED) });
			const { sync } = recordingSync();
			const out = await removeTeamMembership(
				{ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: SUSPENDED },
				sync,
			);
			expect(out.ok).toBe(true);
			expect(await rosterOf(TEAM)).toEqual([]);
		});

		it("refuses a person who is not on the team, and mirrors nothing", async () => {
			const { sync, calls } = recordingSync();
			const out = await removeTeamMembership(
				{ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE },
				sync,
			);
			expect(out).toEqual({
				ok: false,
				refusal: { kind: "invalid", message: "That person is not on this team." },
			});
			expect(calls).toEqual([]);
		});

		it("refuses an operator, and leaves the row", async () => {
			const { sync } = recordingSync();
			await addTeamMembership({ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE }, sync);
			const out = await removeTeamMembership(
				{ actorUserId: OPERATOR, orgId: ORG, teamId: TEAM, userId: ACTIVE },
				sync,
			);
			expect(!out.ok && out.refusal.kind).toBe("forbidden");
			expect(await rosterOf(TEAM)).toEqual([ACTIVE]);
		});

		it("answers a team of another org as not found and deletes nothing there", async () => {
			await getServiceDb()
				.insert(teamMember)
				.values({ teamId: OTHER_TEAM, userId: OUTSIDER, membershipKey: teamMembershipKey(OTHER_TEAM, OUTSIDER) });
			const { sync } = recordingSync();
			const out = await removeTeamMembership(
				{ actorUserId: ADMIN, orgId: ORG, teamId: OTHER_TEAM, userId: OUTSIDER },
				sync,
			);
			expect(!out.ok && out.refusal.kind).toBe("not-found");
			expect(await rosterOf(OTHER_TEAM)).toEqual([OUTSIDER]);
		});
	});

	describe("list", () => {
		it("lists the team's people by email, and answers null for a team of another org", async () => {
			const { sync } = recordingSync();
			await addTeamMembership({ actorUserId: ADMIN, orgId: ORG, teamId: TEAM, userId: ACTIVE }, sync);
			expect(await listTeamMembership(ORG, TEAM)).toEqual([
				{ userId: ACTIVE, email: `it-roster-${ACTIVE}@example.test`, name: `n-${ACTIVE.slice(0, 4)}` },
			]);
			expect(await listTeamMembership(ORG, OTHER_TEAM)).toBeNull();
		});
	});
});
