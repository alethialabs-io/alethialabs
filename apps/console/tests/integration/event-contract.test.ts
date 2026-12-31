// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the event contract's migration (#10665). What a mocked db cannot show:
//
//   1. ADDITIVE. A row written the old way (no new column named) still inserts and reads NULL in every
//      new column; the writer fills them.
//   2. THE CLOSED SETS ARE THE DATABASE'S. An unknown actor kind or surface, a malformed event name, and
//      a `system` / `staff` row whose actor is not the fixed id are refused by CHECK constraints.
//   3. STILL WORM. The new columns are covered by the existing trigger: an UPDATE of one is refused.
//   4. THE LAST-SEEN MARK. Forward only against a real row; and under the app role a person reads and
//      writes only their own mark in the org they are in (user AND org RLS).
//
// The RLS case needs a distinct alethia_app connection; it skips in single-role dev, like rls.test.ts.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb, withOwnerScope } from "@/lib/db";
import { activityLastSeen, authzActivityLog, user } from "@/lib/db/schema";
import { recordActivityEvent } from "@/lib/events/record";
import { actorFromScope, STAFF_ACTOR_ID, systemActor } from "@/lib/events/actor";
import { markSeen, readLastSeen } from "@/lib/events/last-seen";
import type { Actor } from "@/lib/authz/types";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, purgeAuthzActivityLog, refusalText } from "./db";

describeIfDb("the event contract: actor columns, closed sets, WORM, last-seen", () => {
	const ORG = randomUUID();
	// Two people, each in their personal org (org id == user id), so withOwnerScope can stand in for them.
	const ANA = randomUUID();
	const BEN = randomUUID();

	beforeAll(async () => {
		await getServiceDb()
			.insert(user)
			.values([
				{ id: ANA, email: `it-events-ana-${ANA}@example.test` },
				{ id: BEN, email: `it-events-ben-${BEN}@example.test` },
			]);
	});

	afterAll(async () => {
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG, ANA, BEN]));
		await getServiceDb().delete(activityLastSeen).where(inArray(activityLastSeen.user_id, [ANA, BEN]));
		await getServiceDb().delete(user).where(inArray(user.id, [ANA, BEN]));
	});

	/** Inserts one raw row with `extra` columns; resolves to the error text, or null when it inserted. */
	async function insertRaw(extra: Partial<PgInsertValue<typeof authzActivityLog>>): Promise<string | null> {
		try {
			await getServiceDb()
				.insert(authzActivityLog)
				.values({ org_id: ORG, actor_id: ANA, action: "edit", resource_type: "org", decision: true, reason: "it-events", ...extra });
			return null;
		} catch (err) {
			return errorText(err);
		}
	}

	it("a row written the old way still inserts, and reads NULL in every new column", async () => {
		expect(await insertRaw({ reason: "it-events-legacy" })).toBeNull();
		const [row] = await getServiceDb()
			.select()
			.from(authzActivityLog)
			.where(and(eq(authzActivityLog.org_id, ORG), eq(authzActivityLog.reason, "it-events-legacy")));
		expect(row).toMatchObject({
			actor_kind: null,
			via: null,
			client: null,
			credential_ref: null,
			request_id: null,
			project_id: null,
			environment_id: null,
			job_id: null,
			approval_id: null,
			component_id: null,
			event: null,
		});
	});

	it("the writer fills the actor, the place and the event", async () => {
		const project = randomUUID();
		const env = randomUUID();
		const agent: Actor = { userId: ANA, orgId: ORG, credential: "agent_oauth", credentialRef: "oauth-1" };
		await recordActivityEvent({
			orgId: ORG,
			actor: actorFromScope(agent, { client: "Claude Code", requestId: "req-1" }),
			action: "deploy",
			resource: { type: "project", id: project },
			event: "deploy.requested",
			place: { environmentId: env },
			reason: "it-events-writer",
		});
		const [row] = await getServiceDb()
			.select()
			.from(authzActivityLog)
			.where(and(eq(authzActivityLog.org_id, ORG), eq(authzActivityLog.reason, "it-events-writer")));
		expect(row).toMatchObject({
			actor_id: ANA,
			actor_kind: "agent",
			via: "mcp",
			client: "Claude Code",
			credential_ref: "oauth-1",
			request_id: "req-1",
			project_id: project,
			environment_id: env,
			event: "deploy.requested",
		});
		// The stream cursor's column is still stamped on a row the new writer writes.
		expect(row?.xact_id).not.toBeNull();
	});

	it("refuses an unknown kind, an unknown surface and a malformed event name", async () => {
		expect(await insertRaw({ actor_kind: sql`'robot'` })).toMatch(/authz_activity_actor_kind/);
		expect(await insertRaw({ via: sql`'fax'` })).toMatch(/authz_activity_via/);
		expect(await insertRaw({ event: "Deploy Requested" })).toMatch(/authz_activity_event_name/);
		expect(await insertRaw({ client: "x".repeat(201) })).toMatch(/authz_activity_text_bounds/);
	});

	it("binds system and staff to their fixed actor ids", async () => {
		expect(await insertRaw({ actor_kind: "system" })).toMatch(/authz_activity_actor_kind_id/);
		expect(await insertRaw({ actor_kind: "staff" })).toMatch(/authz_activity_actor_kind_id/);
		const sys = systemActor();
		expect(await insertRaw({ actor_kind: "system", actor_id: sys.personId })).toBeNull();
		expect(await insertRaw({ actor_kind: "staff", actor_id: STAFF_ACTOR_ID })).toBeNull();
	});

	it("the WORM trigger covers the new columns", async () => {
		expect(
			await refusalText(() => getServiceDb().execute(sql`update public.authz_activity_log set actor_kind = 'person' where org_id = ${ORG}`)),
		).toMatch(/append-only/);
	});

	it("the last-seen mark only moves forward", async () => {
		expect(await readLastSeen({ orgId: ANA, userId: ANA }, "activity")).toBeNull();
		expect((await markSeen({ orgId: ANA, userId: ANA }, { surface: "activity", lastSeenActivityId: 50 })).lastSeenActivityId).toBe(50);
		expect((await markSeen({ orgId: ANA, userId: ANA }, { surface: "activity", lastSeenActivityId: 20 })).lastSeenActivityId).toBe(50);
		expect((await markSeen({ orgId: ANA, userId: ANA }, { surface: "activity", lastSeenActivityId: null })).lastSeenActivityId).toBe(50);
		expect((await markSeen({ orgId: ANA, userId: ANA }, { surface: "activity", lastSeenActivityId: 70 })).lastSeenActivityId).toBe(70);
		// Another surface is another mark.
		expect(await readLastSeen({ orgId: ANA, userId: ANA }, "notifications")).toBeNull();
	});

	it.skipIf(!APP_ROLE_DISTINCT)("under the app role a person sees and writes only their own mark", async () => {
		await markSeen({ orgId: BEN, userId: BEN }, { surface: "activity", lastSeenActivityId: 9 });
		await markSeen({ orgId: ANA, userId: ANA }, { surface: "activity", lastSeenActivityId: 80 });
		// Ana's scope reads her row and not Ben's.
		const seen = await withOwnerScope(ANA, (tx) =>
			tx.select({ user: activityLastSeen.user_id }).from(activityLastSeen).where(inArray(activityLastSeen.user_id, [ANA, BEN])),
		);
		expect(seen.map((r) => r.user)).toEqual([ANA]);
		// …and cannot write a mark for Ben, nor for herself in another org.
		expect(
			await refusalText(() => withOwnerScope(ANA, (tx) => tx.insert(activityLastSeen).values({ org_id: BEN, user_id: BEN, surface: "notifications" }))),
		).toMatch(/row-level security/);
		expect(
			await refusalText(() => withOwnerScope(ANA, (tx) => tx.insert(activityLastSeen).values({ org_id: ORG, user_id: ANA, surface: "notifications" }))),
		).toMatch(/row-level security/);
	});
});
