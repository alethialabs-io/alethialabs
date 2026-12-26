// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { type ApplyChanges, buildJobChanges, type DriftChanges, type JobChangesInput, MAX_ATTRIBUTES_PER_RESOURCE, type PlanChanges, verificationOf } from "@/lib/jobs/changes";

/** A resource change as the runner stores it in `plan_result`. */
function rc(address: string, actions: string[], change: { [key: string]: unknown } = {}) {
	return { address, type: address.split(".")[0], change: { actions, ...change } };
}

/** The builder's input for one job. */
function input(job: Partial<JobChangesInput["job"]>, rest: Partial<Omit<JobChangesInput, "job">> = {}): JobChangesInput {
	return {
		job: { job_type: "PLAN", status: "SUCCESS", destroy_plan: false, execution_metadata: {}, ...job },
		plan: null,
		appliedBy: null,
		baseline: null,
		...rest,
	};
}

/** Builds a plan's changes, failing the test when the answer is not a plan. */
function plan(meta: unknown, job: Partial<JobChangesInput["job"]> = {}): PlanChanges {
	const out = buildJobChanges(input({ execution_metadata: meta, ...job }));
	if (out?.kind !== "plan") throw new Error(`expected a plan, got ${out?.kind ?? "null"}`);
	return out;
}

describe("buildJobChanges — a plan", () => {
	it("groups the resources Destroy, Replace, Create, Update and drops no-ops and reads", () => {
		const out = plan({
			plan_result: {
				resource_changes: [
					rc("aws_s3_bucket.a", ["update"]),
					rc("aws_vpc.main", ["create"]),
					rc("aws_db_instance.old", ["delete"]),
					rc("aws_iam_role.r", ["no-op"]),
					rc("data_x.y", ["read"]),
					rc("hcloud_server.w", ["delete", "create"]),
				],
			},
		});
		expect(out.resources.map((r) => [r.address, r.kind])).toEqual([
			["aws_db_instance.old", "delete"],
			["hcloud_server.w", "replace"],
			["aws_vpc.main", "create"],
			["aws_s3_bucket.a", "update"],
		]);
	});

	it("lists planned values by path, marks unknown ones, and has no Before column without before-values", () => {
		const out = plan({
			plan_result: {
				resource_changes: [
					rc("aws_vpc.main", ["create"], {
						after: { cidr_block: "10.0.0.0/16", tags: { Name: "main" }, subnets: ["a"] },
						after_unknown: { id: true, arn: true },
					}),
				],
			},
		});
		expect(out.beforeKnown).toBe(false);
		const rows = out.resources[0].attributes;
		expect(rows.map((r) => r.path)).toEqual(["cidr_block", "tags.Name", "subnets[0]", "id", "arn"]);
		expect(rows[0]).toEqual({ path: "cidr_block", before: null, after: { state: "value", text: "10.0.0.0/16" }, changed: false });
		expect(rows.find((r) => r.path === "id")?.after).toEqual({ state: "unknown" });
	});

	it("says hidden for a sensitive path and never carries a value for it", () => {
		const out = plan({
			plan_result: {
				resource_changes: [
					rc("hcloud_server.w", ["update"], {
						before: { image: "debian-12", server_type: "cpx31" },
						after: { image: "debian-13", server_type: "cpx31" },
						sensitive_paths: ["user_data"],
						changed_paths: ["image"],
					}),
				],
			},
		});
		expect(out.beforeKnown).toBe(true);
		const rows = out.resources[0].attributes;
		// Changed first.
		expect(rows[0]).toEqual({
			path: "image",
			before: { state: "value", text: "debian-12" },
			after: { state: "value", text: "debian-13" },
			changed: true,
		});
		const hidden = rows.find((r) => r.path === "user_data");
		expect(hidden?.after).toEqual({ state: "sensitive" });
		expect(hidden?.before).toEqual({ state: "sensitive" });
		expect(rows.find((r) => r.path === "server_type")?.changed).toBe(false);
	});

	it("renders odd keys and long values safely, and cuts a table at its cap", () => {
		const after: { [key: string]: unknown } = { "odd key": "x".repeat(500) };
		for (let i = 0; i < MAX_ATTRIBUTES_PER_RESOURCE + 5; i++) after[`k${i}`] = i;
		const out = plan({ plan_result: { resource_changes: [rc("x.y", ["create"], { after })] } });
		const res = out.resources[0];
		expect(res.attributes[0].path).toBe('["odd key"]');
		const first = res.attributes[0].after;
		expect(first.state === "value" && first.text.length).toBe(240);
		expect(res.attributes).toHaveLength(MAX_ATTRIBUTES_PER_RESOURCE);
		expect(res.attributesTruncated).toBe(true);
	});

	it("names what forces a replacement", () => {
		const out = plan({
			plan_result: { resource_changes: [rc("hcloud_server.w", ["delete", "create"], { replace_paths: [["image"], ["network", 0, "ip"]] })] },
		});
		expect(out.resources[0].replacedBy).toEqual(["image", "network[0].ip"]);
	});

	it("records identity only for a destroy plan, with no cost and no verification", () => {
		const out = plan(
			{
				plan_result: { resource_changes: [rc("aws_vpc.main", ["delete"], { before: { cidr_block: "10.0.0.0/16" } })] },
				verify_result: { catalog_version: "1", controls: [{ id: "C1", title: "t", status: "pass" }] },
			},
			{ destroy_plan: true },
		);
		expect(out.destroyPlan).toBe(true);
		expect(out.resources[0].attributes).toEqual([]);
		expect(out.verification).toBeNull();
		expect(out.cost).toBeNull();
	});

	it("prices the plan now → after from the breakdown, and each resource it prices", () => {
		const out = plan({
			plan_result: { resource_changes: [rc("aws_vpc.main", ["create"]), rc("aws_db_instance.db", ["create"])] },
			cost_breakdown: {
				currency: "USD",
				totalMonthlyCost: "120",
				diffTotalMonthlyCost: "20",
				projects: [{ breakdown: { resources: [{ name: "aws_db_instance.db", resourceType: "aws_db_instance", monthlyCost: "20" }] } }],
			},
		});
		expect(out.cost).toEqual({ currency: "USD", now: 100, after: 120, delta: 20 });
		expect(out.resources.find((r) => r.address === "aws_db_instance.db")?.monthlyCost).toBe(20);
		expect(out.resources.find((r) => r.address === "aws_vpc.main")?.monthlyCost).toBeNull();
	});

	it("carries the deploy that applied it, and is null for a plan that did not succeed", () => {
		const ref = { id: "d-1", status: "SUCCESS", created_at: null };
		const out = buildJobChanges(input({ execution_metadata: { plan_result: { resource_changes: [] } } }, { appliedBy: ref }));
		expect(out?.kind === "plan" && out.appliedBy).toEqual(ref);
		expect(buildJobChanges(input({ status: "FAILED" }))).toBeNull();
	});
});

describe("verificationOf", () => {
	it("lists failures, warnings and could-not-check before the passes, with counts", () => {
		const v = verificationOf({
			catalog_version: "2026.12",
			controls: [
				{ id: "P", title: "passes", status: "pass" },
				{ id: "N", title: "not checked", status: "not_evaluable", coverage: "no IAM in plan" },
				{ id: "F", title: "fails", status: "fail", findings: [{ address: "a", message: "public bucket" }] },
				{ id: "W", title: "warns", status: "warn" },
			],
		});
		expect(v?.controls.map((c) => c.id)).toEqual(["F", "W", "N", "P"]);
		expect(v?.controls[0].note).toBe("public bucket");
		expect(v?.controls[2].note).toBe("no IAM in plan");
		expect(v?.counts).toEqual({ fail: 1, warn: 1, notEvaluable: 1, pass: 1 });
		expect(v?.phase).toBe("plan");
	});

	it("is null for no report or an empty one", () => {
		expect(verificationOf(undefined)).toBeNull();
		expect(verificationOf({ catalog_version: "1", controls: [] })).toBeNull();
	});
});

describe("buildJobChanges — a deploy", () => {
	const planRow = {
		id: "plan-1",
		status: "SUCCESS",
		created_at: "2026-12-26T10:00:00.000Z",
		execution_metadata: { plan_result: { resource_changes: [rc("a.one", ["create"]), rc("a.two", ["create"]), rc("a.three", ["update"])] } },
	};

	/** Builds a deploy's changes. */
	function deploy(status: string, meta: unknown = {}): ApplyChanges {
		const out = buildJobChanges(input({ job_type: "DEPLOY", status, execution_metadata: meta }, { plan: planRow }));
		if (out?.kind !== "apply") throw new Error("expected an apply");
		return out;
	}

	it("marks every planned change applied when the deploy succeeded", () => {
		const out = deploy("SUCCESS");
		expect(out.outcome).toBe("succeeded");
		expect(out.applied).toBe(3);
		expect(out.resources.every((r) => r.apply?.state === "applied")).toBe(true);
		expect(out.plan).toEqual({ id: "plan-1", status: "SUCCESS", created_at: "2026-12-26T10:00:00.000Z" });
	});

	it("reads each resource's state from the runner's apply record on a failure", () => {
		const out = deploy("FAILED", {
			apply_result: {
				resources: [
					{ address: "a.one", state: "applied" },
					{ address: "a.two", state: "failed", error: "quota exceeded" },
					{ address: "a.three", state: "pending" },
				],
			},
		});
		expect(out.applied).toBe(1);
		expect(out.resources.map((r) => [r.address, r.apply?.state])).toEqual([
			["a.one", "applied"],
			["a.two", "failed"],
			["a.three", "not_reached"],
		]);
		expect(out.resources[1].apply?.error).toBe("quota exceeded");
	});

	it("marks the first change a cancel never reached as where it stopped", () => {
		const out = deploy("CANCELLED", {
			apply_result: { resources: [{ address: "a.one", state: "applied" }, { address: "a.two", state: "pending" }, { address: "a.three", state: "pending" }] },
		});
		expect(out.resources.map((r) => r.apply?.state)).toEqual(["applied", "stopped", "not_reached"]);
	});

	it("shows a running apply as applying and waiting", () => {
		const out = deploy("PROCESSING", {
			apply_result: { resources: [{ address: "a.one", state: "applied" }, { address: "a.two", state: "applying" }, { address: "a.three", state: "pending" }] },
		});
		expect(out.resources.map((r) => r.apply?.state)).toEqual(["applied", "applying", "waiting"]);
	});

	it("says nothing per resource when the runner recorded no progress", () => {
		const out = deploy("FAILED");
		expect(out.applied).toBeNull();
		expect(out.resources.every((r) => r.apply === null)).toBe(true);
	});

	it("keeps only a post-apply report as the deploy's checks", () => {
		const controls = [{ id: "C", title: "t", status: "pass" }];
		expect(deploy("SUCCESS", { verify_result: { catalog_version: "1", controls } }).verification).toBeNull();
		expect(deploy("SUCCESS", { verify_result: { catalog_version: "1", controls, phase: "applied" } }).verification?.phase).toBe("applied");
	});

	it("is null for a deploy that has not started", () => {
		expect(buildJobChanges(input({ job_type: "DEPLOY", status: "QUEUED" }, { plan: planRow }))).toBeNull();
	});
});

describe("buildJobChanges — a drift check", () => {
	it("lists the drifted resources by path and the dismissed differences with their reasons", () => {
		const baseline = { id: "d-1", status: "SUCCESS", created_at: null };
		const out: DriftChanges | null = (() => {
			const r = buildJobChanges(
				input(
					{
						job_type: "DETECT_DRIFT",
						execution_metadata: {
							drift_posture: {
								in_sync: false,
								drifted: 2,
								details: [
									{ address: "aws_sg.web", type: "aws_sg", kind: "modified", attributes: ["ingress[0].cidr_blocks"] },
									{ address: "aws_s3_bucket.logs", type: "aws_s3_bucket", kind: "deleted" },
								],
								normalized_details: [{ address: "aws_eks_node_group.ng", attributes: ["scaling_config"], reason: "kubernetes_owned" }],
								unmanaged: 0,
								unmanaged_known: false,
							},
						},
					},
					{ baseline },
				),
			);
			return r?.kind === "drift" ? r : null;
		})();
		expect(out?.drifted).toEqual([
			{ address: "aws_sg.web", type: "aws_sg", kind: "modified", attributes: ["ingress[0].cidr_blocks"] },
			{ address: "aws_s3_bucket.logs", type: "aws_s3_bucket", kind: "deleted", attributes: [] },
		]);
		expect(out?.dismissed).toEqual([{ address: "aws_eks_node_group.ng", attributes: ["scaling_config"], reason: "kubernetes_owned" }]);
		expect(out?.unmanagedKnown).toBe(false);
		expect(out?.baseline).toEqual(baseline);
	});

	it("is null for a probe or a scan", () => {
		expect(buildJobChanges(input({ job_type: "PROBE_CLUSTER" }))).toBeNull();
	});
});
