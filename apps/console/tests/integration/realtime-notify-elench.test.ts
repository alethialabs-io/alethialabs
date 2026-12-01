// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#7005, #7006, ADR 0005 D3): what the agent_turn_claims and elench_drafts change
// triggers in lib/db/programmables.sql actually NOTIFY on `alethia_change`, against real Postgres —
// and, through the pure routing rule, who that notice reaches.
//
// DETERMINISM — the sentinel discipline of realtime-notify.test.ts: after each operation the test
// commits a sentinel NOTIFY of its own and waits for it on a dedicated LISTEN connection, so what
// arrived before the sentinel is exactly what the operation emitted. A ZERO below is a real zero, and
// every zero has a control in this file that emits one. Notices are attributed by this file's own
// random user ids, because the channel is database-wide.
//
// The writes are the ones the app makes, column for column: a turn accepted (`reserveTurn`), its
// lease renewed (`heartbeatTurn`: lease_until + updated_at only) and finalized; a draft saved
// (`saveDraft`: content + revision), claimed (`claimDraft`), its claim renewed (`touchClaim`:
// claimed_at only) and consumed.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { agentTurnClaims, elenchDrafts } from "@/lib/db/schema";
import { type ChangeNotice, keysFor, subscriptionKeys } from "@/lib/realtime/routing";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const OWNER = randomUUID();
const TEAMMATE = randomUUID();

interface Notice {
	t: string;
	id: string | null;
	o: string | null;
	u: string | null;
	p: string | null;
	n?: string;
}

const db = () => getServiceDb();
let listener: ReturnType<typeof postgres>;
const heard: Notice[] = [];
const claims: string[] = [];
const drafts: string[] = [];

/** Waits for the sentinel `n`, then returns (and forgets) every turns/drafts notice of OWNER before it. */
async function drainUntil(n: string): Promise<Notice[]> {
	for (let i = 0; i < 200; i++) {
		const at = heard.findIndex((x) => x.t === "_sentinel" && x.n === n);
		if (at >= 0) {
			const before = heard.splice(0, at + 1).slice(0, at);
			return before.filter((x) => (x.t === "turns" || x.t === "drafts") && x.u === OWNER);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`sentinel ${n} never arrived — the LISTEN connection is not hearing alethia_change`);
}

/** Runs `op` (committed), then returns exactly the notices it emitted for OWNER. */
async function emitted(op: () => Promise<unknown>): Promise<Notice[]> {
	await op();
	const n = randomUUID();
	await db().execute(sql`select pg_notify('alethia_change', ${JSON.stringify({ t: "_sentinel", n })})`);
	return drainUntil(n);
}

/** Whether a change stream of `userId` on `orgId` would receive `notice`. */
function hears(notice: Notice, userId: string, orgId: string): boolean {
	const t = notice.t === "turns" ? "turns" : notice.t === "drafts" ? "drafts" : null;
	if (t === null) return false;
	const change: ChangeNotice = { kind: "change", t, id: notice.id, o: notice.o, u: notice.u, p: notice.p };
	const held = subscriptionKeys({ userId, orgId }, { platformView: true, manageSupport: true, viewAlerts: true, memberView: true, viewActivity: true });
	return keysFor(change).some((route) => held.includes(route.key));
}

/** A running claim of OWNER on `thread`, as `reserveTurn` inserts one. Returns its id. */
async function acceptTurn(thread: string): Promise<string> {
	const [row] = await db()
		.insert(agentTurnClaims)
		.values({
			thread_id: thread,
			user_id: OWNER,
			turn_id: `it-7005-${randomUUID()}`,
			attempt_key: "answer",
			state: "running",
			token: randomUUID(),
			billing_org_id: ORG,
			accepted_revision: 1,
			lease_until: sql`now() + interval '90 seconds'`,
			accepted_at: sql`now()`,
		})
		.returning({ id: agentTurnClaims.id });
	claims.push(row.id);
	return row.id;
}

/** An active draft of OWNER in ORG, as `saveDraft` inserts one. Returns its id. */
async function saveNewDraft(): Promise<string> {
	const [row] = await db()
		.insert(elenchDrafts)
		.values({
			user_id: OWNER,
			org_id: ORG,
			project_id: null,
			conversation_id: randomUUID(),
			revision: 1,
			status: "active",
			text: "it-7006 draft",
			last_writer: "tab-a",
		})
		.returning({ id: elenchDrafts.id });
	drafts.push(row.id);
	return row.id;
}

describeIfDb("agent_turn_claims and elench_drafts change triggers — what reaches alethia_change (#7005, #7006)", () => {
	beforeAll(async () => {
		listener = postgres(process.env.ALETHIA_DATABASE_URL ?? "", { max: 1 });
		await listener.listen("alethia_change", (payload) => heard.push(JSON.parse(payload)));
	});

	afterAll(async () => {
		await listener?.end({ timeout: 1 });
		if (claims.length) await db().delete(agentTurnClaims).where(inArray(agentTurnClaims.id, claims));
		if (drafts.length) await db().delete(elenchDrafts).where(inArray(elenchDrafts.id, drafts));
	});

	it("an accepted turn emits one `turns` notice: the thread, the owner, no org — and only the owner hears it, on every org", async () => {
		const thread = randomUUID();
		const notices = await emitted(() => acceptTurn(thread));
		expect(notices).toEqual([{ t: "turns", id: thread, o: null, u: OWNER, p: null }]);
		const [notice] = notices;
		expect(hears(notice, OWNER, ORG)).toBe(true);
		expect(hears(notice, OWNER, OTHER_ORG)).toBe(true);
		expect(hears(notice, TEAMMATE, ORG)).toBe(false);
	});

	it("a lease renewal (the route's heartbeat) emits NOTHING", async () => {
		const thread = randomUUID();
		let id = "";
		await emitted(async () => {
			id = await acceptTurn(thread);
		});
		expect(
			await emitted(() =>
				db()
					.update(agentTurnClaims)
					.set({ lease_until: sql`now() + interval '90 seconds'`, updated_at: sql`now()` })
					.where(eq(agentTurnClaims.id, id)),
			),
		).toEqual([]);
	});

	it("a finished turn emits one (the control for the zero above): the wait re-reads and finds no claim", async () => {
		const thread = randomUUID();
		let id = "";
		await emitted(async () => {
			id = await acceptTurn(thread);
		});
		expect(
			await emitted(() =>
				db()
					.update(agentTurnClaims)
					.set({ state: "answered", answer_id: "a1", finished_at: sql`now()`, updated_at: sql`now()` })
					.where(eq(agentTurnClaims.id, id)),
			),
		).toEqual([{ t: "turns", id: thread, o: null, u: OWNER, p: null }]);
	});

	it("the sweep's expiry of a silent turn emits one", async () => {
		const thread = randomUUID();
		let id = "";
		await emitted(async () => {
			id = await acceptTurn(thread);
		});
		expect(
			await emitted(() =>
				db()
					.update(agentTurnClaims)
					.set({ state: "expired", error: "lease", finished_at: sql`now()` })
					.where(eq(agentTurnClaims.id, id)),
			),
		).toHaveLength(1);
	});

	it("a saved draft emits one `drafts` notice with NO id, reaching the owner in that org and nobody else", async () => {
		const notices = await emitted(() => saveNewDraft());
		expect(notices).toEqual([{ t: "drafts", id: null, o: ORG, u: OWNER, p: null }]);
		const [notice] = notices;
		expect(hears(notice, OWNER, ORG)).toBe(true);
		expect(hears(notice, OWNER, OTHER_ORG)).toBe(false);
		expect(hears(notice, TEAMMATE, ORG)).toBe(false);
	});

	it("a content save (revision + 1) emits one; a claim and its consume emit one each", async () => {
		let id = "";
		await emitted(async () => {
			id = await saveNewDraft();
		});
		expect(
			await emitted(() =>
				db().update(elenchDrafts).set({ text: "edited", revision: 2, updated_at: sql`now()` }).where(eq(elenchDrafts.id, id)),
			),
		).toHaveLength(1);
		expect(
			await emitted(() =>
				db()
					.update(elenchDrafts)
					.set({
						status: "sending",
						revision: 3,
						claim_token: randomUUID(),
						claim_turn_id: randomUUID(),
						claim_kind: "later",
						claimed_at: sql`now()`,
					})
					.where(eq(elenchDrafts.id, id)),
			),
		).toHaveLength(1);
		expect(
			await emitted(() =>
				db()
					.update(elenchDrafts)
					.set({ status: "active", revision: 4, text: "", claim_token: null, claim_turn_id: null, claim_kind: null, claimed_at: null })
					.where(eq(elenchDrafts.id, id)),
			),
		).toHaveLength(1);
	});

	it("a claim heartbeat (claimed_at only) and a bare updated_at emit NOTHING", async () => {
		let id = "";
		await emitted(async () => {
			id = await saveNewDraft();
		});
		await emitted(() =>
			db()
				.update(elenchDrafts)
				.set({ status: "sending", revision: 2, claim_token: randomUUID(), claim_turn_id: randomUUID(), claim_kind: "later", claimed_at: sql`now()` })
				.where(eq(elenchDrafts.id, id)),
		);
		expect(await emitted(() => db().update(elenchDrafts).set({ claimed_at: sql`now()` }).where(eq(elenchDrafts.id, id)))).toEqual([]);
		expect(await emitted(() => db().update(elenchDrafts).set({ updated_at: sql`now()` }).where(eq(elenchDrafts.id, id)))).toEqual([]);
	});

	it("a deleted draft emits one, from the OLD row, so another tab drops it", async () => {
		let id = "";
		await emitted(async () => {
			id = await saveNewDraft();
		});
		expect(await emitted(() => db().delete(elenchDrafts).where(eq(elenchDrafts.id, id)))).toEqual([
			{ t: "drafts", id: null, o: ORG, u: OWNER, p: null },
		]);
	});
});
