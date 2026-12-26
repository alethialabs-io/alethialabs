// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The full review's attribute diffs (lib/plan/plan-diff.ts): actions by parse-plan's ladder, only
// changed attributes, sensitive values never shown, values known after apply said so, groups ordered
// with what cannot be undone first, and a malformed plan degrading to nothing rather than throwing.

import { describe, expect, it } from "vitest";
import { groupDiffs, planDiff, valueText } from "@/lib/plan/plan-diff";

/** One resource change. */
function rc(address: string, actions: string[], change: Record<string, unknown> = {}) {
	return { address, type: address.split(".")[0], change: { actions, ...change } };
}

describe("planDiff", () => {
	it("an update lists only what changes, in key order", () => {
		const [diff] = planDiff({
			resource_changes: [
				rc("aws_instance.web", ["update"], {
					before: { instance_type: "t3.small", ami: "ami-1", id: "i-1", tags: { a: "1" } },
					after: { instance_type: "t3.large", ami: "ami-1", id: "i-1", tags: { a: "2" } },
				}),
			],
		});
		expect(diff.action).toBe("update");
		expect(diff.attributes).toEqual([
			{ key: "instance_type", before: '"t3.small"', after: '"t3.large"', unknownAfter: false, sensitive: false },
			{ key: "tags", before: '{"a":"1"}', after: '{"a":"2"}', unknownAfter: false, sensitive: false },
		]);
	});

	it("a sensitive value is never shown, before or after", () => {
		const [diff] = planDiff({
			resource_changes: [
				rc("aws_db_instance.main", ["update"], {
					before: { password: "old-secret" },
					after: { password: "new-secret" },
					after_sensitive: { password: true },
				}),
			],
		});
		expect(diff.attributes).toEqual([{ key: "password", before: null, after: null, unknownAfter: false, sensitive: true }]);
		expect(JSON.stringify(diff)).not.toContain("secret");
	});

	it("a whole-value sensitive mark hides every attribute", () => {
		const [diff] = planDiff({
			resource_changes: [rc("x.y", ["create"], { before: null, after: { a: "1", b: "2" }, after_sensitive: true })],
		});
		expect(diff.attributes.every((a) => a.sensitive && a.after === null)).toBe(true);
	});

	it("a value known only after apply says so", () => {
		const [diff] = planDiff({
			resource_changes: [rc("aws_eip.ip", ["create"], { before: null, after: { domain: "vpc" }, after_unknown: { public_ip: true } })],
		});
		expect(diff.attributes).toEqual([
			{ key: "domain", before: null, after: '"vpc"', unknownAfter: false, sensitive: false },
			{ key: "public_ip", before: null, after: null, unknownAfter: true, sensitive: false },
		]);
	});

	it("create AND delete is a replace; a delete lists no attributes; a no-op is dropped", () => {
		const diffs = planDiff({
			resource_changes: [
				rc("a.replace", ["delete", "create"], { before: { size: 1 }, after: { size: 2 } }),
				rc("a.gone", ["delete"], { before: { size: 1 }, after: null }),
				rc("a.same", ["no-op"]),
			],
		});
		expect(diffs.map((d) => [d.address, d.action, d.attributes.length])).toEqual([
			["a.replace", "replace", 1],
			["a.gone", "delete", 0],
		]);
	});

	it("a malformed plan degrades to nothing", () => {
		expect(planDiff(null)).toEqual([]);
		expect(planDiff({ resource_changes: "nope" })).toEqual([]);
		expect(planDiff({ resource_changes: [{ address: 1, change: "x" }] })).toEqual([]);
	});
});

describe("groupDiffs", () => {
	it("orders what cannot be undone first and drops empty groups", () => {
		const diffs = planDiff({
			resource_changes: [rc("a.u", ["update"], { before: { x: 1 }, after: { x: 2 } }), rc("a.c", ["create"], { after: { x: 1 } }), rc("a.d", ["delete"])],
		});
		expect(groupDiffs(diffs).map((g) => g.action)).toEqual(["delete", "create", "update"]);
	});
});

describe("valueText", () => {
	it("cuts a long value", () => {
		const text = valueText("x".repeat(500));
		expect(text?.length).toBe(120);
		expect(text?.endsWith("…")).toBe(true);
	});
});
