// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8826: the board's own staging writes MERGE with the decisions the CLI and agents stage; they never
// replace them. Each claim is its own test:
//   · a change the CLI accepted and staged survives a board save, a git-managed board's Stage and
//     Discard that do not speak for its component — while the rows the board does replace still go;
//   · a board save whose design takes the change in clears its staged row (it is applied now);
//   · a change taken back is no longer kept;
//   · the board reads the staged decisions with who took them.
//
// Mocked boundary, as in stage.test.ts: the guard, the RLS transaction (a pass-through whose insert
// writes the fake staged table), the repository (an in-memory table the test owns), and the design
// reads and writes the staged-changes actions call around the staging.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import type { DesignProposal } from "@/lib/db/schema";
import type { ProposalChange } from "@/lib/proposals/contract";
import { boardClearableRows } from "@/lib/proposals/stage";
import { type FakeProposalDb, resetProposalDb } from "./fake-repository";

const db = vi.hoisted((): { value: FakeProposalDb } => ({ value: { jobs: [], proposals: [], loads: [], locks: [] } }));
const PERSON = "00000000-0000-4000-8000-0000000000a1";
const ORG = "00000000-0000-4000-8000-0000000000b1";
const acting = vi.hoisted((): { actor: Actor } => ({
	actor: { userId: "00000000-0000-4000-8000-0000000000a1", orgId: "00000000-0000-4000-8000-0000000000b1", credential: "session" },
}));
const live = vi.hoisted((): { design: Record<string, unknown> } => ({ design: {} }));

vi.mock("@/lib/authz/guard", () => ({
	authorize: async () => acting.actor,
	authorizeRead: async () => undefined,
	currentActor: async () => acting.actor,
}));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: async () => undefined }));
vi.mock("@/lib/db", () => ({
	// The board's insert writes the fake staged table, so a test reads one table whoever wrote it.
	withActorScope: (_actor: unknown, fn: (tx: unknown) => unknown) =>
		fn({
			insert: () => ({
				values: async (rows: { project_id: string; environment_id: string; user_id: string; component_type: string; op: ProposalChange["op"]; payload: Record<string, unknown> }[]) => {
					for (const r of rows) {
						db.value.staged?.push({
							projectId: r.project_id,
							environmentId: r.environment_id,
							userId: r.user_id,
							componentType: r.component_type,
							name: typeof r.payload.name === "string" ? r.payload.name : null,
							op: r.op,
							payload: r.payload,
						});
					}
				},
			}),
		}),
}));
vi.mock("@/lib/proposals/repository", async () => {
	const { createFakeRepository: make } = await import("./fake-repository");
	return make(db.value);
});
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: async () => ({ formData: live.design }),
	updateProjectDesign: async () => undefined,
}));
vi.mock("@/lib/cloud-providers/credential-knob-store", () => ({ assertDesignStoresNoNewCredentials: async () => undefined }));
// The data-service limit reads cloud identities; its own tests cover it (data-service-limits-store.test.ts).
vi.mock("@/lib/cloud-providers/data-service-limits-store", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cloud-providers/data-service-limits-store")>()),
	assertDataServiceLimits: async () => undefined,
}));
vi.mock("@/lib/cloud-providers/design-identities", () => ({ assertDesignIdentitiesUsable: async () => undefined }));
vi.mock("@/lib/management-mode/gate", () => ({ guardComponentWrite: async () => undefined }));
vi.mock("@/lib/scanner/infer", () => ({ inferStack: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ recordAiUsage: vi.fn(), meteringFailed: () => () => undefined }));
vi.mock("@/app/server/actions/aws/identities", () => ({ getVerifiedCloudIdentities: async () => [] }));
vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));

const PROJECT = "00000000-0000-4000-8000-00000000e001";
const PROPOSAL = "00000000-0000-4000-8000-00000000f001";
const ENV = "00000000-0000-4000-8000-00000000d001";

/** The live design: a network and nothing else. */
const LIVE = { network: { cidr: "10.0.0.0/16" }, cluster: {}, dns: {}, repositories: {}, databases: [], caches: [] };

/** The board's draft: the live design plus a cache the person added by hand. */
const DRAFT_WITHOUT_IT = { ...LIVE, caches: [{ name: "sessions" }] };

/** The board's draft after the person took the CLI's database in. */
const DRAFT_WITH_IT = { ...DRAFT_WITHOUT_IT, databases: [{ name: "main", engine: "postgres" }] };

/** One proposed database, undecided. */
const DB: ProposalChange = {
	key: "database:main",
	op: "CREATE",
	component_type: "database",
	payload: { name: "main", engine: "postgres" },
	why: [],
	confidence: 0.8,
	cost: null,
	decision: "pending",
};

/** A placed proposal at revision 3 attached to {@link PROJECT}, holding {@link DB}. */
function seed(): void {
	const row: DesignProposal = {
		id: PROPOSAL,
		org_id: ORG,
		project_id: PROJECT,
		origin: "scan",
		status: "ready",
		scan_job_ids: [],
		sources: [],
		inferred_stacks: [],
		evidence: [],
		changeset: {
			proposal_id: PROPOSAL,
			revision: 3,
			base_design_revision: null,
			placement: { identity_id: "00000000-0000-4000-8000-00000000c001", provider: "aws", region: "eu-west-1" },
			changes: [DB],
		},
		failure: null,
		revision: 3,
		model: null,
		input_tokens: null,
		output_tokens: null,
		cached_input_tokens: null,
		created_by: PERSON,
		created_at: new Date(),
		updated_at: new Date(),
	};
	db.value.proposals.push(row);
}

/** The CLI accepts the proposed database, which stages it in {@link ENV}. */
async function cliAccepts(): Promise<void> {
	const { decideAndStageProposalChanges } = await import("@/lib/proposals/server");
	acting.actor = { userId: PERSON, orgId: ORG, credential: "cli_session" };
	const result = await decideAndStageProposalChanges(
		{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
		{ environmentId: null },
	);
	if (!result.ok) throw new Error(result.reason);
	acting.actor = { userId: PERSON, orgId: ORG, credential: "session" };
}

/** What is staged in {@link ENV}, as component type and name. */
function stagedNow(): string[] {
	return (db.value.staged ?? []).map((r) => `${r.componentType}:${r.name ?? ""}`).sort();
}

beforeEach(() => {
	resetProposalDb(db.value);
	db.value.environments = [{ id: ENV, projectId: PROJECT, isDefault: true }];
	live.design = LIVE;
	acting.actor = { userId: PERSON, orgId: ORG, credential: "session" };
	seed();
});

describe("a board save never wipes what the CLI or an agent staged (#8826)", () => {
	it("keeps a CLI-staged change through a board save that does not include it, and still clears what the board replaces", async () => {
		await cliAccepts();
		// A row the CLI's design route staged earlier: an ordinary staged row, which a save replaces.
		db.value.staged?.push({ projectId: PROJECT, environmentId: ENV, userId: PERSON, componentType: "bucket", name: "logs", op: "CREATE", payload: { name: "logs" } });
		expect(stagedNow()).toEqual(["bucket:logs", "database:main"]);

		const { applyStagedChanges } = await import("@/app/server/actions/staged-changes");
		await applyStagedChanges(PROJECT, ENV, DRAFT_WITHOUT_IT as never);

		expect(stagedNow()).toEqual(["database:main"]);
		expect(db.value.locks).toContain(`proposal-row:${PROPOSAL}`);
	});

	it("clears the staged row once a board save includes the change: the design now holds it", async () => {
		await cliAccepts();
		const { applyStagedChanges } = await import("@/app/server/actions/staged-changes");
		await applyStagedChanges(PROJECT, ENV, DRAFT_WITH_IT as never);
		expect(stagedNow()).toEqual([]);
	});

	it("keeps it through a git-managed board's Stage, beside the board's own rows", async () => {
		await cliAccepts();
		const { stageChanges } = await import("@/app/server/actions/staged-changes");
		await stageChanges(PROJECT, ENV, DRAFT_WITHOUT_IT as never);
		expect(stagedNow()).toEqual(["cache:sessions", "database:main"]);
		// The board's Stage that does include it replaces it with the board's row: one row, not two.
		await stageChanges(PROJECT, ENV, DRAFT_WITH_IT as never);
		expect(stagedNow()).toEqual(["cache:sessions", "database:main"]);
	});

	it("keeps it through Discard, which drops only the draft's changes", async () => {
		await cliAccepts();
		const { discardStagedChanges } = await import("@/app/server/actions/staged-changes");
		await discardStagedChanges(PROJECT, ENV);
		expect(stagedNow()).toEqual(["database:main"]);
	});

	it("no longer keeps a change whose decision was taken back on the board", async () => {
		await cliAccepts();
		const { decideProposalChanges } = await import("@/lib/proposals/server");
		const back = await decideProposalChanges({ proposal_id: PROPOSAL, revision: 4, decisions: [{ key: "database:main", decision: "rejected" }] });
		expect(back.ok).toBe(true);
		const { applyStagedChanges } = await import("@/app/server/actions/staged-changes");
		await applyStagedChanges(PROJECT, ENV, DRAFT_WITHOUT_IT as never);
		expect(stagedNow()).toEqual([]);
	});
});

describe("boardClearableRows", () => {
	it("keeps a row only for an accepted or edited change the board's rows do not cover", () => {
		const staged = [
			{ id: "1", component_type: "database", payload: { name: "main" } },
			{ id: "2", component_type: "database", payload: { name: "other" } },
			{ id: "3", component_type: "network", payload: { cidr: "10.1.0.0/16" } },
		];
		const changes: ProposalChange[] = [
			{ ...DB, decision: "accepted" },
			{ ...DB, key: "network", component_type: "network", payload: { cidr: "10.1.0.0/16" }, decision: "edited" },
		];
		expect(boardClearableRows(staged, changes, []).map((r) => r.id)).toEqual(["2"]);
		// The board speaks for the network, so its row replaces the decided one.
		expect(boardClearableRows(staged, changes, [{ component_type: "network", payload: {} }]).map((r) => r.id)).toEqual(["2", "3"]);
		// Nothing decided: the board replaces everything, as before.
		expect(boardClearableRows(staged, [DB], []).map((r) => r.id)).toEqual(["1", "2", "3"]);
	});
});

describe("readStagedProposalDecisions", () => {
	it("names the staged decisions and who took them, and nothing the board decided", async () => {
		await cliAccepts();
		db.value.names = { [PERSON]: "Ana Ivanova" };
		const { readStagedProposalDecisions } = await import("@/lib/proposals/server");
		expect(await readStagedProposalDecisions(PROJECT)).toEqual([
			{ key: "database:main", environment_ids: [ENV], decider: { name: "Ana Ivanova", you: true, agent: false } },
		]);
		const { applyStagedChanges } = await import("@/app/server/actions/staged-changes");
		await applyStagedChanges(PROJECT, ENV, DRAFT_WITH_IT as never);
		expect(await readStagedProposalDecisions(PROJECT)).toEqual([]);
	});
});
