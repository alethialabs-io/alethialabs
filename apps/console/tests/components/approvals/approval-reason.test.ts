// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rail's reason line and short outcome (approvals final design 2026-12-26 §1): each says something
// only when there is something worth a line, and a decided row reads "what was decided → what happened".

import { describe, expect, it } from "vitest";
import { reasonLine, shortOutcome } from "@/components/approvals/approval-reason";
import type { InboxAccessRow, InboxApprovalRow } from "@/lib/queries/approvals-inbox";

/** A waiting staging deploy that changes one resource; `over` replaces fields. */
function plan(over: Partial<InboxApprovalRow> = {}): InboxApprovalRow {
	return {
		kind: "approval",
		tab: "mine",
		block: null,
		review_kind: null,
		deciders: null,
		id: "a1",
		status: "pending",
		operation: "deploy",
		project_id: "p1",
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
		created_at: "2026-12-26T13:00:00.000Z",
		expires_at: "2026-12-26T14:00:00.000Z",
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
function access(over: Partial<InboxAccessRow> = {}): InboxAccessRow {
	return {
		kind: "access",
		tab: "mine",
		block: null,
		review_kind: null,
		deciders: null,
		id: "c1",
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
		expires_at: "2026-12-26T14:00:00.000Z",
		decided_at: null,
		decision_reason: null,
		outcome: null,
		applied_at: null,
		...over,
	};
}

describe("reasonLine", () => {
	it("a small staging deploy has nothing worth a line", () => {
		expect(reasonLine(plan())).toBeNull();
	});

	it("names production, a plan over 25 resources, replaces, removes and warnings, in that order", () => {
		const row = plan({
			environment_stage: "production",
			plan_counts: { create: 20, update: 3, replace: 2, delete: 4 },
			verify_verdict: "warn",
			verify_warnings: 2,
		});
		expect(reasonLine(row)).toEqual({
			kind: "facts",
			facts: [
				{ key: "production" },
				{ key: "resources", count: 29 },
				{ key: "replaces", count: 2 },
				{ key: "removes", count: 4 },
				{ key: "warnings", count: 2 },
			],
		});
	});

	it("exactly 25 resources is not 'more than 25'", () => {
		expect(reasonLine(plan({ plan_counts: { create: 25, update: 0, replace: 0, delete: 0 } }))).toBeNull();
	});

	it("a warn verdict without a count still reads as one warning", () => {
		expect(reasonLine(plan({ verify_verdict: "warn" }))).toEqual({ kind: "facts", facts: [{ key: "warnings", count: 1 }] });
	});

	it("a destroy counts what it removes, or says 'every resource' when the plan is unread", () => {
		expect(reasonLine(plan({ operation: "destroy", plan_counts: { create: 0, update: 0, replace: 1, delete: 7 } }))).toEqual({
			kind: "destroy",
			count: 8,
		});
		expect(reasonLine(plan({ operation: "destroy", plan_counts: null }))).toEqual({ kind: "destroy", count: null });
	});

	it("a release and a project delete each say what cannot be undone", () => {
		expect(reasonLine(plan({ operation: "release" }))).toEqual({ kind: "release" });
		expect(reasonLine(plan({ operation: "delete_project" }))).toEqual({ kind: "delete_project" });
	});

	it("an access change shows its summary", () => {
		expect(reasonLine(access())).toEqual({ kind: "access", summary: "Turn enforced single sign-on on." });
	});

	it("a rule block on Waiting on you says you can still deny; the second-person rule is not a block line", () => {
		expect(reasonLine(plan({ block: "agent_access_disabled" }))).toEqual({ kind: "blocked" });
		expect(reasonLine(plan({ block: "self_approval" }))).toBeNull();
	});

	it("On others names who can decide, by the verb the request needs", () => {
		const deciders = { names: ["Dana Petrova", "Ivo Marinov"], more: 2, partial: false, viewerAt: null, refused: null };
		expect(reasonLine(plan({ tab: "others", operation: "delete_project", deciders }))).toEqual({
			kind: "deciders",
			access: "destroy",
			names: ["Dana Petrova", "Ivo Marinov"],
			more: 2,
			project: "checkout-api",
		});
		expect(reasonLine(access({ tab: "others", deciders }))).toMatchObject({ kind: "deciders", access: "access", project: null });
	});

	it("a decided row has no reason line", () => {
		expect(reasonLine(plan({ tab: null, status: "approved" }))).toBeNull();
	});
});

describe("shortOutcome", () => {
	it("a waiting row has none", () => {
		expect(shortOutcome(plan())).toBeNull();
		expect(shortOutcome(access())).toBeNull();
	});

	it("approved, then what the run did", () => {
		const outcome = (job_status: string) => ({
			job_id: "j2",
			job_status,
			job_started_at: null,
			job_completed_at: null,
			job_error: null,
			has_receipt: false,
		});
		expect(shortOutcome(plan({ status: "approved", tab: null }))).toEqual({ decision: "approved", after: "not_used_yet", failed: false });
		expect(shortOutcome(plan({ status: "consumed", tab: null, outcome: outcome("SUCCESS") }))).toEqual({
			decision: "approved",
			after: "succeeded",
			failed: false,
		});
		expect(shortOutcome(plan({ status: "consumed", tab: null, outcome: outcome("FAILED") }))).toEqual({
			decision: "approved",
			after: "job_failed",
			failed: true,
		});
		expect(shortOutcome(plan({ status: "consumed", tab: null, outcome: outcome("CANCELLED") }))?.after).toBe("cancelled");
		expect(shortOutcome(plan({ status: "consumed", tab: null, outcome: outcome("RUNNING") }))?.after).toBe("running");
	});

	it("denied, expired and replaced: nothing ran", () => {
		expect(shortOutcome(plan({ status: "rejected", tab: null }))).toEqual({ decision: "denied", after: "nothing_ran", failed: false });
		expect(shortOutcome(plan({ status: "expired", tab: null }))).toEqual({ decision: "expired", after: "nothing_ran", failed: false });
		expect(shortOutcome(plan({ status: "superseded", tab: null }))).toEqual({ decision: "replaced", after: "nothing_ran", failed: false });
	});

	it("an access change: applied, not applied (marked), or nothing changed", () => {
		expect(shortOutcome(access({ status: "applied", tab: null }))).toEqual({ decision: "approved", after: "applied", failed: false });
		expect(shortOutcome(access({ status: "failed", tab: null }))).toEqual({ decision: "approved", after: "not_applied", failed: true });
		expect(shortOutcome(access({ status: "rejected", tab: null }))).toEqual({ decision: "denied", after: "nothing_changed", failed: false });
	});
});
