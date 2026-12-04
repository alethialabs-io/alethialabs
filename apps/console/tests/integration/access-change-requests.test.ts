// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the access-change approval path (EDN-P1, #8737), against real Postgres and RLS.
//
// An identity MCP write goes through `servedAccessChange` → `deps.requestChange`; with the store as
// its deps it records a pending request instead of changing anything. Approving runs the setting's
// own write, as the approving person; rejecting or expiring it runs nothing; a repeated idempotency
// key answers with the first request.
//
// WHY THIS IS AN INTEGRATION TEST. The idempotency guarantee is a unique index and a conflict arbiter;
// the "rejecting changes nothing" guarantee is a compare-and-set on a locked row; and the request is
// written and decided under the app role in the caller's scope, so the RLS policy in programmables.sql
// is what lets the approver read the agent's request at all. Only the PDP (an org-wide grant), the
// owner notice and the family's write are stood in: the family is a test double so the test can see
// exactly which actor and which change the write received.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeIfDb } from "./db";

vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({ can: async () => ({ allowed: true }), enforce: async () => {} }),
}));
const emailOrgOwners = vi.hoisted(() => vi.fn(async () => 1));
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	emailOrgOwners,
}));

import { accessChangeInput, accessChangeRequestOutput } from "@/lib/ai/mcp/identity/contract";
import { servedAccessChange } from "@/lib/ai/mcp/identity/served";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import { applyAccessChange, decideAccessChange } from "@/lib/approvals/access-change/decide";
import { type AccessChangeFamilies, defineAccessChangeFamily } from "@/lib/approvals/access-change/family";
import { requestAccessChange } from "@/lib/approvals/access-change/request";
import { createAccessChangeStore } from "@/lib/approvals/access-change/store";
import type { Decider } from "@/lib/approvals/decide";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { accessChangeRequests } from "@/lib/db/schema";

const ORG = randomUUID();
/** The person whose agent asks. */
const REQUESTER = randomUUID();
/** The owner who decides. */
const OWNER = randomUUID();
const ORIGIN = "https://console.example.test";

const AGENT: Actor = { userId: REQUESTER, orgId: ORG, credential: "agent_oauth", credentialRef: "client-1" };
const OWNER_ACTOR: Actor = { userId: OWNER, orgId: ORG, credential: "session" };
const DECIDER: Decider = { actor: OWNER_ACTOR, sessionId: randomUUID(), sessionCreatedAt: new Date() };

/** The stand-in for the setting's console write: records who it ran as and with what. */
const write = vi.fn<(actor: Actor, input: { enforced: boolean }) => Promise<undefined>>();
const SSO_FAMILY = defineAccessChangeFamily({
	feature: "sso_policy",
	input: z.object({ enforced: z.boolean() }),
	apply: (actor, input) => write(actor, input),
});
/** A family whose input admits any string field, to prove the secret check is the engine's own. */
const OPEN_FAMILY = defineAccessChangeFamily({
	feature: "audit_stream",
	input: z.record(z.string(), z.string()),
	apply: async () => undefined,
});
const families: AccessChangeFamilies = (feature) =>
	feature === "sso_policy" ? SSO_FAMILY : feature === "audit_stream" ? OPEN_FAMILY : null;

const store = createAccessChangeStore(families);

/** The SSO policy write tool, served exactly as a parity unit serves it. */
const ssoTool = servedAccessChange(
	"sso_policy",
	"request_sso_policy_change",
	{
		scope: "apply",
		inputSchema: accessChangeInput({ enforced: z.boolean() }),
		outputSchema: accessChangeRequestOutput,
	},
	store,
	(input) => ({ summary: `Turn enforced single sign-on ${input.enforced ? "on" : "off"}.`, change: { enforced: input.enforced } }),
);

/** The MCP call an agent makes, answered as the tool's output. */
async function askSso(enforced: boolean, key: string) {
	return accessChangeRequestOutput.parse(
		await ssoTool.call({ enforced, reason: "Rolling out SSO", idempotency_key: key }, { actor: AGENT, appOrigin: ORIGIN }),
	);
}

/** The stored row of request `id`, read on the service role. */
async function row(id: string) {
	const [r] = await getServiceDb().select().from(accessChangeRequests).where(eq(accessChangeRequests.id, id));
	return r;
}

/** Decides `id` as the owner, and on approve applies it, as the console's decision action does. */
async function decideAsOwner(id: string, decision: "approve" | "reject") {
	const decided = await withActorScope(OWNER_ACTOR, (tx) => decideAccessChange(tx, DECIDER, id, { decision }));
	if (!decided.ok) return decided;
	if (decided.request.status !== "approved") return decided;
	return applyAccessChange(OWNER_ACTOR, decided.request, families, (fn) => withActorScope(OWNER_ACTOR, fn));
}

describeIfDb("access change requests (EDN-P1)", () => {
	beforeEach(() => {
		write.mockReset();
		write.mockResolvedValue(undefined);
		emailOrgOwners.mockClear();
	});

	afterAll(async () => {
		await getServiceDb().delete(accessChangeRequests).where(eq(accessChangeRequests.org_id, ORG));
	});

	it("an MCP write records a pending request, changes nothing, and tells the owners", async () => {
		const out = await askSso(true, `key-${randomUUID()}`);
		expect(out.status).toBe("pending");
		expect(out.summary).toBe("Turn enforced single sign-on on.");
		expect(new URL(out.approve_url).searchParams.get("change")).toBe(out.approval_id);
		const stored = await row(out.approval_id);
		expect(stored).toMatchObject({
			org_id: ORG,
			feature: "sso_policy",
			status: "pending",
			change: { enforced: true },
			reason: "Rolling out SSO",
			requester_user_id: REQUESTER,
			requester_credential: "agent_oauth",
			requester_credential_ref: "client-1",
		});
		expect(stored?.change_sha256.slice(0, 8)).toBe(out.digest_prefix);
		const ttl = (stored?.expires_at.getTime() ?? 0) - (stored?.created_at.getTime() ?? 0);
		expect(Math.round(ttl / 86_400_000)).toBe(7);
		expect(write).not.toHaveBeenCalled();
		expect(emailOrgOwners).toHaveBeenCalledTimes(1);
	});

	it("a repeated idempotency key answers with the first request and records nothing new", async () => {
		const key = `key-${randomUUID()}`;
		const first = await askSso(true, key);
		const again = await askSso(false, key);
		expect(again.approval_id).toBe(first.approval_id);
		expect(again.summary).toBe(first.summary);
		const rows = await getServiceDb()
			.select({ id: accessChangeRequests.id })
			.from(accessChangeRequests)
			.where(eq(accessChangeRequests.idempotency_key, `mcp:access:${key}`));
		expect(rows).toHaveLength(1);
		expect(emailOrgOwners).toHaveBeenCalledTimes(1);
	});

	it("approving runs the setting's own write as the approving person, then records it applied", async () => {
		const key = `key-${randomUUID()}`;
		const out = await askSso(true, key);
		const result = await decideAsOwner(out.approval_id, "approve");
		expect(result.ok).toBe(true);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith(OWNER_ACTOR, { enforced: true });
		expect(await row(out.approval_id)).toMatchObject({
			status: "applied",
			approver_user_id: OWNER,
			approver_session_id: DECIDER.sessionId,
			outcome: null,
		});
		// The same key now answers with the applied request, in the contract's words.
		const again = await askSso(true, key);
		expect(again.status).toBe("consumed");
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("an approval can do no more than the approver could: a refused write records the request failed", async () => {
		write.mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }, "not an owner"));
		const out = await askSso(true, `key-${randomUUID()}`);
		const result = await decideAsOwner(out.approval_id, "approve");
		expect(result.ok).toBe(false);
		const stored = await row(out.approval_id);
		expect(stored?.status).toBe("failed");
		expect(stored?.outcome).toMatch(/could not make it/);
		expect(stored?.applied_at).toBeNull();
	});

	it("rejecting changes nothing", async () => {
		const out = await askSso(true, `key-${randomUUID()}`);
		const result = await decideAsOwner(out.approval_id, "reject");
		expect(result.ok).toBe(true);
		expect(write).not.toHaveBeenCalled();
		expect((await row(out.approval_id))?.status).toBe("rejected");
		await expect(decideAsOwner(out.approval_id, "approve")).rejects.toMatchObject({ code: "not_pending" });
		expect(write).not.toHaveBeenCalled();
	});

	it("an expired request cannot be approved and changes nothing", async () => {
		const out = await askSso(true, `key-${randomUUID()}`);
		await getServiceDb()
			.update(accessChangeRequests)
			.set({ created_at: new Date(Date.now() - 9 * 86_400_000), expires_at: new Date(Date.now() - 86_400_000) })
			.where(eq(accessChangeRequests.id, out.approval_id));
		const result = await decideAsOwner(out.approval_id, "approve");
		expect(result.ok).toBe(false);
		expect(write).not.toHaveBeenCalled();
		expect((await row(out.approval_id))?.status).toBe("expired");
	});

	it("only a person in a console session decides; an agent cannot approve its own request", async () => {
		const out = await askSso(true, `key-${randomUUID()}`);
		const agentDecider: Decider = { actor: AGENT, sessionId: randomUUID(), sessionCreatedAt: new Date() };
		await expect(
			withActorScope(AGENT, (tx) => decideAccessChange(tx, agentDecider, out.approval_id, { decision: "approve" })),
		).rejects.toMatchObject({ code: "not_a_person" });
		expect((await row(out.approval_id))?.status).toBe("pending");
	});

	it("a request from another org is not found by this org's owner", async () => {
		const other: Actor = { userId: randomUUID(), orgId: randomUUID(), credential: "agent_oauth" };
		const { request } = await withActorScope(other, (tx) =>
			requestAccessChange(
				tx,
				other,
				{ feature: "sso_policy", tool: "t", summary: "s", change: { enforced: true }, reason: null, idempotencyKey: `k-${randomUUID()}` },
				families,
			),
		);
		try {
			await expect(decideAsOwner(request.id, "approve")).rejects.toMatchObject({ code: "not_found" });
			expect(write).not.toHaveBeenCalled();
		} finally {
			await getServiceDb().delete(accessChangeRequests).where(inArray(accessChangeRequests.id, [request.id]));
		}
	});

	it("a change naming a secret is refused, and nothing is recorded", async () => {
		const key = `key-${randomUUID()}`;
		await expect(
			store.requestChange(
				AGENT,
				{ feature: "audit_stream", tool: "t", summary: "s", change: { url: "https://x", signing_secret: "s" }, reason: null, idempotencyKey: key },
				ORIGIN,
			),
		).rejects.toMatchObject({ code: "secret_in_change" });
		const rows = await getServiceDb().select().from(accessChangeRequests).where(eq(accessChangeRequests.idempotency_key, key));
		expect(rows).toHaveLength(0);
	});

	it("a setting with no registered write path is refused approval_unavailable", async () => {
		const refusal = store.requestChange(
			AGENT,
			{ feature: "scim", tool: "t", summary: "s", change: {}, reason: null, idempotencyKey: `key-${randomUUID()}` },
			ORIGIN,
		);
		await expect(refusal).rejects.toBeInstanceOf(McpToolRefusal);
		await expect(refusal).rejects.toMatchObject({ code: "approval_unavailable" });
	});
});
