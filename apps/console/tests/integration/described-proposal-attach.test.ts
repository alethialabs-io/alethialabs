// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: "Describe it" proposals against real Postgres (lib/proposals/server.ts,
// lib/proposals/describe-sweep.ts, the erasure register). Each claim is driven in its failing
// direction next to a control that succeeds:
//
//   1. Attach is the real `UPDATE … WHERE project_id IS NULL`: it attaches once; a second attach, a
//      teammate's attach and an attach of a scan proposal all answer `not_found` and change nothing.
//   2. Attach is bound to the create like a scan attach: a project that already holds a proposal, or
//      one another person made, is the typed `not_new` (not a 500 from the unique index), and the
//      same proposal attached again answers ok, so a retried create lands on its proposal.
//   3. A new Fill in replaces the same person's previous unattached one, and nobody else's.
//   4. The sweep deletes unattached described proposals past their window, and never an attached one
//      or a younger one.
//   5. Account erasure deletes every unattached proposal the subject made (a described one AND a scan
//      one), keeps the attached one, and unlinks the subject from it (created_by → the nil uuid).
//   6. A proposal past the attach window is the typed `expired`, and so is one that is gone.
//
// The authorization guard is stubbed to "allowed" for the actor under test: what is under test is
// the row checks and the SQL, not the permission engine. Every assertion is about this file's own
// rows, by id, never about the sweep's totals (the sweep is global).

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { designProposals, projectEnvironments, projects } from "@/lib/db/schema";
import { statementFor } from "@/lib/privacy/erasure-executor";
import { ERASURE_RULES, NIL_UUID } from "@/lib/privacy/erasure-plan";
import type { DescribedInference } from "@/lib/scanner/describe";
import { describeIfDb } from "./db";

const acting = vi.hoisted((): { actor: { userId: string; orgId: string; credential: "session" } } => ({
	actor: { userId: "", orgId: "", credential: "session" },
}));
vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeRead: vi.fn(async () => acting.actor),
	currentActor: vi.fn(async () => acting.actor),
}));

const { attachDescribedProposal, checkDescribedProposal, storeDescribedProposal } = await import("@/lib/proposals/server");
const { sweepUnattachedDescribedProposals } = await import("@/lib/proposals/describe-sweep");

// Community tenancy: the org is the person's own (orgId === userId); the teammate acts in the same org.
const ORG = randomUUID();
const TEAMMATE = randomUUID();
const USAGE = { model: "test-model", inputTokens: 1, outputTokens: 1 };
const projectIds: string[] = [];

/** One described project: an API with a Postgres database the person asked for. */
const DESCRIBED: DescribedInference = {
	inference: {
		repo_url: "",
		scan_path: "",
		services: [],
		stack: {
			runtime: "node",
			summary: "",
			scale: "small",
			container: { dockerfile: false },
			needs: [
				{
					kind: "database",
					engine: "postgresql",
					name: "orders-db",
					confidence: 0.9,
					rationale: "stores orders",
					evidence: [{ path: "", signal: "a Postgres database" }],
				},
			],
		},
	},
	evidence: [{ repo_url: "", path: "", signal: "a Postgres database", verified: true }],
	name: "orders",
	area: null,
	areaQuote: null,
};

/** `userId` acting in the org under test. */
function as(userId: string): Actor {
	acting.actor = { userId, orgId: ORG, credential: "session" };
	return acting.actor;
}

/** Seeds a project of the org with one default environment; returns its id. */
async function seedProject(): Promise<string> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: ORG, org_id: ORG, project_name: `it-describe-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	projectIds.push(p.id);
	await db.insert(projectEnvironments).values({ project_id: p.id, user_id: ORG, name: "prod", status: "DRAFT", is_default: true });
	return p.id;
}

/** The proposal row with `id`, or undefined once deleted. */
async function reread(id: string) {
	const [row] = await getServiceDb().select().from(designProposals).where(eq(designProposals.id, id));
	return row;
}

describeIfDb("described proposals against Postgres: attach, replace, sweep, erasure", () => {
	let project: string;

	beforeAll(async () => {
		project = await seedProject();
	});

	beforeEach(async () => {
		await getServiceDb().delete(designProposals).where(eq(designProposals.org_id, ORG));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(designProposals).where(eq(designProposals.org_id, ORG));
		if (projectIds.length > 0) await db.delete(projects).where(inArray(projects.id, projectIds));
	});

	it("attaches once, through the real UPDATE; a second attach changes nothing", async () => {
		const stored = await storeDescribedProposal(as(ORG), DESCRIBED, USAGE);
		const input = { project_id: project, proposal_id: stored.proposalId };
		expect(await attachDescribedProposal(input)).toEqual({ ok: true, proposal_id: stored.proposalId, placement: "placed" });
		expect((await reread(stored.proposalId))?.project_id).toBe(project);
		// A replay (a retried create, a reload) answers the proposal already there.
		expect(await attachDescribedProposal(input)).toEqual({ ok: true, proposal_id: stored.proposalId, placement: "placed" });
		const other = await seedProject();
		expect(await attachDescribedProposal({ ...input, project_id: other })).toEqual({ ok: false, reason: "not_found" });
		expect((await reread(stored.proposalId))?.project_id).toBe(project);
	});

	it("refuses a teammate's proposal and a scan proposal, and leaves both unattached", async () => {
		const theirs = await storeDescribedProposal(as(TEAMMATE), DESCRIBED, USAGE);
		as(ORG);
		const fresh = await seedProject();
		expect(await attachDescribedProposal({ project_id: fresh, proposal_id: theirs.proposalId })).toEqual({ ok: false, reason: "not_found" });
		const [scan] = await getServiceDb()
			.insert(designProposals)
			.values({ org_id: ORG, origin: "scan", status: "scanning", created_by: ORG })
			.returning({ id: designProposals.id });
		expect(await attachDescribedProposal({ project_id: fresh, proposal_id: scan.id })).toEqual({ ok: false, reason: "not_found" });
		expect((await reread(theirs.proposalId))?.project_id).toBeNull();
		expect((await reread(scan.id))?.project_id).toBeNull();
	});

	it("answers not_new for a project that already has an open proposal, or that someone else made", async () => {
		const taken = await seedProject();
		await getServiceDb().insert(designProposals).values({ org_id: ORG, project_id: taken, origin: "scan", status: "scanning", created_by: ORG });
		const stored = await storeDescribedProposal(as(ORG), DESCRIBED, USAGE);
		expect(await attachDescribedProposal({ project_id: taken, proposal_id: stored.proposalId })).toEqual({ ok: false, reason: "not_new" });
		expect((await reread(stored.proposalId))?.project_id).toBeNull();
		const mine = await seedProject();
		const theirs = await storeDescribedProposal(as(TEAMMATE), DESCRIBED, USAGE);
		expect(await attachDescribedProposal({ project_id: mine, proposal_id: theirs.proposalId })).toEqual({
			ok: false,
			reason: "not_new",
		});
		expect((await reread(theirs.proposalId))?.project_id).toBeNull();
	});

	it("replaces the same person's previous unattached one, and nobody else's", async () => {
		const first = await storeDescribedProposal(as(ORG), DESCRIBED, USAGE);
		const theirs = await storeDescribedProposal(as(TEAMMATE), DESCRIBED, USAGE);
		const second = await storeDescribedProposal(as(ORG), DESCRIBED, USAGE);
		expect(await reread(first.proposalId)).toBeUndefined();
		expect(await reread(second.proposalId)).toBeDefined();
		expect(await reread(theirs.proposalId)).toBeDefined();
	});

	it("sweeps unattached ones past the window, never a younger or an attached one", async () => {
		const db = getServiceDb();
		const old = await storeDescribedProposal(as(ORG), DESCRIBED, USAGE);
		const young = await storeDescribedProposal(as(TEAMMATE), DESCRIBED, USAGE);
		const attachedOld = await storeDescribedProposal(as(randomUUID()), DESCRIBED, USAGE);
		const home = await seedProject();
		await db.update(designProposals).set({ project_id: home }).where(eq(designProposals.id, attachedOld.proposalId));
		await db
			.update(designProposals)
			.set({ created_at: sql`now() - interval '25 hours'` })
			.where(inArray(designProposals.id, [old.proposalId, attachedOld.proposalId]));
		await db
			.update(designProposals)
			.set({ created_at: sql`now() - interval '1 hour'` })
			.where(eq(designProposals.id, young.proposalId));
		// A scan's proposal Create never attached goes on the same schedule; an attached one stays.
		const [oldScan] = await db
			.insert(designProposals)
			.values({ org_id: ORG, origin: "scan", status: "scanning", created_by: TEAMMATE, created_at: sql`now() - interval '25 hours'` })
			.returning({ id: designProposals.id });
		await sweepUnattachedDescribedProposals(db);
		expect(await reread(oldScan.id)).toBeUndefined();
		expect(await reread(old.proposalId)).toBeUndefined();
		expect(await reread(young.proposalId)).toBeDefined();
		expect(await reread(attachedOld.proposalId)).toBeDefined();
	});

	it("erases every unattached proposal of the subject's, keeps the attached one and unlinks them", async () => {
		const subject = randomUUID();
		const loose = await storeDescribedProposal(as(subject), DESCRIBED, USAGE);
		const [looseScan] = await getServiceDb()
			.insert(designProposals)
			.values({ org_id: ORG, origin: "scan", status: "scanning", created_by: subject })
			.returning({ id: designProposals.id });
		const [kept] = await getServiceDb()
			.insert(designProposals)
			.values({ org_id: ORG, project_id: await seedProject(), origin: "agent", status: "scanning", created_by: subject })
			.returning({ id: designProposals.id });
		const rules = ERASURE_RULES.filter((r) => r.table === "design_proposals");
		expect(rules.map((r) => r.disposition)).toEqual(["erase", "pseudonymize"]);
		for (const rule of rules) {
			const statement = statementFor(rule, { userId: subject, personalOrgId: subject });
			if (!statement) throw new Error("expected a statement");
			await getServiceDb().execute(statement);
		}
		expect(await reread(loose.proposalId)).toBeUndefined();
		expect(await reread(looseScan.id)).toBeUndefined();
		expect((await reread(kept.id))?.created_by).toBe(NIL_UUID);
	});

	it("answers expired for one past the attach window and for one that is gone", async () => {
		const stored = await storeDescribedProposal(as(ORG), DESCRIBED, USAGE);
		await getServiceDb()
			.update(designProposals)
			.set({ created_at: sql`now() - interval '22 hours 30 minutes'` })
			.where(eq(designProposals.id, stored.proposalId));
		const fresh = await seedProject();
		const input = { project_id: fresh, proposal_id: stored.proposalId };
		expect(await checkDescribedProposal({ proposal_id: stored.proposalId })).toEqual({ ok: false, reason: "expired" });
		expect(await attachDescribedProposal(input)).toEqual({ ok: false, reason: "expired" });
		await getServiceDb().delete(designProposals).where(eq(designProposals.id, stored.proposalId));
		expect(await attachDescribedProposal(input)).toEqual({ ok: false, reason: "expired" });
		expect(await checkDescribedProposal({ proposal_id: stored.proposalId })).toEqual({ ok: false, reason: "expired" });
	});
});
