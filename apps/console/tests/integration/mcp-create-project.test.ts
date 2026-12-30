// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: MCP `create_project`'s shorthand with its REAL dependencies (lib/ai/mcp/design-deps.ts)
// against real Postgres, RLS and the edition's PDP. What the unit tests (tests/lib/ai/mcp/design.test.ts)
// stub and this file does not:
//
//   · a replay of a create from scans answers from what the first call made: the same project and
//     the same proposal, no second proposal row, no second model call, no attach. It does so after the
//     proposal was set aside too;
//   · another organization's scan or cloud account gets the same refusal as one that does not exist,
//     and a malformed id gets it too, never a database error;
//   · a scan another member of the organization started, of a repository the organization's GitHub
//     App does not read, is not usable (lib/proposals/scan-access.ts);
//   · a region the catalog does not list is refused at /region, by the create's own rule;
//   · the answer's read is filtered on the caller's organization.
//
// WHAT IS MOCKED: the model (`inferStack`, counted) and its usage meter. The caller runs under
// `runWithActor`, as the MCP server binds it.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/scanner/infer", () => ({
	inferStack: async () => {
		model.calls += 1;
		return {
			stack: { runtime: "node", summary: "An API.", scale: "small", container: { dockerfile: true, port: 3000 }, needs: [] },
			model: "test-model",
			inputTokens: 1,
			outputTokens: 1,
			cachedInputTokens: 0,
		};
	},
}));
vi.mock("@/lib/billing/ai-quota", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/ai-quota")>()),
	recordAiUsage: async () => undefined,
}));

import { createDesignHandlers } from "@/lib/ai/mcp/design";
import { defaultDesignDeps } from "@/lib/ai/mcp/design-deps";
import { readCreatedProject } from "@/lib/ai/mcp/design-store";
import { EXTERNAL_TOOLS } from "@/lib/ai/mcp/surface";
import { runWithActor } from "@/lib/authz/actor-context";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	cloudIdentities,
	designProposals,
	gitInstallationRepos,
	gitInstallations,
	jobs,
	member,
	organization,
	projects,
	user,
} from "@/lib/db/schema";
import { readPlanResult } from "@/lib/rpc/procedures/jobs";
import { describeIfDb, seedJob } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const USER = randomUUID();
const COLLEAGUE = randomUUID();
const OUTSIDER = randomUUID();
const SLUG = `it-mcp-create-${ORG.slice(0, 8)}`;
const ACTOR: Actor = {
	userId: USER,
	orgId: ORG,
	credential: "agent_oauth",
	credentialRef: "client-it",
	ceiling: { scopes: ["read", "design", "plan"], projectIds: null },
};
const CTX = { actor: ACTOR, appOrigin: "https://console.test" };
const REPO = "https://github.com/acme/it-mcp-create";
const COVERED_REPO = `https://github.com/acme/it-mcp-covered-${ORG.slice(0, 8)}`;
const seeded = { mine: "", theirs: "", colleagues: "", colleaguesCovered: "", otherAccount: "", installation: "" };

const handlers = createDesignHandlers(defaultDesignDeps);

/** One `create_project` call as the MCP caller, its answer read with the tool's own output schema. */
async function create(args: Record<string, unknown>) {
	return EXTERNAL_TOOLS.create_project.outputSchema.parse(await runWithActor(ACTOR, () => handlers.create_project.call(args, CTX)));
}

/** A finished repository scan by `userId` in `orgId`, its digest written. */
function scan(userId: string, orgId: string, repoUrl: string) {
	return seedJob(userId, orgId, {
		job_type: "ANALYZE_REPO",
		status: "SUCCESS",
		config_snapshot: { repo_url: repoUrl },
		execution_metadata: {
			repo_digest: { repo_url: repoUrl, scanned_at: "2026-12-30T00:00:00Z", file_count: 1, services: [] },
		},
	});
}

/** The proposal rows made from exactly the scan `jobId`. */
async function proposalsOf(jobId: string) {
	const rows = await getServiceDb()
		.select({ id: designProposals.id, project_id: designProposals.project_id, scans: designProposals.scan_job_ids })
		.from(designProposals)
		.where(eq(designProposals.org_id, ORG));
	return rows.filter((r) => r.scans.length === 1 && r.scans[0] === jobId).map(({ id, project_id }) => ({ id, project_id }));
}

describeIfDb("MCP create_project shorthand, with its real dependencies", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await seedAuthz();
		await db.insert(user).values([USER, COLLEAGUE, OUTSIDER].map((id) => ({ id, email: `it-mcp-create-${id}@example.test` })));
		await db.insert(organization).values([
			{ id: ORG, name: SLUG, slug: SLUG },
			{ id: OTHER_ORG, name: `${SLUG}-o`, slug: `${SLUG}-o` },
		]);
		await db.insert(member).values([
			{ organizationId: ORG, userId: USER, role: "owner" },
			{ organizationId: ORG, userId: COLLEAGUE, role: "admin" },
			{ organizationId: OTHER_ORG, userId: OUTSIDER, role: "owner" },
		]);
		await ensureMemberGrant(ORG, USER, "owner");
		await ensureMemberGrant(ORG, COLLEAGUE, "admin");
		await ensureMemberGrant(OTHER_ORG, OUTSIDER, "owner");
		seeded.mine = await scan(USER, ORG, REPO);
		seeded.colleagues = await scan(COLLEAGUE, ORG, "https://gitlab.com/acme/it-mcp-create");
		seeded.theirs = await scan(OUTSIDER, OTHER_ORG, REPO);
		seeded.colleaguesCovered = await scan(COLLEAGUE, ORG, COVERED_REPO);
		// The org's GitHub App reads COVERED_REPO (and nothing on GitLab).
		const [inst] = await db
			.insert(gitInstallations)
			.values({
				installation_id: `${Date.now()}${Math.floor(Math.random() * 1e6)}`,
				account_id: "1",
				account_login: "acme",
				account_type: "organization",
				repository_selection: "selected",
				org_id: ORG,
				installed_by: COLLEAGUE,
				status: "active",
			})
			.returning({ id: gitInstallations.id });
		seeded.installation = inst.id;
		await db.insert(gitInstallationRepos).values({
			git_installation_id: inst.id,
			provider_repo_id: "4242",
			full_name: COVERED_REPO.replace("https://github.com/", ""),
			default_branch: "main",
			private: true,
		});
		const [account] = await db
			.insert(cloudIdentities)
			.values({ user_id: OUTSIDER, org_id: OTHER_ORG, scope: "org", provider: "aws", name: "theirs", is_verified: true, status: "connected" })
			.returning({ id: cloudIdentities.id });
		seeded.otherAccount = account.id;
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(designProposals).where(inArray(designProposals.org_id, [ORG, OTHER_ORG]));
		await db.delete(gitInstallationRepos).where(eq(gitInstallationRepos.git_installation_id, seeded.installation));
		await db.delete(gitInstallations).where(eq(gitInstallations.id, seeded.installation));
		await db.delete(projects).where(inArray(projects.org_id, [ORG, OTHER_ORG]));
		await db.delete(jobs).where(inArray(jobs.org_id, [ORG, OTHER_ORG]));
		await db.delete(cloudIdentities).where(inArray(cloudIdentities.org_id, [ORG, OTHER_ORG]));
		await db.delete(member).where(inArray(member.organizationId, [ORG, OTHER_ORG]));
		await db.delete(organization).where(inArray(organization.id, [ORG, OTHER_ORG]));
		await db.delete(user).where(inArray(user.id, [USER, COLLEAGUE, OUTSIDER]));
	});

	it("answers a replay of a create from scans from the first call: no new proposal, no model call, no attach", async () => {
		const args = { name: "it-from-scans", region: "eu-west-1", from_scans: [seeded.mine], idempotency_key: `k-${randomUUID()}` };
		const first = await create(args);
		expect(first).toMatchObject({ status: "created", errors: [] });
		expect(first.proposal_id).not.toBeNull();
		expect(first.url).toBe(`https://console.test/${SLUG}/${first.slug}/architecture`);
		const callsAfterFirst = model.calls;

		const replay = await create(args);
		expect(replay).toEqual(first);
		expect(model.calls).toBe(callsAfterFirst);
		expect(await proposalsOf(seeded.mine)).toEqual([{ id: first.proposal_id, project_id: first.project_id }]);

		// Set aside, the first proposal is still the one a replay names, and nothing new is made.
		if (!first.proposal_id) throw new Error("no proposal attached");
		await getServiceDb().update(designProposals).set({ status: "closed" }).where(eq(designProposals.id, first.proposal_id));
		expect(await create(args)).toMatchObject({ project_id: first.project_id, proposal_id: first.proposal_id });
		expect(await proposalsOf(seeded.mine)).toHaveLength(1);
		expect(model.calls).toBe(callsAfterFirst);
	});

	it("answers another organization's scan, a missing one and a malformed one alike", async () => {
		const answers = await Promise.all(
			[seeded.theirs, randomUUID(), "not-a-uuid"].map((id) =>
				create({ name: `it-scan-${randomUUID().slice(0, 6)}`, region: "eu-west-1", from_scans: [id], idempotency_key: `k-${randomUUID()}` }),
			),
		);
		for (const a of answers) {
			expect(a).toMatchObject({ status: "invalid", project_id: null });
			expect(a.errors).toEqual(answers[0]?.errors);
			expect(a.errors[0]).toMatchObject({ path: "/from_scans", code: "scan_not_found" });
		}
	});

	it("does not let a member build on a colleague's scan of a repository the org's App does not read", async () => {
		const a = await create({ name: "it-colleague", region: "eu-west-1", from_scans: [seeded.colleagues], idempotency_key: `k-${randomUUID()}` });
		expect(a).toMatchObject({ status: "invalid", errors: [{ path: "/from_scans", code: "scan_not_found" }] });
	});

	it("lets a member build on a colleague's scan of a repository the org's App reads", async () => {
		const a = await create({ name: "it-covered", region: "eu-west-1", from_scans: [seeded.colleaguesCovered], idempotency_key: `k-${randomUUID()}` });
		expect(a).toMatchObject({ status: "created", errors: [] });
		expect(a.proposal_id).not.toBeNull();
	});

	it("does not hand a colleague's scan results out through the plan-result read either", async () => {
		await expect(runWithActor(ACTOR, () => readPlanResult(seeded.colleagues))).rejects.toThrow();
		await expect(runWithActor(ACTOR, () => readPlanResult(seeded.colleaguesCovered))).resolves.toMatchObject({ job_type: "ANALYZE_REPO" });
		await expect(runWithActor(ACTOR, () => readPlanResult(seeded.mine))).resolves.toMatchObject({ job_type: "ANALYZE_REPO" });
	});

	it("answers another organization's cloud account, a missing one and a malformed one alike", async () => {
		const answers = await Promise.all(
			[seeded.otherAccount, randomUUID(), "nope"].map((id) =>
				create({ name: `it-acct-${randomUUID().slice(0, 6)}`, region: "eu-west-1", cloud_account: id, template: "standard", idempotency_key: `k-${randomUUID()}` }),
			),
		);
		for (const a of answers) {
			expect(a).toMatchObject({ status: "invalid", project_id: null });
			expect(a.errors).toEqual(answers[0]?.errors);
			expect(a.errors[0]).toMatchObject({ path: "/cloud_account", code: "cloud_account_unusable" });
		}
	});

	it("refuses a region no cloud has, and creates nothing", async () => {
		const a = await create({ name: "it-region", region: "nowhere-1", idempotency_key: `k-${randomUUID()}` });
		expect(a).toMatchObject({ status: "invalid", errors: [{ path: "/region", code: "region_unknown" }] });
		const rows = await getServiceDb()
			.select({ id: projects.id })
			.from(projects)
			.where(and(eq(projects.org_id, ORG), eq(projects.project_name, "it-region")));
		expect(rows).toEqual([]);
	});

	it("reads the answer only within the caller's organization", async () => {
		const made = await create({ name: "it-org-filter", region: "eu-west-1", idempotency_key: `k-${randomUUID()}` });
		expect(made).toMatchObject({ status: "created" });
		if (!made.project_id) throw new Error("not created");
		expect(made.environment_ids).toHaveLength(1);
		const outsider: Actor = { userId: OUTSIDER, orgId: OTHER_ORG, credential: "session" };
		expect(await readCreatedProject(outsider, made.project_id, null)).toEqual({
			slug: null,
			orgSlug: null,
			environmentIds: [],
			proposalId: null,
		});
	});
});
