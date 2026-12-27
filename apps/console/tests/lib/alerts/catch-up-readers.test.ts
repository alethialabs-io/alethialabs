// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The catch-up's current-state readers, each fed the rows its query would return: what each row
// becomes (signal, title, subject), and which rows say nothing. The queries themselves run against a
// real database in tests/integration/alerts-catch-up.test.ts; this holds the row-to-alert half.

import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queue: [] as unknown[][] }));

/** A query chain that answers, whatever is chained, the next row set in the queue. */
function chain(rows: unknown[]): unknown {
	const target = {
		then: (resolve: (v: unknown[]) => unknown, reject: (e: unknown) => unknown) =>
			Promise.resolve(rows).then(resolve, reject),
	};
	const proxy: unknown = new Proxy(target, {
		get: (t, key) => (key === "then" ? t.then : () => proxy),
	});
	return proxy;
}

vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => chain(db.queue.shift() ?? []),
		selectDistinctOn: () => chain(db.queue.shift() ?? []),
	}),
}));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(async () => 1), emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { CAUGHT_UP, catchUpRules } from "@/lib/alerts/catch-up";
import { emitAlertEvent } from "@/lib/alerts/emit";

/** The (signal, title, subject) of every alert the catch-up opened, in order. */
function opened(): [string, unknown, unknown][] {
	return vi.mocked(emitAlertEvent).mock.calls.map(([, signal, ctx]) => [signal, ctx?.title, ctx?.subject_key]);
}

beforeEach(() => {
	vi.clearAllMocks();
	db.queue = [];
});

describe("the catch-up's readers turn current state into alerts", () => {
	it("reads each caught-up signal once, in order, and marks every alert caught up", async () => {
		db.queue = [
			// drift: two resources, one resource, none counted, and a project-level row with no environment
			[
				{ projectId: "p1", environmentId: "e1", drifted: 2, projectName: "web", envName: "production" },
				{ projectId: "p1", environmentId: "e2", drifted: 1, projectName: "web", envName: "staging" },
				{ projectId: "p1", environmentId: "e3", drifted: 0, projectName: "web", envName: "dev" },
				{ projectId: "p1", environmentId: null, drifted: 4, projectName: "web", envName: "" },
			],
			// cloud connections: cut off with and without an error, and missing many permissions
			[
				{ id: "c1", provider: "aws", status: "disconnected", error: "AccessDenied", missing: null },
				{ id: "c2", provider: "gcp", status: "disconnected", error: null, missing: null },
				{ id: "c3", provider: "azure", status: "degraded", error: null, missing: ["a", "b", "c", "d", "e", "f", "g"] },
			],
			// runners
			[{ id: "r1", name: "build-1" }],
			// apply approvals: release, a project delete with and without a name, an apply
			[
				{ id: "a1", operation: "release", reason: null, projectId: null, environmentId: "e1", projectName: null },
				{ id: "a2", operation: "delete_project", reason: "cleanup", projectId: "p1", environmentId: null, projectName: "web" },
				{ id: "a3", operation: "delete_project", reason: null, projectId: null, environmentId: null, projectName: null },
				{ id: "a4", operation: "destroy", reason: null, projectId: "p1", environmentId: "e1", projectName: "web" },
			],
			// promotions waiting
			[{ id: "pr1", projectId: "p1", targetId: "e1" }],
			// access changes
			[{ id: "ac1", summary: "Turn on SCIM", reason: null }],
			// latest promotion per target: one blocked, one that succeeded
			[
				{ id: "pr2", status: "BLOCKED", error: null, projectId: "p1", targetId: "e1" },
				{ id: "pr3", status: "SUCCEEDED", error: null, projectId: "p1", targetId: "e2" },
			],
			// gitops bindings: refused for good, and one that will retry
			[
				{ environmentId: "e1", projectId: "p1", error: "repo_not_installed" },
				{ environmentId: "e2", projectId: "p1", error: "mint_unavailable" },
			],
			// connectors
			[{ provider: "gitlab", userId: "u1", error: "401" }],
		];
		const told = await catchUpRules("org-1", [{ id: "rule", enabled: true, event_patterns: [...CAUGHT_UP.keys()] }]);

		const titles = opened().map(([, title]) => title);
		expect(titles).toEqual([
			"Infrastructure drift detected",
			"Infrastructure drift detected",
			"Infrastructure drift detected",
			"Alethia can no longer sign in to a AWS account",
			"Alethia can no longer sign in to a GCP account",
			"A AZURE account is missing permissions",
			"Runner offline: build-1",
			"Approval needed to release an environment",
			"Approval needed to delete project web",
			"Approval needed to delete a project",
			"Approval needed to destroy an environment",
			"A promotion is waiting for approval",
			"Approval needed: Turn on SCIM",
			"A promotion was blocked",
			expect.any(String),
			"Connector credential failed: gitlab",
		]);
		expect(told).toBe(titles.length);
		expect(opened()[13]).toEqual(["system.promotion.blocked", "A promotion was blocked", "env:e1"]);

		const summaries = vi.mocked(emitAlertEvent).mock.calls.map(([, , ctx]) => String(ctx?.summary));
		expect(summaries[0]).toContain("2 resources in the cloud no longer match");
		expect(summaries[1]).toContain("1 resource in the cloud no longer match");
		expect(summaries[2]).toContain("The cloud no longer matches");
		expect(summaries[3]).toContain("AccessDenied");
		expect(summaries[4]).toContain("The account's verify failed.");
		expect(summaries[5]).toContain("Missing: a, b, c, d, e and 2 more.");
		expect(summaries[13]).toContain("A protection gate failed");
		for (const [, , ctx, opts] of vi.mocked(emitAlertEvent).mock.calls) {
			expect(ctx?.caught_up).toBe(true);
			expect(opts).toEqual({ catchUp: { ruleIds: ["rule"] } });
		}
	});

	it("a reader whose rows are all quiet opens nothing", async () => {
		db.queue = [[{ id: "pr3", status: "SUCCEEDED", error: null, projectId: "p1", targetId: "e2" }]];
		expect(
			await catchUpRules("org-1", [{ id: "rule", enabled: true, event_patterns: ["system.promotion.blocked"] }]),
		).toBe(0);
		expect(emitAlertEvent).not.toHaveBeenCalled();
	});
});
