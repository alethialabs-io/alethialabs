// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Job visibility follows project visibility (#6121): the predicate every jobs read applies, and the
// single-row form the log stream uses. The PDP is stubbed — what it answers is the PDP's own subject
// (tests/integration/postgres-rbac-pdp.test.ts); here, what the jobs reads do with that answer.

import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const listAccessible = vi.fn();
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ listAccessible }) }));

import type { ResolvedScope } from "@/lib/authz/types";
import { isJobVisible, jobVisibleTo, jobVisibleWhere, seesOrgWideJobs, viewableProjectIds } from "@/lib/jobs/visibility";

const ACTOR = { userId: "u-1", orgId: "o-1" };
const dialect = new PgDialect();

/** The SQL text and bound params of a predicate. */
function render(predicate: Parameters<PgDialect["sqlToQuery"]>[0]) {
	return dialect.sqlToQuery(predicate);
}

beforeEach(() => {
	listAccessible.mockReset();
});

describe("job visibility follows project visibility", () => {
	it("asks the PDP which projects the reader may VIEW", async () => {
		listAccessible.mockResolvedValue(["p-1"]);
		expect(await viewableProjectIds(ACTOR)).toEqual(["p-1"]);
		expect(listAccessible).toHaveBeenCalledWith(ACTOR, "view", "project");
	});

	it("a reader who may view no project sees only project-less jobs that are not scans", () => {
		const q = render(jobVisibleWhere([]));
		expect(q.sql).toBe('("jobs"."project_id" is null and "jobs"."job_type" not in ($1, $2))');
		expect(q.params).toEqual(["IAC_SCAN", "CHART_SCAN"]);
	});

	it("a reader who may view some projects sees their jobs, the org-level ones, and the legacy scans of those projects", () => {
		const q = render(jobVisibleWhere(["p-1", "p-2"]));
		expect(q.sql).toBe(
			'(("jobs"."project_id" is null and "jobs"."job_type" not in ($1, $2)) or "jobs"."project_id" in ($3, $4) or ' +
				'("jobs"."project_id" is null and "jobs"."job_type" in ($5, $6) and "jobs"."config_snapshot"->>\'project_id\' in ($7, $8)))',
		);
		expect(q.params).toEqual(["IAC_SCAN", "CHART_SCAN", "p-1", "p-2", "IAC_SCAN", "CHART_SCAN", "p-1", "p-2"]);
	});

	it("builds the predicate from the PDP's answer for this reader", async () => {
		listAccessible.mockResolvedValue(["p-9"]);
		expect(render(await jobVisibleTo(ACTOR)).params).toEqual(["IAC_SCAN", "CHART_SCAN", "p-9", "IAC_SCAN", "CHART_SCAN", "p-9"]);
	});

	it("a job of a project the reader may not view is not visible; an org-level job always is", async () => {
		listAccessible.mockResolvedValue(["p-1"]);
		const job = (project_id: string | null, job_type: "DEPLOY" | "AUDIT" | "IAC_SCAN" = "DEPLOY") => ({
			job_type,
			project_id,
			environment_id: null,
		});
		expect(await isJobVisible(ACTOR, job("p-1"))).toBe(true);
		expect(await isJobVisible(ACTOR, job("p-2"))).toBe(false);
		expect(await isJobVisible(ACTOR, job(null, "AUDIT"))).toBe(true);
		// An org-level job needs no PDP answer at all.
		expect(listAccessible).toHaveBeenCalledTimes(2);
	});

	it("a scan stored with its project only in the snapshot follows THAT project; a scan naming none is hidden", async () => {
		listAccessible.mockResolvedValue(["p-1"]);
		const scan = (snapshotProject?: string) => ({
			job_type: "CHART_SCAN" as const,
			project_id: null,
			environment_id: null,
			config_snapshot: snapshotProject ? { project_id: snapshotProject } : {},
		});
		expect(await isJobVisible(ACTOR, scan("p-1"))).toBe(true);
		expect(await isJobVisible(ACTOR, scan("p-2"))).toBe(false);
		expect(await isJobVisible(ACTOR, scan())).toBe(false);
	});
});

// A credential limited to some projects (a service token, an MCP OAuth token — `Actor.ceiling`) is held
// to that limit here exactly as the PDP wrapper holds it everywhere else (`filterToCeiling`): the
// person's grants, narrowed. The PDP stub answers for the PERSON; what is under test is the narrowing.
describe("job visibility under a credential's project limit", () => {
	const limited: ResolvedScope = { ...ACTOR, ceiling: { scopes: ["read"], projectIds: ["p-1"] } };
	const scopeOnly: ResolvedScope = { ...ACTOR, ceiling: { scopes: ["read"], projectIds: null } };
	const noRead: ResolvedScope = { ...ACTOR, ceiling: { scopes: ["plan"], projectIds: null } };
	const job = (project_id: string | null, job_type: "DEPLOY" | "AUDIT" = "DEPLOY") => ({
		job_type,
		project_id,
		environment_id: null,
	});

	it("narrows the viewable projects to the credential's list, whatever the person may view", async () => {
		listAccessible.mockResolvedValue(["p-1", "p-2", "p-3"]);
		expect(await viewableProjectIds(limited)).toEqual(["p-1"]);
		// The engine is asked about the person; the limit is applied after.
		expect(listAccessible).toHaveBeenCalledWith({ userId: "u-1", orgId: "o-1" }, "view", "project");
	});

	it("never widens: a listed project the person may not view stays hidden", async () => {
		listAccessible.mockResolvedValue(["p-2"]);
		expect(await viewableProjectIds(limited)).toEqual([]);
	});

	it("a credential without the read scope views no project", async () => {
		listAccessible.mockResolvedValue(["p-1", "p-2"]);
		expect(await viewableProjectIds(noRead)).toEqual([]);
	});

	it("a scope-only limit (every project) and no limit at all are answered exactly as the person", async () => {
		listAccessible.mockResolvedValue(["p-1", "p-2"]);
		expect(await viewableProjectIds(scopeOnly)).toEqual(["p-1", "p-2"]);
		expect(await viewableProjectIds(ACTOR)).toEqual(["p-1", "p-2"]);
		expect(seesOrgWideJobs(scopeOnly)).toBe(true);
		expect(seesOrgWideJobs(ACTOR)).toBe(true);
	});

	it("the list predicate reaches only the listed projects' jobs and no org-wide job", async () => {
		listAccessible.mockResolvedValue(["p-1", "p-2"]);
		const q = render(await jobVisibleTo(limited));
		expect(q.sql).toBe(
			'(false or "jobs"."project_id" in ($1) or ' +
				'("jobs"."project_id" is null and "jobs"."job_type" in ($2, $3) and "jobs"."config_snapshot"->>\'project_id\' in ($4)))',
		);
		expect(q.params).toEqual(["p-1", "IAC_SCAN", "CHART_SCAN", "p-1"]);
	});

	it("an empty narrowed set matches no job at all", async () => {
		listAccessible.mockResolvedValue(["p-2"]);
		expect(render(await jobVisibleTo(limited)).sql).toBe("false");
	});

	it("a held row outside the list, or naming no project, is not visible; one inside is", async () => {
		listAccessible.mockResolvedValue(["p-1", "p-2"]);
		expect(await isJobVisible(limited, job("p-1"))).toBe(true);
		expect(await isJobVisible(limited, job("p-2"))).toBe(false);
		expect(await isJobVisible(limited, job(null, "AUDIT"))).toBe(false);
		// A person with the same grants still sees all three as before.
		expect(await isJobVisible(ACTOR, job("p-2"))).toBe(true);
		expect(await isJobVisible(ACTOR, job(null, "AUDIT"))).toBe(true);
	});

	it("an unlimited reader's list predicate is unchanged", async () => {
		listAccessible.mockResolvedValue(["p-1", "p-2"]);
		expect(render(await jobVisibleTo(ACTOR))).toEqual(render(jobVisibleWhere(["p-1", "p-2"])));
	});
});
