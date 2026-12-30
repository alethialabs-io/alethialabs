// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The drain's decisions, with the database scripted: which tuple write each row kind makes, when a
// failing row is parked rather than retried, and who is alerted. The SQL itself (the claim, the
// triggers, the parking update) runs against real Postgres in tests/integration/tuple-repair-queue.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db";

const h = vi.hoisted(() => ({
	sync: {
		syncScopedGrant: vi.fn(async () => undefined),
		removeScopedGrant: vi.fn(async () => undefined),
		syncTeamMember: vi.fn(async () => undefined),
		removeTeamMember: vi.fn(async () => undefined),
		syncHierarchyEdge: vi.fn(async () => undefined),
		removeHierarchyEdge: vi.fn(async () => undefined),
	},
	alerts: [] as { orgId: string; key: string }[],
}));

vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => h.sync }));
vi.mock("@/lib/alerts/emit", () => ({
	emitAlertEventSafe: (orgId: string, key: string) => {
		h.alerts.push({ orgId, key });
	},
}));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn() } }));

import {
	drainTupleRepairs,
	REPAIR_BATCH,
	REPAIR_PARK_ATTEMPTS,
	REPAIR_PASS_BUDGET_MS,
	resetTupleRepairWarnings,
	type TupleRepairRow,
} from "@/lib/authz/tuple-repair";
import { log } from "@/lib/observability/log";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const TEAM = "55555555-5555-4555-8555-555555555555";
const CHILD = "66666666-6666-4666-8666-666666666666";
const PARENT = "77777777-7777-4777-8777-777777777777";

/** A claimed row; `over` changes its kind and fields. */
function row(over: Partial<TupleRepairRow>): TupleRepairRow {
	return {
		id: "r-1",
		kind: "sync",
		org_id: ORG,
		principal_type: "user",
		principal_id: USER,
		effect: "deny",
		role_id: null,
		permission_key: "project:destroy",
		permission_keys: [],
		resource_type: "org",
		resource_id: null,
		parent_type: null,
		parent_id: null,
		attempts: 1,
		...over,
	};
}

/**
 * A database whose `execute` answers from `answers` in call order, recording each call; any call past
 * the script answers no rows.
 */
function scriptedDb(answers: unknown[][]): { db: Db; calls: number } {
	const state = { calls: 0 };
	const execute = vi.fn(async () => {
		const answer = answers[state.calls] ?? [];
		state.calls += 1;
		return answer;
	});
	const db = { execute } as never as Db;
	return { db, get calls() { return state.calls; } };
}

beforeEach(() => {
	vi.clearAllMocks();
	h.alerts = [];
	delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
	delete process.env.ALETHIA_DEPLOYMENT_MODE;
	resetTupleRepairWarnings();
});

/** A full claim: {@link REPAIR_BATCH} grant rows, each answered by one delete. */
function fullBatch(): unknown[][] {
	const rows = Array.from({ length: REPAIR_BATCH }, (_, i) => row({ id: `r-${i}` }));
	return [rows, ...rows.map(() => [])];
}

describe("drainTupleRepairs — a backlog", () => {
	it("keeps claiming while batches come back full, then stops at the first short one", async () => {
		// full batch · full batch · one row and its delete · late alerts
		const script = [...fullBatch(), ...fullBatch(), [row({ id: "last" })], [], []];
		const result = await drainTupleRepairs(scriptedDb(script).db);
		expect(result.repaired).toBe(REPAIR_BATCH * 2 + 1);
		expect(h.sync.syncScopedGrant).toHaveBeenCalledTimes(REPAIR_BATCH * 2 + 1);
	});

	it("stops claiming once the pass has used its time budget, backlog or not", async () => {
		let t = 0;
		// Each reading of the clock is a whole budget later than the one before.
		const clock = () => {
			const at = t;
			t += REPAIR_PASS_BUDGET_MS;
			return at;
		};
		// full batch · late alerts: a second claim would read the late-alert answer as a short batch
		const scripted = scriptedDb([...fullBatch(), []]);
		const result = await drainTupleRepairs(scripted.db, clock);
		expect(result.repaired).toBe(REPAIR_BATCH);
		expect(scripted.calls).toBe(REPAIR_BATCH + 2);
	});
});

describe("drainTupleRepairs — what each row kind writes", () => {
	it("a team_member row writes the membership when it exists and deletes it when not", async () => {
		const member = row({ kind: "team_member", effect: null, resource_type: "team", resource_id: TEAM });
		// claim · exists? yes · delete row · late alerts
		await drainTupleRepairs(scriptedDb([[member], [{ "?column?": 1 }], [], []]).db);
		expect(h.sync.syncTeamMember).toHaveBeenCalledWith(TEAM, USER);
		// claim · exists? no · delete row · late alerts
		await drainTupleRepairs(scriptedDb([[member], [], [], []]).db);
		expect(h.sync.removeTeamMember).toHaveBeenCalledWith(TEAM, USER);
	});

	it("an edge row writes the parent tuple when the edge exists and deletes it when not", async () => {
		const edge = row({
			kind: "edge",
			org_id: null,
			principal_type: null,
			principal_id: null,
			effect: null,
			resource_type: "project",
			resource_id: CHILD,
			parent_type: "org",
			parent_id: PARENT,
		});
		const want = { childType: "project", childId: CHILD, parentType: "org", parentId: PARENT };
		await drainTupleRepairs(scriptedDb([[edge], [{ "?column?": 1 }], [], []]).db);
		expect(h.sync.syncHierarchyEdge).toHaveBeenCalledWith(want);
		await drainTupleRepairs(scriptedDb([[edge], [], [], []]).db);
		expect(h.sync.removeHierarchyEdge).toHaveBeenCalledWith(want);
	});

	it("a grant row syncs or removes its grant", async () => {
		await drainTupleRepairs(scriptedDb([[row({})], [], []]).db);
		expect(h.sync.syncScopedGrant).toHaveBeenCalledTimes(1);
		await drainTupleRepairs(scriptedDb([[row({ kind: "remove" })], [], []]).db);
		expect(h.sync.removeScopedGrant).toHaveBeenCalledTimes(1);
	});
});

describe("drainTupleRepairs — failures, parking and alerts", () => {
	it("a failure below the limit is retried later; at the limit the row is parked and the operator alerted", async () => {
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "operator-org";
		h.sync.syncScopedGrant.mockRejectedValue(new Error("store down"));

		const retried = await drainTupleRepairs(scriptedDb([[row({ attempts: 2 })], [], []]).db);
		expect(retried).toEqual({ repaired: 0, failed: 1, parked: 0, alerted: 0 });
		expect(h.alerts).toEqual([]);

		// claim · park update · late alerts · parked count
		const parked = await drainTupleRepairs(
			scriptedDb([[row({ attempts: REPAIR_PARK_ATTEMPTS })], [], [], [{ n: 3 }]]).db,
		);
		expect(parked).toEqual({ repaired: 0, failed: 1, parked: 1, alerted: 0 });
		expect(h.alerts).toEqual([{ orgId: "operator-org", key: "system.platform.authz_repair_overdue" }]);
	});

	it("an overdue row alerts its org and the operator; a row with no org alerts the operator only", async () => {
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "operator-org";
		// claim (nothing) · late alerts · parked count
		await drainTupleRepairs(scriptedDb([[], [{ org_id: ORG, n: 2 }, { org_id: null, n: 1 }], [{ n: 0 }]]).db);
		expect(h.alerts).toEqual([
			{ orgId: ORG, key: "authz.grant.revoke" },
			{ orgId: "operator-org", key: "system.platform.authz_repair_overdue" },
		]);
	});

	it("a hosted deployment with no operator org says so loudly, once per process", async () => {
		process.env.ALETHIA_DEPLOYMENT_MODE = "hosted";
		await drainTupleRepairs(scriptedDb([[], []]).db);
		await drainTupleRepairs(scriptedDb([[], []]).db);
		const warnings = vi
			.mocked(log.error)
			.mock.calls.filter(([message]) => String(message).includes("ALETHIA_PLATFORM_ALERT_ORG_ID is unset"));
		expect(warnings).toHaveLength(1);
	});

	it("a self-managed deployment, or a hosted one with an operator org, does not warn", async () => {
		await drainTupleRepairs(scriptedDb([[], []]).db);
		process.env.ALETHIA_DEPLOYMENT_MODE = "hosted";
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "operator-org";
		await drainTupleRepairs(scriptedDb([[], []]).db);
		expect(vi.mocked(log.error)).not.toHaveBeenCalled();
	});

	it("without an operator org, only the organization is alerted", async () => {
		await drainTupleRepairs(scriptedDb([[], [{ org_id: ORG, n: 1 }], [{ n: 0 }]]).db);
		expect(h.alerts).toEqual([{ orgId: ORG, key: "authz.grant.revoke" }]);
	});
});
