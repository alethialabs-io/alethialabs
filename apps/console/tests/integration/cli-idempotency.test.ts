// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (CLI-L11b, #6932): CLI idempotency keys against real Postgres, through the real store.
//
//   · a keyed request runs once; its repeat replays the stored answer, sealed at rest;
//   · two requests racing for one key: exactly one claims it, the other is answered 409;
//   · the same key on a different request is 422; another caller or org with the same key is its own;
//   · an expired row is claimed afresh; a stale in-progress claim is taken over only by the same
//     request, and the request that lost it cannot store over the new one;
//   · the sweep deletes expired rows and nothing else;
//   · the table is service-role only: RLS on, no policy, and no app-role grant.
//
// The "route" is a handler that takes the claim the way authorizeCli does. Every row here is in an
// org this file mints, and every assertion is about this file's own rows.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";
import { z } from "zod";

vi.hoisted(() => {
	// vi.hoisted runs before the imports bind, so the global Web Crypto, not node:crypto's export.
	process.env.ALETHIA_CRED_ENCRYPTION_KEY ||= Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
		"base64",
	);
});

import {
	type CliIdempotencyIdentity,
	claimCliIdempotency,
	IDEMPOTENCY_CODES,
	IDEMPOTENT_REPLAYED_HEADER,
	postgresIdempotencyStore,
	withCliIdempotency,
} from "@/lib/cli/idempotency";
import { sweepExpiredCliIdempotencyKeys } from "@/lib/cli/idempotency-sweep";
import { getServiceDb } from "@/lib/db";
import { cliIdempotencyKeys } from "@/lib/db/schema";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const PERSON = randomUUID();
const TOKEN = randomUUID();
const ORGS = [ORG, OTHER_ORG];
const SESSION: CliIdempotencyIdentity = { orgId: ORG, userId: PERSON, credential: "session" };

/** A stand-in route that claims as `who`, counts its runs, and answers `body` with 201. */
function route(who: CliIdempotencyIdentity, wait?: Promise<void>) {
	const runs = { count: 0 };
	const handler = withCliIdempotency(async (_req: Request) => {
		const held = await claimCliIdempotency(who);
		if (held) return held;
		runs.count++;
		if (wait) await wait;
		return Response.json({ id: randomUUID(), secret: "shown-once" }, { status: 201 });
	});
	return { handler, runs };
}

/** A keyed CLI POST with a JSON body. */
function request(key: string, body: unknown = { name: "web" }): Request {
	return new Request("https://console.example.test/api/cli/projects", {
		method: "POST",
		headers: { "content-type": "application/json", "idempotency-key": key },
		body: JSON.stringify(body),
	});
}

/** This file's rows for one org. */
async function rowsIn(orgId: string) {
	return getServiceDb().select().from(cliIdempotencyKeys).where(eq(cliIdempotencyKeys.org_id, orgId));
}

describeIfDb("CLI idempotency keys", () => {
	afterAll(async () => {
		await getServiceDb().delete(cliIdempotencyKeys).where(inArray(cliIdempotencyKeys.org_id, ORGS));
	});

	it("runs a keyed request once and replays its answer, sealed at rest", async () => {
		const { handler, runs } = route(SESSION);
		const first = await handler(request("replay-1"));
		expect(first.status).toBe(201);
		const firstBody = await first.json();
		const again = await handler(request("replay-1"));
		expect(again.status).toBe(201);
		expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
		expect(await again.json()).toEqual(firstBody);
		expect(runs.count).toBe(1);

		const [row] = (await rowsIn(ORG)).filter((r) => r.response_status === 201);
		expect(row.state).toBe("completed");
		expect(row.caller).toBe(`user:${PERSON}`);
		expect(row.key_sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(JSON.stringify(row)).not.toContain("replay-1");
		expect(JSON.stringify(row.response_body)).not.toContain("shown-once");
		expect(row.expires_at.getTime() - row.created_at.getTime()).toBe(24 * 60 * 60 * 1000);
	});

	it("lets exactly one of two racing requests claim a key; the other is answered 409", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { handler, runs } = route(SESSION, gate);
		const racing = [handler(request("race-1")), handler(request("race-1"))];
		// The loser is answered while the winner is still waiting on the gate.
		const loser = await Promise.race(racing);
		expect(loser.status).toBe(409);
		expect(await loser.json()).toMatchObject({ code: IDEMPOTENCY_CODES.inProgress });
		release();
		const statuses = (await Promise.all(racing)).map((r) => r.status).sort();
		expect(statuses).toEqual([201, 409]);
		expect(runs.count).toBe(1);
	});

	it("refuses the same key on a different request with 422", async () => {
		const { handler, runs } = route(SESSION);
		await handler(request("reuse-1", { name: "web" }));
		const res = await handler(request("reuse-1", { name: "api" }));
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ code: IDEMPOTENCY_CODES.reused });
		expect(runs.count).toBe(1);
	});

	it("keeps one key apart per caller and per org", async () => {
		const asToken = route({ orgId: ORG, userId: PERSON, credential: "service_token", serviceTokenId: TOKEN });
		const inOtherOrg = route({ ...SESSION, orgId: OTHER_ORG });
		const asPerson = route(SESSION);
		for (const r of [asPerson, asToken, inOtherOrg]) {
			expect((await r.handler(request("shared-1"))).headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBeNull();
			expect(r.runs.count).toBe(1);
		}
		const callers = (await rowsIn(ORG)).filter((r) => r.caller.startsWith("service_token:")).map((r) => r.caller);
		expect(callers).toEqual([`service_token:${TOKEN}`]);
	});

	it("claims an expired key afresh, and runs the route again", async () => {
		const { handler, runs } = route(SESSION);
		await handler(request("expired-1"));
		await getServiceDb()
			.update(cliIdempotencyKeys)
			.set({ created_at: sql`now() - interval '2 days'`, expires_at: sql`now() - interval '1 day'` })
			.where(and(eq(cliIdempotencyKeys.org_id, ORG), eq(cliIdempotencyKeys.state, "completed")));
		const again = await handler(request("expired-1", { name: "different now" }));
		expect(again.status).toBe(201);
		expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBeNull();
		expect(runs.count).toBe(2);
	});

	it("lets the same request take over a stale claim, and the old holder cannot store over it", async () => {
		const input = {
			orgId: ORG,
			caller: `user:${PERSON}`,
			keySha256: "c".repeat(64),
			requestSha256: "d".repeat(64),
		};
		const stale = await postgresIdempotencyStore.claim(input);
		expect(stale.kind).toBe("claimed");
		if (stale.kind !== "claimed") return;

		// Still fresh: the same request is held off, and a different one is refused.
		const fresh = await postgresIdempotencyStore.claim(input);
		expect(fresh).toMatchObject({ kind: "held", row: { state: "in_progress" } });

		await getServiceDb()
			.update(cliIdempotencyKeys)
			.set({ locked_at: sql`now() - interval '11 minutes'` })
			.where(eq(cliIdempotencyKeys.id, stale.id));
		const other = await postgresIdempotencyStore.claim({ ...input, requestSha256: "e".repeat(64) });
		expect(other.kind).toBe("held");
		const taken = await postgresIdempotencyStore.claim(input);
		expect(taken).toMatchObject({ kind: "claimed", id: stale.id });
		if (taken.kind !== "claimed") return;
		expect(taken.claimToken).not.toBe(stale.claimToken);

		await postgresIdempotencyStore.complete(
			{ id: stale.id, claimToken: stale.claimToken },
			{ status: 418, contentType: null, body: null },
		);
		await postgresIdempotencyStore.release({ id: stale.id, claimToken: stale.claimToken });
		const [row] = await getServiceDb().select().from(cliIdempotencyKeys).where(eq(cliIdempotencyKeys.id, stale.id));
		expect(row).toMatchObject({ state: "in_progress", claim_token: taken.claimToken, response_status: null });
	});

	it("sweeps expired rows and leaves live ones", async () => {
		const live = await postgresIdempotencyStore.claim({
			orgId: OTHER_ORG,
			caller: `user:${PERSON}`,
			keySha256: "1".repeat(64),
			requestSha256: "2".repeat(64),
		});
		const dead = await postgresIdempotencyStore.claim({
			orgId: OTHER_ORG,
			caller: `user:${PERSON}`,
			keySha256: "3".repeat(64),
			requestSha256: "4".repeat(64),
		});
		if (live.kind !== "claimed" || dead.kind !== "claimed") throw new Error("expected two claims");
		await getServiceDb()
			.update(cliIdempotencyKeys)
			.set({ created_at: sql`now() - interval '2 days'`, expires_at: sql`now() - interval '1 day'` })
			.where(eq(cliIdempotencyKeys.id, dead.id));
		// A backlog from elsewhere in a shared database drains over ticks; run until this row is gone.
		for (let i = 0; i < 20; i++) {
			const { deleted } = await sweepExpiredCliIdempotencyKeys();
			if (deleted === 0) break;
		}
		const ids = (await rowsIn(OTHER_ORG)).map((r) => r.id);
		expect(ids).toContain(live.id);
		expect(ids).not.toContain(dead.id);
		expect(await sweepExpiredCliIdempotencyKeys()).toEqual({ deleted: 0 });
	});

	it("is service-role only: RLS on, no policy, no app-role grant", async () => {
		const db = getServiceDb();
		const rls = z
			.array(z.object({ rls: z.boolean() }))
			.parse(await db.execute(sql`select relrowsecurity as rls from pg_class where oid = 'public.cli_idempotency_keys'::regclass`));
		expect(rls).toEqual([{ rls: true }]);
		const policies = z
			.array(z.object({ n: z.coerce.number() }))
			.parse(await db.execute(sql`select count(*) as n from pg_policy where polrelid = 'public.cli_idempotency_keys'::regclass`));
		expect(policies).toEqual([{ n: 0 }]);
		const grants = z
			.array(z.object({ granted: z.boolean().nullable() }))
			.parse(
				await db.execute(sql`
					select case when exists (select 1 from pg_roles where rolname = 'alethia_app')
						then has_table_privilege('alethia_app', 'public.cli_idempotency_keys', 'SELECT')
						else null end as granted
				`),
			);
		expect(grants[0]?.granted ?? false).toBe(false);
	});
});
