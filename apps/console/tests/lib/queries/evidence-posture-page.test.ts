// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence environment list's server half (lib/queries/evidence-posture.ts): the composed roll-up,
// one row per ENVIRONMENT, paged in memory on the keyset contract. What is locked here:
//
//   - the order puts every environment that needs attention ahead of every one in line, over the
//     WHOLE filtered roll-up BEFORE the cut — so page one holds what needs attention, and the walk
//     visits every row exactly once in that order;
//   - the cursor is the keyset TEXT mode over (sort text, environment id), so ties fall to the id;
//   - the facet pass is over the UNFILTERED roll-up: an active filter changes the rows, never the
//     option set or its counts; facets and universeEmpty ride page one only;
//   - a row carries the in-force exceptions of ITS environment (not its project's other ones).

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { queryOrgEvidence } = vi.hoisted(() => ({ queryOrgEvidence: vi.fn() }));
vi.mock("@/lib/queries/evidence", () => ({ queryOrgEvidence }));

import type { EvidenceEnvRow, EvidenceWaiver, OrgEvidence } from "@/lib/queries/evidence";
import {
	type EvidenceListRow,
	evidenceFacets,
	evidencePosturePage,
	queryEvidencePosturePage,
} from "@/lib/queries/evidence-posture";
import { decodeKeysetTextCursor, type KeysetTextPageRequest } from "@/lib/queries/keyset";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");

/** A uuid whose trailing digits are `n` — environment ids are uuids, as the cursor requires. */
function uuid(n: number): string {
	return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** A failing plan verdict: the deploy stopped before apply. */
const failing: EvidenceEnvRow["verify"] = {
	jobId: "job-f",
	jobType: "PLAN",
	verdict: "fail",
	evaluatedAt: "2026-12-20T10:00:00.000Z",
	hasReceipt: false,
	summary: { pass: 0, fail: 1, warn: 0, not_evaluable: 0 },
	report: {
		verdict: "fail",
		catalog_version: "elench-controls-0.1.0",
		provider: "aws",
		controls: [],
		summary: { pass: 0, fail: 1, warn: 0, not_evaluable: 0 },
	},
	receipt: null,
};

/** A passing plan verdict. */
const passing: EvidenceEnvRow["verify"] = failing && {
	...failing,
	jobId: "job-p",
	verdict: "pass",
	summary: { pass: 1, fail: 0, warn: 0, not_evaluable: 0 },
	report: failing.report && { ...failing.report, verdict: "pass", summary: { pass: 1, fail: 0, warn: 0, not_evaluable: 0 } },
};

/** Environment `n` of project `p`; every field the derive reads is overridable. */
function env(p: number, n: number, over: Partial<EvidenceEnvRow> = {}): EvidenceEnvRow {
	return {
		projectId: uuid(1000 + p),
		projectName: `project-${String(p).padStart(2, "0")}`,
		projectSlug: null,
		environmentId: uuid(n),
		environmentName: `env-${String(n).padStart(2, "0")}`,
		stage: "production",
		provider: "aws",
		region: "eu-west-1",
		verify: passing,
		drift: null,
		security: null,
		...over,
	};
}

/** A roll-up around `rows` and the in-force `waivers` (the summary is not read by the pager). */
function rollup(rows: EvidenceEnvRow[], waivers: EvidenceWaiver[] = []): OrgEvidence {
	return {
		rows,
		waivers,
		summary: {
			environments: rows.length,
			verified: 0,
			warning: 0,
			failing: 0,
			notEvaluable: 0,
			unverified: 0,
			inSync: 0,
			drifted: 0,
			driftUnknown: 0,
			activeWaivers: waivers.length,
			criticalHighVulns: 0,
			securityUnknown: 0,
		},
	};
}

/**
 * Twelve environments over four projects. Environments 1–3 stopped on a failing plan (they need
 * attention); 4 runs on gcp in staging; the rest are in line.
 */
function org(): OrgEvidence {
	const rows: EvidenceEnvRow[] = [];
	for (let n = 12; n >= 1; n -= 1) {
		const over: Partial<EvidenceEnvRow> =
			n <= 3 ? { verify: failing } : n === 4 ? { provider: "gcp", stage: "staging" } : {};
		rows.push(env((n % 4) + 1, n, over));
	}
	return rollup(rows);
}

/** Walks every page of `query` at `limit`: each cursor goes back exactly as minted. */
function walk(ev: OrgEvidence, limit: number, query = {}): EvidenceListRow[][] {
	const pages: EvidenceListRow[][] = [];
	let request: KeysetTextPageRequest = { limit };
	for (;;) {
		const page = evidencePosturePage(ev, query, request, NOW);
		pages.push(page.rows);
		if (page.nextCursor === null) return pages;
		const cursor = decodeKeysetTextCursor(page.nextCursor);
		if (cursor === null) throw new Error("the builder minted a cursor its own codec refuses");
		request = { cursor, limit };
		if (pages.length > 50) throw new Error("the walk did not end");
	}
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("evidencePosturePage — the environment list", () => {
	it("page one: attention first, keyed by environment id, with facets and universeEmpty", () => {
		const page = evidencePosturePage(org(), {}, { limit: 5 }, NOW);
		expect(page.rows).toHaveLength(5);
		expect(page.rows.slice(0, 3).map((r) => r.id).sort()).toEqual([uuid(1), uuid(2), uuid(3)]);
		for (const r of page.rows.slice(0, 3)) expect(r.attention).toBe("stopped");
		for (const r of page.rows.slice(3)) expect(r.attention).toBeNull();
		for (const r of page.rows) expect(r.id).toBe(r.environmentId);
		expect(page.nextCursor).not.toBeNull();
		expect(page.universeEmpty).toBe(false);
		expect(page.facets).not.toBeNull();
	});

	it("a cursor page starts strictly after the last row, and carries neither facets nor universeEmpty", () => {
		const ev = org();
		const first = evidencePosturePage(ev, {}, { limit: 5 }, NOW);
		const cursor = decodeKeysetTextCursor(first.nextCursor ?? "");
		expect(cursor?.id).toBe(first.rows.at(-1)?.id);
		const second = evidencePosturePage(ev, {}, { cursor: cursor ?? undefined, limit: 5 }, NOW);
		expect(second.rows).toHaveLength(5);
		expect(second.rows.map((r) => r.id)).not.toContain(first.rows.at(-1)?.id);
		expect(second.facets).toBeNull();
		expect(second.universeEmpty).toBeNull();
	});

	it("the walk visits every row exactly once, in the one order an unpaged read gives", () => {
		const ev = org();
		const pages = walk(ev, 5);
		expect(pages.map((p) => p.length)).toEqual([5, 5, 2]);
		const walked = pages.flat().map((r) => r.id);
		const whole = evidencePosturePage(ev, {}, { limit: 100 }, NOW).rows.map((r) => r.id);
		expect(walked).toEqual(whole);
		expect(new Set(walked).size).toBe(12);
	});

	it("an active filter narrows the rows and leaves the facets exactly as the unfiltered page has them", () => {
		const ev = org();
		const pristine = evidencePosturePage(ev, {}, { limit: 5 }, NOW);
		const filtered = evidencePosturePage(ev, { cloud: ["gcp"], state: ["stopped"] }, { limit: 5 }, NOW);
		expect(filtered.rows).toEqual([]);
		expect(evidencePosturePage(ev, { cloud: ["gcp"] }, { limit: 5 }, NOW).rows.map((r) => r.id)).toEqual([uuid(4)]);
		expect(filtered.facets).toEqual(pristine.facets);
		expect(filtered.facets?.cloudOptions.find((o) => o.value === "gcp")?.count).toBe(1);
		expect(filtered.facets?.stateOptions.find((o) => o.value === "stopped")?.count).toBe(3);
		expect(filtered.facets?.projectOptions.reduce((n, o) => n + o.count, 0)).toBe(12);
		expect(filtered.universeEmpty).toBe(false);
	});

	it("the project facet filters by project id; search matches the project or environment name", () => {
		const ev = org();
		const byProject = evidencePosturePage(ev, { project: [uuid(1001)] }, { limit: 100 }, NOW).rows;
		expect(byProject.length).toBeGreaterThan(0);
		for (const r of byProject) expect(r.projectId).toBe(uuid(1001));
		const bySearch = evidencePosturePage(ev, { search: "env-07" }, { limit: 100 }, NOW).rows;
		expect(bySearch.map((r) => r.id)).toEqual([uuid(7)]);
	});

	it("untrusted filter values cannot widen or break the read", () => {
		const page = evidencePosturePage(org(), { cloud: ["not-a-cloud"], state: ["not-a-state"] }, { limit: 100 }, NOW);
		expect(page.rows).toHaveLength(12);
	});

	it("nothing in scope is the universe-empty state", () => {
		expect(evidencePosturePage(rollup([]), {}, { limit: 50 }, NOW)).toEqual({
			rows: [],
			nextCursor: null,
			facets: evidenceFacets([]),
			universeEmpty: true,
		});
	});

	it("a row carries the in-force exceptions of its own environment only, and one ending soon needs attention", () => {
		const waiver = (environmentId: string | null, active: boolean, expiry: string | null): EvidenceWaiver => ({
			jobId: `job-${environmentId}-${String(active)}`,
			projectName: "project-02",
			environmentName: "env",
			environmentId,
			controls: ["KEYLESS-001"],
			reason: "r",
			by: "user-1",
			expiry,
			active,
			createdAt: "2026-12-20T10:00:00.000Z",
		});
		const soon = new Date(NOW + 2 * 86_400_000).toISOString();
		const later = new Date(NOW + 30 * 86_400_000).toISOString();
		const ev = rollup(
			[env(1, 1), env(1, 2)],
			[waiver(uuid(1), true, soon), waiver(uuid(1), false, soon), waiver(uuid(2), true, later)],
		);
		const rows = evidencePosturePage(ev, {}, { limit: 50 }, NOW).rows;
		const byId = new Map(rows.map((r) => [r.id, r]));
		expect(byId.get(uuid(1))?.exceptions.map((w) => w.jobId)).toEqual([`job-${uuid(1)}-true`]);
		expect(byId.get(uuid(1))?.attention).toBe("ending");
		expect(byId.get(uuid(2))?.attention).toBeNull();
		expect(byId.get(uuid(2))?.states).toContain("exception");
	});
});

describe("queryEvidencePosturePage", () => {
	it("reads the roll-up for the org over exactly the given projects, then pages it", async () => {
		queryOrgEvidence.mockResolvedValue(org());
		const page = await queryEvidencePosturePage("org-1", [uuid(1001)], {}, { limit: 3 });
		expect(queryOrgEvidence).toHaveBeenCalledWith("org-1", [uuid(1001)]);
		expect(page.rows).toHaveLength(3);
	});
});
