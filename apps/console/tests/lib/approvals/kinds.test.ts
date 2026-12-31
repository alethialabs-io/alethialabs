// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The approval kinds registry (beta seams, #10663): every approval operation is a registered kind, each
// name is registered once, and the stubs the beta lanes fill are there.

import { describe, expect, it } from "vitest";
import { APPROVAL_KINDS, approvalKind } from "@/lib/approvals/kinds";
import { APPROVAL_OPERATIONS } from "@/lib/approvals/types";

describe("the approval kinds registry", () => {
	it("registers a kind for every approval operation", () => {
		for (const operation of APPROVAL_OPERATIONS) expect(approvalKind(operation)?.name).toBe(operation);
	});

	it("registers each name once", () => {
		const names = APPROVAL_KINDS.map((kind) => kind.name);
		expect(new Set(names).size).toBe(names.length);
	});

	it("holds the stubs the beta lanes fill", () => {
		const names = APPROVAL_KINDS.map((kind) => kind.name);
		for (const stub of [
			"release_rule",
			"rollback_emergency",
			"restart",
			"cluster_upgrade",
			"restore",
			"restore_switch",
			"restore_drill",
		]) {
			expect(names).toContain(stub);
		}
	});

	it("keeps the plan check a deploy and a destroy had in requestApproval", () => {
		const applyPlan = { id: "p1", destroy_plan: false };
		const destroyPlan = { id: "p2", destroy_plan: true };
		expect(approvalKind("deploy")?.planRefusal?.(applyPlan)).toBeNull();
		expect(approvalKind("deploy")?.planRefusal?.(destroyPlan)).toContain("is a destroy plan");
		expect(approvalKind("destroy")?.planRefusal?.(destroyPlan)).toBeNull();
		expect(approvalKind("destroy")?.planRefusal?.(applyPlan)).toContain("is not a destroy plan");
		expect(approvalKind("release")?.planRefusal).toBeUndefined();
		expect(approvalKind("delete_project")?.planRefusal).toBeUndefined();
	});

	it("asks for a typed confirmation on a destroy and a project delete only", () => {
		expect(approvalKind("destroy")?.decisionConfirmation?.mismatchMessage).toBe(
			"Type the environment's name to approve its destroy.",
		);
		expect(approvalKind("delete_project")?.decisionConfirmation?.mismatchMessage).toBe(
			"Type the project's name to approve deleting it.",
		);
		expect(approvalKind("deploy")?.decisionConfirmation).toBeUndefined();
		expect(approvalKind("release")?.decisionConfirmation).toBeUndefined();
	});
});
