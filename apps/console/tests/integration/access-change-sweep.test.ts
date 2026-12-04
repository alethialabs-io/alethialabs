// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the interrupted-apply sweep (EDN-P1b, #8743), against real Postgres.
//
// An interrupted apply is simulated exactly where it happens: the request is asked for through the MCP
// store, approved through `decideAccessChange` (which commits `approved`), and then `applyAccessChange`
// is simply never called — the process "died". The decision is backdated past the grace period on the
// service role. The sweep must then record it `failed` with the interrupted outcome, never run the
// write, leave a freshly approved row alone, and never touch an applied, failed or rejected one.
//
// WHY THIS IS AN INTEGRATION TEST. The sweep's whole guarantee is a compare-and-set in a WHERE clause
// and the table's CHECK constraints (an `outcome` only on a `failed` row); only Postgres judges those.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeIfDb } from "./db";

vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({ can: async () => ({ allowed: true }), enforce: async () => {} }),
}));
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	emailOrgOwners: vi.fn(async () => 1),
}));

import { applyAccessChange, decideAccessChange } from "@/lib/approvals/access-change/decide";
import { type AccessChangeFamilies, defineAccessChangeFamily } from "@/lib/approvals/access-change/family";
import { readAccessChangeItem } from "@/lib/approvals/access-change/read";
import { createAccessChangeStore } from "@/lib/approvals/access-change/store";
import {
	ACCESS_CHANGE_INTERRUPTED_GRACE_MS,
	ACCESS_CHANGE_INTERRUPTED_OUTCOME,
	finishInterruptedAccessChanges,
} from "@/lib/approvals/access-change/sweep";
import type { Decider } from "@/lib/approvals/decide";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { accessChangeRequests } from "@/lib/db/schema";

const ORG = randomUUID();
const REQUESTER = randomUUID();
const OWNER = randomUUID();
const ORIGIN = "https://console.example.test";

const AGENT: Actor = { userId: REQUESTER, orgId: ORG, credential: "agent_oauth", credentialRef: "client-1" };
const OWNER_ACTOR: Actor = { userId: OWNER, orgId: ORG, credential: "session" };
const DECIDER: Decider = { actor: OWNER_ACTOR, sessionId: randomUUID(), sessionCreatedAt: new Date() };

/** The stand-in for the setting's console write. The sweep must never call it. */
const write = vi.fn<(actor: Actor, input: { enforced: boolean }) => Promise<undefined>>();
const SSO_FAMILY = defineAccessChangeFamily({
	feature: "sso_policy",
	input: z.object({ enforced: z.boolean() }),
	apply: (actor, input) => write(actor, input),
});
const families: AccessChangeFamilies = (feature) => (feature === "sso_policy" ? SSO_FAMILY : null);
const store = createAccessChangeStore(families);

/** Asks for an SSO change through the MCP store with `key`, as an agent; answers what the agent is told. */
function ask(key: string) {
	return store.requestChange(
		AGENT,
		{ feature: "sso_policy", tool: "request_sso_policy_change", summary: "Turn enforced single sign-on on.", change: { enforced: true }, reason: null, idempotencyKey: key },
		ORIGIN,
	);
}

/** Commits the owner's decision on `id` and, unless `interrupt`, applies it as the console action does. */
async function decide(id: string, decision: "approve" | "reject", interrupt = false) {
	const decided = await withActorScope(OWNER_ACTOR, (tx) => decideAccessChange(tx, DECIDER, id, { decision }));
	if (!decided.ok) throw decided.error;
	if (interrupt || decided.request.status !== "approved") return;
	await applyAccessChange(OWNER_ACTOR, decided.request, families, (fn) => withActorScope(OWNER_ACTOR, fn));
}

/** Moves request `id`'s decision (and apply, when it has one) `ms` into the past. */
async function backdate(id: string, ms: number) {
	const r = await row(id);
	const at = new Date(Date.now() - ms);
	await getServiceDb()
		.update(accessChangeRequests)
		.set({ decided_at: at, applied_at: r?.applied_at ? at : null, updated_at: at })
		.where(eq(accessChangeRequests.id, id));
}

/** The stored row of request `id`, read on the service role. */
async function row(id: string) {
	const [r] = await getServiceDb().select().from(accessChangeRequests).where(eq(accessChangeRequests.id, id));
	return r;
}

/** Past the grace period, by a margin no test run can eat. */
const STUCK_FOR = ACCESS_CHANGE_INTERRUPTED_GRACE_MS + 10 * 60 * 1000;

describeIfDb("the interrupted access change sweep (EDN-P1b)", () => {
	beforeEach(() => {
		write.mockReset();
		write.mockResolvedValue(undefined);
	});

	afterAll(async () => {
		await getServiceDb().delete(accessChangeRequests).where(eq(accessChangeRequests.org_id, ORG));
	});

	it("records a request stuck approved past the grace period as failed: interrupted, without running the write", async () => {
		const key = `key-${randomUUID()}`;
		const asked = await ask(key);
		await decide(asked.id, "approve", true);
		await backdate(asked.id, STUCK_FOR);

		const swept = await finishInterruptedAccessChanges(getServiceDb());
		expect(swept.interrupted).toBeGreaterThanOrEqual(1);
		expect(write).not.toHaveBeenCalled();
		expect(await row(asked.id)).toMatchObject({
			status: "failed",
			outcome: ACCESS_CHANGE_INTERRUPTED_OUTCOME,
			applied_at: null,
			approver_user_id: OWNER,
		});

		// The requester (MCP), repeating its key, is told the change was not made.
		expect((await ask(key)).status).toBe("rejected");
		// The approver's request sheet reads failed, with the interrupted outcome as the reason.
		const item = await withActorScope(OWNER_ACTOR, (tx) => readAccessChangeItem(tx, ORG, asked.id));
		expect(item?.status).toBe("failed");
		expect(item?.outcome).toMatch(/^Interrupted: /);

		// A second sweep finds nothing more to do with it, and still never writes.
		await finishInterruptedAccessChanges(getServiceDb());
		expect((await row(asked.id))?.outcome).toBe(ACCESS_CHANGE_INTERRUPTED_OUTCOME);
		expect(write).not.toHaveBeenCalled();
	});

	it("leaves a freshly approved request alone", async () => {
		const asked = await ask(`key-${randomUUID()}`);
		await decide(asked.id, "approve", true);
		await finishInterruptedAccessChanges(getServiceDb());
		expect(await row(asked.id)).toMatchObject({ status: "approved", outcome: null });
		expect(write).not.toHaveBeenCalled();
	});

	it("never touches an applied, failed or rejected request, however old", async () => {
		const applied = await ask(`key-${randomUUID()}`);
		await decide(applied.id, "approve");
		write.mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }, "not an owner"));
		const refused = await ask(`key-${randomUUID()}`);
		await decide(refused.id, "approve");
		const rejected = await ask(`key-${randomUUID()}`);
		await decide(rejected.id, "reject");
		for (const r of [applied, refused, rejected]) await backdate(r.id, STUCK_FOR);
		const before = await Promise.all([applied, refused, rejected].map((r) => row(r.id)));
		write.mockClear();

		await finishInterruptedAccessChanges(getServiceDb());

		const after = await Promise.all([applied, refused, rejected].map((r) => row(r.id)));
		expect(after).toEqual(before);
		expect(after.map((r) => r?.status)).toEqual(["applied", "failed", "rejected"]);
		expect(after[1]?.outcome).not.toBe(ACCESS_CHANGE_INTERRUPTED_OUTCOME);
		expect(write).not.toHaveBeenCalled();
	});
});
