// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The link an agent prints (approvals final design 2026-12-26 §12 PR 6): a request that is approved
// only in the full review opens on its review; any other on the inbox with it open. Only the ROUTE is
// chosen here — deciding stays in the console either way.

import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => db.current }));
const enterprise = vi.hoisted((): EnterpriseSlot => ({ current: null }));
vi.mock("@/lib/approvals/enterprise-policy", () => ({ enterpriseAgentPolicy: async () => enterprise.current }));

import { requestReviewKind } from "@/lib/approvals/full-review";
import { approvePathForOrg } from "@/lib/approvals/http";
import { applyApprovals, jobs, orgAgentPolicy, organization, projectEnvironments } from "@/lib/db/schema";
import { type EnterpriseSlot, fakeEnterprisePolicy } from "./fake-enterprise-policy";
import { fakeExecutor } from "./fake-executor";

const ORG = "00000000-0000-4000-8000-0000000000aa";
const ID = "00000000-0000-4000-8000-000000000050";

/** A stored request; `over` overrides it. */
function row(over: Record<string, unknown> = {}) {
	return { org_id: ORG, operation: "deploy", status: "pending", project_id: "p", environment_id: "e", plan_job_id: "plan", ...over };
}

/** A plan job whose plan creates `n` resources. */
const planOf = (n: number) => [
	{
		execution_metadata: {
			plan_result: {
				resource_changes: Array.from({ length: n }, (_, i) => ({ type: "aws_s3_bucket", name: `b${i}`, address: `aws_s3_bucket.b${i}`, change: { actions: ["create"] } })),
			},
		},
	},
];

/** The reads, in order, for a request on a `stage` environment whose plan touches `resources`. */
function reads(opts: { stage?: string; resources?: number; secondPerson?: boolean; approval?: Record<string, unknown> | null } = {}) {
	return fakeExecutor(
		new Map<unknown, unknown[][]>([
			[organization, [[{ slug: "acme" }]]],
			[applyApprovals, [opts.approval === null ? [] : [row(opts.approval)]]],
			[jobs, [planOf(opts.resources ?? 4)]],
			[projectEnvironments, [[{ stage: opts.stage ?? "staging", name: opts.stage ?? "staging" }]]],
			[
				orgAgentPolicy,
				[
					opts.secondPerson
						? [{ agent_access_enabled: true, agents_may_not_apply_to_production: false, require_different_approver: true, approval_ttl_minutes: 60 }]
						: [],
				],
			],
		]),
	);
}

beforeEach(() => {
	enterprise.current = null;
});

describe("the link a request is handed out with", () => {
	it("an ordinary request opens on the inbox, with it open", async () => {
		db.current = reads().db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals?selected=${ID}`);
	});

	it("a destroy opens on its full review", async () => {
		db.current = reads({ approval: { operation: "destroy" } }).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals/${ID}`);
	});

	it("a plan over 25 resources opens on its full review; exactly 25 does not", async () => {
		db.current = reads({ resources: 26 }).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals/${ID}`);
		db.current = reads({ resources: 25 }).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals?selected=${ID}`);
	});

	it("production under the second-approver rule opens on its full review", async () => {
		enterprise.current = fakeEnterprisePolicy(true).policy;
		db.current = reads({ stage: "production", secondPerson: true }).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals/${ID}`);
	});

	it("production without the rule (or without the entitlement) opens on the inbox", async () => {
		enterprise.current = fakeEnterprisePolicy(false).policy;
		db.current = reads({ stage: "production", secondPerson: true }).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals?selected=${ID}`);
	});

	it("a request it cannot read (another org's id) falls back to the inbox path, naming nothing new", async () => {
		db.current = reads({ approval: null }).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/acme/~/approvals?selected=${ID}`);
	});

	it("an org with no slug keeps the legacy path, which redirects", async () => {
		db.current = fakeExecutor(new Map<unknown, unknown[][]>([[organization, [[]]]])).db;
		expect(await approvePathForOrg(ORG, ID)).toBe(`/approvals/${ID}`);
	});
});

describe("requestReviewKind", () => {
	it("a decided request has no Approve to move", async () => {
		expect(await requestReviewKind(fakeExecutor().db, { ...row(), operation: "destroy", status: "approved" })).toBeNull();
	});

	it("a project delete is a destroy, without reading anything", async () => {
		expect(await requestReviewKind(fakeExecutor().db, { ...row(), operation: "delete_project", status: "pending" })).toBe("destroy");
	});
});
