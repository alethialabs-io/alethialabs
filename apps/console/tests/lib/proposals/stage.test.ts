// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8730: the CLI and agents decide a proposal through the board's own decision path, and their
// accepted changes are STAGED on the server (founder ruling 2026-12-04), never applied. Each claim is
// its own test:
//   · an accepted change lands in the project's staged changes, in the default or the named
//     environment, in the same call that records the decision;
//   · taking a staged change back (reject) unstages it;
//   · a refusal — stale revision, unknown environment, an unplaced proposal, a viewer — stages
//     nothing and records nothing;
//   · an agent's decision names the agent AND the person, and stages for the person.
//
// Mocked boundary, as in server.test.ts: the guard, the RLS transaction (a pass-through) and the
// repository (an in-memory table the test owns, staged rows included).

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import type { DesignProposal } from "@/lib/db/schema";
import type { ProposalChange, ProposalChangeset } from "@/lib/proposals/contract";
import { stagingPlan } from "@/lib/proposals/stage";
import { type FakeProposalDb, resetProposalDb } from "./fake-repository";

const db = vi.hoisted((): { value: FakeProposalDb } => ({ value: { jobs: [], proposals: [], loads: [], locks: [] } }));
const PERSON = "00000000-0000-4000-8000-0000000000a1";
const ORG = "00000000-0000-4000-8000-0000000000b1";
const acting = vi.hoisted((): { actor: Actor } => ({
	actor: { userId: "00000000-0000-4000-8000-0000000000a1", orgId: "00000000-0000-4000-8000-0000000000b1", credential: "cli_session" },
}));
const spies = vi.hoisted(() => ({
	authorizeRead: vi.fn(async (_action: string, _resource: { type: string; id?: string }) => undefined),
	// The cloud accounts the decider may use; the board's check below refuses any other.
	usable: new Set<string>(),
	identityCheck: vi.fn(),
}));

vi.mock("@/lib/authz/guard", () => ({
	authorize: async () => acting.actor,
	authorizeRead: spies.authorizeRead,
	currentActor: async () => acting.actor,
}));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: async () => undefined }));
vi.mock("@/lib/db", () => ({ withActorScope: (_actor: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("@/lib/proposals/repository", async () => {
	const { createFakeRepository: make } = await import("./fake-repository");
	return make(db.value);
});
// The board's own cloud-account check, with its real refusal: it is called as the board calls it,
// and refuses an account the decider may not use (its database reads are its own tests' business).
// The data-service limit reads cloud identities; its own tests cover it (data-service-limits-store.test.ts).
vi.mock("@/lib/cloud-providers/data-service-limits-store", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cloud-providers/data-service-limits-store")>()),
	assertDataServiceLimits: async () => undefined,
}));
vi.mock("@/lib/cloud-providers/design-identities", async (actual) => {
	const real = await actual<typeof import("@/lib/cloud-providers/design-identities")>();
	return {
		...real,
		assertDesignIdentitiesUsable: async (tx: unknown, design: Record<string, { cloud_identity_id?: string }>, scope: unknown) => {
			spies.identityCheck(tx, design, scope);
			const refused = Object.entries(design).filter(([, v]) => v.cloud_identity_id && !spies.usable.has(v.cloud_identity_id));
			if (refused.length > 0) throw new real.CloudIdentityRefusedError(refused.map(([k]) => k), true);
		},
	};
});
vi.mock("@/lib/scanner/infer", () => ({ inferStack: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ recordAiUsage: vi.fn(), meteringFailed: () => () => undefined }));
vi.mock("@/app/server/actions/aws/identities", () => ({ getVerifiedCloudIdentities: async () => [] }));
vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));

const PROJECT = "00000000-0000-4000-8000-00000000e001";
const PROPOSAL = "00000000-0000-4000-8000-00000000f001";
const DEFAULT_ENV = "00000000-0000-4000-8000-00000000d001";
const STAGING_ENV = "00000000-0000-4000-8000-00000000d002";
const OTHER_USER = "00000000-0000-4000-8000-0000000000a2";
const ACCOUNT = "00000000-0000-4000-8000-00000000c001";

/** One proposed change, undecided unless told otherwise. */
function change(key: string, componentType: string, name: string | null, decision: ProposalChange["decision"] = "pending"): ProposalChange {
	return {
		key,
		op: "CREATE",
		component_type: componentType,
		payload: name === null ? { cidr: "10.0.0.0/16" } : { name, engine: "postgres" },
		why: [],
		confidence: 0.8,
		cost: null,
		decision,
	};
}

/** A proposal row at revision 3, attached to {@link PROJECT} unless `projectId` is null. */
function seed(opts: { projectId?: string | null; placed?: boolean; changes?: ProposalChange[] } = {}): ProposalChangeset {
	const changeset: ProposalChangeset = {
		proposal_id: PROPOSAL,
		revision: 3,
		base_design_revision: null,
		placement:
			opts.placed === false
				? null
				: { identity_id: "00000000-0000-4000-8000-00000000c001", provider: "aws", region: "eu-west-1" },
		changes: opts.changes ?? [change("database:main", "database", "main"), change("network", "network", null)],
	};
	const row: DesignProposal = {
		id: PROPOSAL,
		org_id: ORG,
		project_id: opts.projectId === undefined ? PROJECT : opts.projectId,
		origin: "scan",
		status: "ready",
		scan_job_ids: [],
		sources: [],
		inferred_stacks: [],
		evidence: [],
		changeset,
		failure: null,
		revision: 3,
		model: null,
		input_tokens: null,
		output_tokens: null,
		cached_input_tokens: null,
		created_by: opts.projectId === null ? PERSON : OTHER_USER,
		created_at: new Date(),
		updated_at: new Date(),
	};
	db.value.proposals.push(row);
	return changeset;
}

/** The proposal server, loaded against the mocks above. */
async function server() {
	return import("@/lib/proposals/server");
}

beforeEach(() => {
	resetProposalDb(db.value);
	db.value.environments = [
		{ id: DEFAULT_ENV, projectId: PROJECT, isDefault: true },
		{ id: STAGING_ENV, projectId: PROJECT, isDefault: false },
	];
	acting.actor = { userId: PERSON, orgId: ORG, credential: "cli_session" };
	spies.authorizeRead.mockReset().mockResolvedValue(undefined);
	spies.usable = new Set([ACCOUNT]);
	spies.identityCheck.mockReset();
});

describe("stagingPlan", () => {
	it("stages what is accepted or edited, unstages what was staged and is taken back, and leaves the rest", () => {
		const before = [change("a", "database", "a", "accepted"), change("b", "cache", "b"), change("c", "queue", "c")];
		const after = [change("a", "database", "a", "rejected"), change("b", "cache", "b", "accepted"), change("c", "queue", "c", "rejected")];
		const plan = stagingPlan(before, after, ["a", "b", "c"]);
		expect(plan.put.map((c) => c.key)).toEqual(["b"]);
		// `c` was never staged, so rejecting it unstages nothing.
		expect(plan.drop.map((c) => c.key)).toEqual(["a"]);
	});
});

describe("decideAndStageProposalChanges", () => {
	it("records the decision and stages the accepted change in the project's default environment", async () => {
		seed();
		const { decideAndStageProposalChanges } = await server();
		const result = await decideAndStageProposalChanges(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
			{ environmentId: null },
		);
		if (!result.ok) throw new Error(result.reason);
		expect(result.changeset.revision).toBe(4);
		expect(result.staging).toEqual({ project_id: PROJECT, environment_id: DEFAULT_ENV, staged: ["database:main"], unstaged: [] });
		expect(db.value.staged).toEqual([
			{
				projectId: PROJECT,
				environmentId: DEFAULT_ENV,
				userId: PERSON,
				componentType: "database",
				name: "main",
				op: "CREATE",
				payload: { name: "main", engine: "postgres" },
			},
		]);
		const decided = db.value.proposals[0]?.changeset?.changes.find((c) => c.key === "database:main");
		expect(decided?.decision).toBe("accepted");
		expect(decided?.decided_by).toMatchObject({ user_id: PERSON, credential: "cli_session", client_id: null, on_behalf_of_agent: false });
	});

	it("stages in the environment it is given, and replaces a row already staged for the same component", async () => {
		seed();
		db.value.staged = [
			{ projectId: PROJECT, environmentId: STAGING_ENV, userId: OTHER_USER, componentType: "database", name: "main", op: "CREATE", payload: { name: "main" } },
		];
		const { decideAndStageProposalChanges } = await server();
		const result = await decideAndStageProposalChanges(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
			{ environmentId: STAGING_ENV },
		);
		expect(result.ok).toBe(true);
		expect(db.value.staged).toHaveLength(1);
		expect(db.value.staged?.[0]).toMatchObject({ environmentId: STAGING_ENV, userId: PERSON, payload: { name: "main", engine: "postgres" } });
	});

	it("takes a staged change back out when it is rejected", async () => {
		seed();
		const { decideAndStageProposalChanges } = await server();
		await decideAndStageProposalChanges(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
			{ environmentId: null },
		);
		expect(db.value.staged).toHaveLength(1);
		const back = await decideAndStageProposalChanges(
			{ proposal_id: PROPOSAL, revision: 4, decisions: [{ key: "database:main", decision: "rejected" }] },
			{ environmentId: null },
		);
		if (!back.ok) throw new Error(back.reason);
		expect(back.staging.unstaged).toEqual(["database:main"]);
		expect(db.value.staged).toEqual([]);
	});

	it("stages nothing and records nothing when refused: a stale revision, an unknown environment, an unplaced proposal", async () => {
		seed();
		const { decideAndStageProposalChanges } = await server();
		const accept = { decisions: [{ key: "database:main", decision: "accepted" as const }], proposal_id: PROPOSAL };
		expect(await decideAndStageProposalChanges({ ...accept, revision: 2 }, { environmentId: null })).toEqual({
			ok: false,
			reason: "stale_revision",
		});
		expect(
			await decideAndStageProposalChanges({ ...accept, revision: 3 }, { environmentId: "00000000-0000-4000-8000-00000000dfff" }),
		).toEqual({ ok: false, reason: "unknown_environment" });
		expect(db.value.staged).toEqual([]);
		expect(db.value.proposals[0]?.revision).toBe(3);

		resetProposalDb(db.value);
		db.value.environments = [{ id: DEFAULT_ENV, projectId: PROJECT, isDefault: true }];
		seed({ placed: false });
		expect(await decideAndStageProposalChanges({ ...accept, revision: 3 }, { environmentId: null })).toEqual({
			ok: false,
			reason: "not_placed",
		});
		expect(db.value.staged).toEqual([]);
		expect(db.value.proposals[0]?.changeset?.changes.every((c) => c.decision === "pending")).toBe(true);
	});

	it("refuses a person who may see the project but not edit it, before anything is staged", async () => {
		seed();
		const { ForbiddenError } = await import("@/lib/authz/types");
		spies.authorizeRead.mockImplementation(async (action, resource) => {
			if (action === "edit") throw new ForbiddenError("edit", { type: "project", id: resource.id });
		});
		const { decideAndStageProposalChanges } = await server();
		await expect(
			decideAndStageProposalChanges(
				{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
				{ environmentId: null },
			),
		).rejects.toBeInstanceOf(ForbiddenError);
		expect(db.value.staged).toEqual([]);
		expect(db.value.proposals[0]?.revision).toBe(3);
	});

	it("names the agent and the person on an agent's decision, and stages for the person", async () => {
		seed();
		acting.actor = {
			userId: PERSON,
			orgId: ORG,
			credential: "agent_oauth",
			credentialRef: "claude-code-client",
			ceiling: { scopes: ["read", "design"], projectIds: [PROJECT] },
		};
		const { decideAndStageProposalChanges } = await server();
		const result = await decideAndStageProposalChanges(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "network", decision: "accepted" }] },
			{ environmentId: null },
		);
		if (!result.ok) throw new Error(result.reason);
		expect(result.changeset.changes.find((c) => c.key === "network")?.decided_by).toMatchObject({
			user_id: PERSON,
			credential: "agent_oauth",
			client_id: "claude-code-client",
		});
		// A singleton is staged by its component type alone.
		expect(db.value.staged).toEqual([expect.objectContaining({ componentType: "network", name: null, userId: PERSON })]);
	});

	it("runs the board's cloud-account check on what it stages, and refuses an account the decider may not use (#8827)", async () => {
		const placed = { ...change("database:main", "database", "main"), payload: { name: "main", engine: "postgres", cloud_identity_id: ACCOUNT } };
		seed({ changes: [placed] });
		const { decideAndStageProposalChanges } = await server();
		const accept = { proposal_id: PROPOSAL, decisions: [{ key: "database:main", decision: "accepted" as const }] };

		// The decider has no use of the account the proposal is placed on: refused at staging, as the board refuses.
		spies.usable = new Set();
		expect(await decideAndStageProposalChanges({ ...accept, revision: 3 }, { environmentId: null })).toEqual({
			ok: false,
			reason: "unusable_identity",
		});
		expect(spies.identityCheck).toHaveBeenCalledWith(
			expect.anything(),
			{ "database:main": placed.payload },
			{ orgId: ORG, personalAuthorId: PERSON, existing: { projectId: PROJECT, environmentId: DEFAULT_ENV } },
		);
		expect(db.value.staged).toEqual([]);
		expect(db.value.proposals[0]?.revision).toBe(3);

		// The same decider once the account is theirs to use: staged.
		spies.usable = new Set([ACCOUNT]);
		const result = await decideAndStageProposalChanges({ ...accept, revision: 3 }, { environmentId: null });
		expect(result.ok).toBe(true);
		expect(db.value.staged).toHaveLength(1);
	});

	it("records the decisions of a proposal no project holds yet, and stages nothing", async () => {
		seed({ projectId: null });
		const { decideAndStageProposalChanges } = await server();
		const result = await decideAndStageProposalChanges(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
			{ environmentId: null },
		);
		if (!result.ok) throw new Error(result.reason);
		expect(result.staging).toEqual({ project_id: null, environment_id: null, staged: [], unstaged: [] });
		expect(db.value.staged).toEqual([]);
	});

	it("leaves the board's own call unstaged: decideProposalChanges records and stages nothing", async () => {
		seed();
		const { decideProposalChanges } = await server();
		const result = await decideProposalChanges({
			proposal_id: PROPOSAL,
			revision: 3,
			decisions: [{ key: "database:main", decision: "accepted" }],
		});
		expect(result.ok).toBe(true);
		expect(db.value.staged).toEqual([]);
	});
});
