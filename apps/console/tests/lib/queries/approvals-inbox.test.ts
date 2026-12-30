// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The inbox's server-side tab split and merge (approvals final design 2026-12-26 §9 items 3–5), with
// its reads replaced: which waiting tab a row is in and why, how plan approvals and access changes
// merge under one order, how Decided merges newest first, how the cursor advances past a full scan,
// and what the first page says about the viewer. The SQL runs against Postgres in
// tests/integration/approvals-inbox.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	plans: [] as unknown[],
	access: [] as unknown[],
	denied: new Set<string>(),
	mayView: true,
	mayDecide: true,
	accessBlock: null as null | { reason: string; message: string },
	listAccessible: [] as string[],
	planCalls: [] as { limit: number }[],
}));

vi.mock("@/lib/queries/approvals", () => ({
	selectApprovalItems: async (_tx: unknown, _org: string, _where: unknown, _order: unknown, limit: number) => {
		h.planCalls.push({ limit });
		return h.plans;
	},
	approvalFacets: async () => ({
		status: [{ value: "pending", label: null, count: 2 }],
		operation: [{ value: "deploy", label: null, count: 2 }],
		credential: [{ value: "cli_session", label: null, count: 2 }],
		environment: [],
	}),
	emptyFacets: () => ({ status: [{ value: "pending", label: null, count: 0 }], operation: [], credential: [], environment: [] }),
	filterConditions: () => [],
	scopeConditions: () => [],
}));
vi.mock("@/lib/approvals/access-change/read", () => ({
	listAccessChangesForInbox: async () => h.access,
	accessChangeFacetCounts: async () => new Map([["agent_oauth", 1]]),
}));
vi.mock("@/lib/approvals/access-change/decide", () => ({
	accessChangeApproveBlock: async () => h.accessBlock,
	mayDecideAccessChanges: async () => h.mayDecide,
	mayViewAccessChanges: async () => h.mayView,
}));
vi.mock("@/lib/approvals/context", () => ({
	readAgentPolicy: async () => ({
		agentAccessEnabled: true,
		agentsMayNotApplyToProduction: true,
		requireDifferentApprover: false,
		allowedOauthClientIds: null,
		approvalTtlMinutes: 60,
	}),
	readProjectTarget: async () => ({ stage: "production", name: "billing" }),
	readApprovalTarget: async () => null,
}));
vi.mock("@/lib/approvals/enterprise-policy", () => ({ enterpriseAgentPolicy: async () => null }));
vi.mock("@/lib/approvals/deciders", () => ({
	decidersFor: async (_a: unknown, questions: { key: string }[]) =>
		new Map(questions.map((q) => [q.key, { names: ["Dana Petrova"], more: 1, partial: false, viewerAt: null, refused: null }])),
}));
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		bulkCheck: async (_a: unknown, checks: { resource: { id?: string } }[]) =>
			checks.map((c) => ({ allowed: !(c.resource.id && h.denied.has(c.resource.id)) })),
		listAccessible: async () => h.listAccessible,
	}),
}));

import type { Actor } from "@/lib/authz/types";
import { queryInboxPage, WAITING_SCAN } from "@/lib/queries/approvals-inbox";
import { decodeKeysetAscCursor } from "@/lib/queries/keyset";
import { untouchableTx } from "../approvals/fake-executor";

const ACTOR: Actor = { credential: "session", userId: "u-maya", orgId: "org" };

/** A waiting plan approval as the rows read returns it; `over` replaces fields. */
function plan(id: string, expiresInMin: number, over: Record<string, unknown> = {}) {
	return {
		id,
		status: "pending",
		operation: "deploy",
		project_id: "p-checkout",
		project_name: "checkout-api",
		environment_id: "e1",
		environment_name: "staging",
		environment_stage: "staging",
		plan_job_id: "j1",
		digest_prefix: "91fe3a07",
		requester_user_id: "u-jonas",
		requester_name: "Jonas Weber",
		requester_credential: "cli_session",
		requester_credential_name: null,
		requester_credential_ref: null,
		requester_credential_icon: null,
		created_at: new Date(Date.parse("2026-12-26T13:00:00.000Z") - expiresInMin * 1000).toISOString(),
		expires_at: new Date(Date.parse("2026-12-26T14:00:00.000Z") + expiresInMin * 60_000).toISOString(),
		decided_at: null,
		approver_user_id: null,
		approver_name: null,
		consumed_job_id: null,
		plan_counts: { create: 1, update: 0, replace: 0, delete: 0 },
		verify_verdict: "pass",
		verify_warnings: 0,
		outcome: null,
		...over,
	};
}

/** A waiting access change; `over` replaces fields. */
function change(id: string, expiresInMin: number, over: Record<string, unknown> = {}) {
	return {
		id,
		feature: "sso_policy",
		feature_label: "Enforced single sign-on",
		tool: "request_sso_policy_change",
		summary: "Turn enforced single sign-on on.",
		change: { enforced: true },
		digest_prefix: "cccccccc",
		status: "pending",
		note: null,
		requester_user_id: "u-maya",
		requester_name: "Maya Chen",
		requester_credential: "agent_oauth",
		requester_credential_ref: "client",
		requester_credential_name: "Claude Code",
		requester_credential_icon: null,
		approver_name: null,
		created_at: "2026-12-26T13:30:00.000Z",
		expires_at: new Date(Date.parse("2026-12-26T14:00:00.000Z") + expiresInMin * 60_000).toISOString(),
		decided_at: null,
		decision_reason: null,
		outcome: null,
		applied_at: null,
		...over,
	};
}

/** A uuid ending in `n`: cursors carry uuids only. */
function uuid(n: number): string {
	return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** One page of `view` for ACTOR. */
function page(view: "mine" | "others" | "decided", cursor?: string, limit = 50) {
	const position = cursor ? (decodeKeysetAscCursor(cursor) ?? undefined) : undefined;
	return queryInboxPage(untouchableTx(), ACTOR, ["p-checkout", "p-billing"], view, {}, { cursor: position, limit });
}

beforeEach(() => {
	h.plans = [];
	h.access = [];
	h.denied = new Set();
	h.mayView = true;
	h.mayDecide = true;
	h.accessBlock = null;
	h.listAccessible = [];
	h.planCalls = [];
});

describe("the waiting tabs", () => {
	it("merges plan approvals and access changes soonest expiry first", async () => {
		h.plans = [plan("a-late", 50), plan("a-soon", 9)];
		h.access = [change("c-mid", 30)];
		const p = await page("mine");
		expect(p.rows.map((r) => r.id)).toEqual(["a-soon", "c-mid", "a-late"]);
		expect(p.rows.every((r) => r.tab === "mine")).toBe(true);
		expect(p.nextCursor).toBeNull();
	});

	it("puts a project the viewer may not decide On others, with who can", async () => {
		h.plans = [plan("a-mine", 10), plan("a-billing", 20, { project_id: "p-billing" })];
		h.denied = new Set(["p-billing"]);
		const others = await page("others");
		expect(others.rows.map((r) => r.id)).toEqual(["a-billing"]);
		expect(others.rows[0]?.deciders).toEqual({ names: ["Dana Petrova"], more: 1, partial: false, viewerAt: null, refused: null });
		const mine = await page("mine");
		expect(mine.rows.map((r) => r.id)).toEqual(["a-mine"]);
		expect(mine.rows[0]?.deciders).toBeNull();
	});

	it("keeps a rule-blocked request Waiting on you, with its block", async () => {
		h.plans = [plan("a-prod", 10, { environment_stage: "production", requester_credential: "agent_oauth", requester_credential_ref: "client" })];
		const p = await page("mine");
		expect(p.rows[0]?.block).toBe("agents_not_on_production");
		// A blocked request has no Approve to move into the full review.
		expect(p.rows[0]?.review_kind).toBeNull();
	});

	it("marks a destroy and a big plan for the full review", async () => {
		h.plans = [plan("a-destroy", 10, { operation: "destroy" }), plan("a-big", 20, { plan_counts: { create: 20, update: 10, replace: 1, delete: 1 } })];
		const p = await page("mine");
		expect(p.rows.map((r) => [r.id, r.review_kind])).toEqual([
			["a-destroy", "destroy"],
			["a-big", "big_plan"],
		]);
	});

	it("reads a project delete's stage from its project", async () => {
		h.plans = [plan("a-delete", 10, { operation: "delete_project", environment_id: null, environment_name: null, environment_stage: null, plan_job_id: null })];
		const p = await page("mine");
		expect(p.rows[0]?.review_kind).toBe("destroy");
	});

	it("drops a request whose plan moved: it waits on nobody", async () => {
		h.plans = [plan("a-replaced", 10, { status: "superseded" }), plan("a-live", 20)];
		expect((await page("mine")).rows.map((r) => r.id)).toEqual(["a-live"]);
	});

	it("puts everything On others for a viewer who is not a console person", async () => {
		h.plans = [plan("a1", 10)];
		h.mayDecide = false;
		const viewer: Actor = { ...ACTOR, credential: "service_token" };
		const p = await queryInboxPage(untouchableTx(), viewer, ["p-checkout"], "others", {}, { limit: 50 });
		expect(p.rows.map((r) => r.id)).toEqual(["a1"]);
		expect(p.facets?.viewerDecides).toBe(false);
	});

	it("puts an access change the viewer cannot decide, or their own under the rule, On others", async () => {
		h.access = [change("c1", 10)];
		h.accessBlock = { reason: "self_approval", message: "x" };
		expect((await page("others")).rows.map((r) => r.id)).toEqual(["c1"]);
		h.accessBlock = null;
		h.mayDecide = false;
		expect((await page("others")).rows.map((r) => r.id)).toEqual(["c1"]);
	});

	it("pages by an ascending cursor", async () => {
		const [a1, a2, a3] = [uuid(1), uuid(2), uuid(3)];
		h.plans = [plan(a1, 10), plan(a2, 20), plan(a3, 30)];
		const first = await page("mine", undefined, 2);
		expect(first.rows.map((r) => r.id)).toEqual([a1, a2]);
		expect(first.nextCursor).not.toBeNull();
		expect(decodeKeysetAscCursor(first.nextCursor ?? "")).toEqual({ at: plan(a2, 20).expires_at, id: a2 });
		// A later page carries no facets.
		const later = await page("mine", first.nextCursor ?? undefined, 2);
		expect(later.facets).toBeNull();
	});

	it("advances past a full scan that filled no page, so nothing past the bound is lost", async () => {
		h.plans = Array.from({ length: WAITING_SCAN }, (_, i) => plan(uuid(i + 1), i + 1, { project_id: "p-billing" }));
		h.denied = new Set(["p-billing"]);
		const p = await page("mine");
		expect(p.rows).toEqual([]);
		expect(decodeKeysetAscCursor(p.nextCursor ?? "")?.id).toBe(uuid(WAITING_SCAN));
		expect(h.planCalls[0]?.limit).toBe(WAITING_SCAN);
	});

	it("hides access changes from a viewer who may not see them", async () => {
		h.access = [change("c1", 10)];
		h.mayView = false;
		const p = await page("mine");
		expect(p.rows).toEqual([]);
		expect(p.facets?.operation.some((o) => o.value === "access")).toBe(false);
	});
});

describe("Decided", () => {
	it("merges both tables newest first, with no tab", async () => {
		h.plans = [plan("a-old", 0, { status: "rejected", created_at: "2026-12-26T10:00:00.000Z" })];
		h.access = [change("c-new", 0, { status: "applied", created_at: "2026-12-26T12:00:00.000Z" })];
		const p = await queryInboxPage(untouchableTx(), ACTOR, ["p-checkout"], "decided", {}, { limit: 50 });
		expect(p.rows.map((r) => r.id)).toEqual(["c-new", "a-old"]);
		expect(p.rows.every((r) => r.tab === null && r.deciders === null)).toBe(true);
	});

	it("cuts at the limit with a next cursor", async () => {
		h.plans = [
			plan("a1", 0, { status: "rejected", created_at: "2026-12-26T12:00:00.000Z" }),
			plan("a2", 0, { status: "rejected", created_at: "2026-12-26T11:00:00.000Z" }),
		];
		const p = await queryInboxPage(untouchableTx(), ACTOR, ["p-checkout"], "decided", {}, { limit: 1 });
		expect(p.rows.map((r) => r.id)).toEqual(["a1"]);
		expect(p.nextCursor).not.toBeNull();
	});
});

describe("the first page", () => {
	it("adds the access changes to the facets and says the viewer decides", async () => {
		h.mayDecide = false;
		h.listAccessible = ["p-checkout"];
		const p = await page("mine");
		expect(p.facets?.operation.find((o) => o.value === "access")?.count).toBe(1);
		expect(p.facets?.credential.map((o) => [o.value, o.count])).toEqual([
			["cli_session", 2],
			["agent_oauth", 1],
		]);
		expect(p.facets?.viewerDecides).toBe(true);
		expect(p.universeEmpty).toBe(false);
	});

	it("reads no plan rows for a viewer who may view no project", async () => {
		h.mayView = false;
		h.mayDecide = false;
		const p = await queryInboxPage(untouchableTx(), ACTOR, [], "mine", {}, { limit: 50 });
		expect(p.rows).toEqual([]);
		expect(h.planCalls).toEqual([]);
		expect(p.facets?.viewerDecides).toBe(false);
		expect(p.universeEmpty).toBe(true);
	});

	it("filters the operation to access changes only without reading plans", async () => {
		h.access = [change("c1", 10)];
		const p = await queryInboxPage(untouchableTx(), ACTOR, ["p-checkout"], "mine", { operation: ["access"] }, { limit: 50 });
		expect(p.rows.map((r) => r.id)).toEqual(["c1"]);
		expect(h.planCalls).toEqual([]);
	});

	it("admits no access change under an environment filter", async () => {
		h.access = [change("c1", 10)];
		const p = await queryInboxPage(
			untouchableTx(),
			ACTOR,
			["p-checkout"],
			"mine",
			{ environment: ["00000000-0000-4000-8000-000000000001"] },
			{ limit: 50 },
		);
		expect(p.rows).toEqual([]);
	});
});
