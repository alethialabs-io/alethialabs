// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The MCP proposal tools (#8730): `read_proposal`, `decide_proposal_change` and `place_proposal`,
// served over stood-in proposal-server calls. What is pinned here is the edge: what each tool hands
// the server (the one decision path the board and the CLI share), how a refusal comes back as data
// the agent can act on, and the scopes. Who may decide and what is staged are the server's, pinned in
// tests/lib/proposals/stage.test.ts and server.test.ts.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const proposalServer = vi.hoisted(() => ({
	readProposal: vi.fn(),
	readProjectProposal: vi.fn(),
	decideAndStageProposalChanges: vi.fn(),
	placeProposal: vi.fn(),
}));
vi.mock("@/lib/proposals/server", () => proposalServer);

import { defaultProposalDeps } from "@/lib/ai/mcp/proposal-deps";
import { PROPOSAL_TOOLS } from "@/lib/ai/mcp/proposal-tools";
import { createProposalHandlers, PROPOSAL_TOOL_NAMES, type ProposalDeps } from "@/lib/ai/mcp/proposals";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import type { Actor } from "@/lib/authz/types";
import type { ProposalChangeset, ProposalView } from "@/lib/proposals/contract";

const PROPOSAL = "55555555-5555-4555-8555-555555555555";
const PROJECT = "44444444-4444-4444-8444-444444444444";
const ENV = "66666666-6666-4666-8666-666666666666";
const IDENTITY = "77777777-7777-4777-8777-777777777777";

/** A connected agent acting for a person. */
const ctx = {
	actor: { userId: "u-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1" } satisfies Actor,
	appOrigin: "https://console.example",
};

/** A placed changeset at `revision`. */
function changeset(revision: number): ProposalChangeset {
	return {
		proposal_id: PROPOSAL,
		revision,
		base_design_revision: null,
		placement: { identity_id: IDENTITY, provider: "aws", region: "eu-west-1" },
		changes: [
			{
				key: "database:main",
				op: "CREATE",
				component_type: "database",
				payload: { name: "main" },
				why: [{ repo_url: "r", path: "package.json", signal: "pg", verified: false }],
				confidence: 0.6,
				cost: null,
				decision: "pending",
			},
		],
	};
}

/** Stood-in server calls; each test overrides what it reads. */
function deps(overrides: Partial<ProposalDeps> = {}): ProposalDeps {
	return {
		readProposal: vi.fn(async (): Promise<ProposalView | null> => null),
		readProjectProposal: vi.fn(async (): Promise<ProposalView | null> => null),
		decide: vi.fn(),
		place: vi.fn(),
		...overrides,
	};
}

describe("the proposal tools' declarations", () => {
	it("serves exactly the declared tools, reading with read and deciding with design", () => {
		const handlers = createProposalHandlers(deps());
		expect(Object.keys(handlers)).toEqual([...PROPOSAL_TOOL_NAMES]);
		expect(Object.keys(PROPOSAL_TOOLS)).toEqual([...PROPOSAL_TOOL_NAMES]);
		expect(handlers.read_proposal.scope).toBe("read");
		expect(handlers.decide_proposal_change.scope).toBe("design");
		expect(handlers.place_proposal.scope).toBe("design");
		// Neither write reaches the cloud, and neither claims to be safe to repeat: a repeat is stale.
		// Both replace what is there (a staged change; the placement and prices), so both are destructive.
		for (const tool of [PROPOSAL_TOOLS.decide_proposal_change, PROPOSAL_TOOLS.place_proposal]) {
			expect(tool.annotations).toEqual({
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			});
		}
	});
});

describe("read_proposal", () => {
	it("reads the proposal open on a project, flattened", async () => {
		const readProjectProposal = vi.fn(async (): Promise<ProposalView | null> => ({
			state: "ready",
			proposal_id: PROPOSAL,
			origin: "scan",
			changeset: changeset(3),
		}));
		const out = await createProposalHandlers(deps({ readProjectProposal })).read_proposal.call({ project_id: PROJECT }, ctx);
		expect(readProjectProposal).toHaveBeenCalledWith(PROJECT);
		expect(out).toMatchObject({ state: "ready", revision: 3, placement: { provider: "aws" } });
		expect(out.changes).toEqual([
			expect.objectContaining({ key: "database:main", reasons: 1, verified_reasons: 0, monthly_cost: null, decided_by: null }),
		]);
	});

	it("reads a proposal it may see by its id", async () => {
		const readProposal = vi.fn(async (): Promise<ProposalView | null> => ({
			state: "failed",
			proposal_id: PROPOSAL,
			origin: "rescan",
			failure: "A repository scan did not finish.",
		}));
		const out = await createProposalHandlers(deps({ readProposal })).read_proposal.call({ proposal_id: PROPOSAL }, ctx);
		expect(readProposal).toHaveBeenCalledWith(PROPOSAL);
		expect(out).toMatchObject({ state: "failed", origin: "rescan", failure: "A repository scan did not finish.", revision: null });
	});

	it("answers none for a project with no open proposal, and refuses an id it cannot see", async () => {
		const handlers = createProposalHandlers(deps());
		expect(await handlers.read_proposal.call({ project_id: PROJECT }, ctx)).toMatchObject({ state: "none", changes: [] });
		await expect(handlers.read_proposal.call({ proposal_id: PROPOSAL }, ctx)).rejects.toBeInstanceOf(McpToolRefusal);
	});

	it("takes exactly one of project_id and proposal_id", async () => {
		const handlers = createProposalHandlers(deps());
		await expect(handlers.read_proposal.call({ project_id: PROJECT, proposal_id: PROPOSAL }, ctx)).rejects.toThrow();
		await expect(handlers.read_proposal.call({}, ctx)).rejects.toThrow();
	});
});

describe("decide_proposal_change", () => {
	it("decides through the shared decision path, staged in the environment it names", async () => {
		const decide = vi.fn<ProposalDeps["decide"]>(async () => ({
			ok: true,
			changeset: changeset(4),
			staging: { project_id: PROJECT, environment_id: ENV, staged: ["database:main"], unstaged: [] },
		}));
		const out = await createProposalHandlers(deps({ decide })).decide_proposal_change.call(
			{
				proposal_id: PROPOSAL,
				revision: 3,
				environment_id: ENV,
				decisions: [
					{ key: "database:main", decision: "accepted" },
					{ key: "cache:sessions", decision: "edited", payload: { name: "sessions", size: "small" } },
				],
			},
			ctx,
		);
		expect(decide).toHaveBeenCalledWith(
			{
				proposal_id: PROPOSAL,
				revision: 3,
				decisions: [
					{ key: "database:main", decision: "accepted" },
					{ key: "cache:sessions", decision: "edited", payload: { name: "sessions", size: "small" } },
				],
			},
			{ environmentId: ENV },
		);
		expect(out).toMatchObject({ status: "decided", revision: 4, environment_id: ENV, staged: ["database:main"], reason: null });
	});

	it("answers a refusal as data, with the sentence and the next step", async () => {
		const decide = vi.fn<ProposalDeps["decide"]>(async () => ({ ok: false, reason: "stale_revision" }));
		const out = await createProposalHandlers(deps({ decide })).decide_proposal_change.call(
			{ proposal_id: PROPOSAL, revision: 2, decisions: [{ key: "database:main", decision: "rejected" }] },
			ctx,
		);
		expect(decide).toHaveBeenCalledWith(expect.anything(), { environmentId: null });
		expect(out).toMatchObject({ status: "refused", reason: "stale_revision", revision: null, staged: [] });
		expect(out.message).toContain("Read the proposal again");
	});

	it("refuses an edit without its settings before anything is decided", async () => {
		const decide = vi.fn<ProposalDeps["decide"]>();
		const out = await createProposalHandlers(deps({ decide })).decide_proposal_change.call(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "edited" }] },
			ctx,
		);
		expect(out).toMatchObject({ status: "refused", reason: "invalid_payload", key: "database:main" });
		expect(decide).not.toHaveBeenCalled();
	});

	it("refuses one change decided twice in a call", async () => {
		const decide = vi.fn<ProposalDeps["decide"]>();
		await expect(
			createProposalHandlers(deps({ decide })).decide_proposal_change.call(
				{
					proposal_id: PROPOSAL,
					revision: 3,
					decisions: [
						{ key: "database:main", decision: "accepted" },
						{ key: "database:main", decision: "rejected" },
					],
				},
				ctx,
			),
		).rejects.toBeInstanceOf(McpToolRefusal);
		expect(decide).not.toHaveBeenCalled();
	});
});

describe("place_proposal", () => {
	it("places at the caller's revision and answers the changes priced again", async () => {
		const place = vi.fn<ProposalDeps["place"]>(async () => ({ ok: true, changeset: changeset(4) }));
		const input = { proposal_id: PROPOSAL, revision: 3, identity_id: IDENTITY, region: "eu-central-1" };
		const out = await createProposalHandlers(deps({ place })).place_proposal.call(input, ctx);
		expect(place).toHaveBeenCalledWith(input);
		expect(out).toMatchObject({ status: "placed", revision: 4, staged: [] });
	});

	it("answers an unusable account as a refusal", async () => {
		const place = vi.fn<ProposalDeps["place"]>(async () => ({ ok: false, reason: "unusable_identity" }));
		const out = await createProposalHandlers(deps({ place })).place_proposal.call(
			{ proposal_id: PROPOSAL, revision: 3, identity_id: IDENTITY, region: "eu-central-1" },
			ctx,
		);
		expect(out).toMatchObject({ status: "refused", reason: "unusable_identity" });
	});
});

describe("the default dependencies", () => {
	it("are the proposal server's own calls, so the tools decide through the board's path", () => {
		expect(defaultProposalDeps).toEqual({
			readProposal: proposalServer.readProposal,
			readProjectProposal: proposalServer.readProjectProposal,
			decide: proposalServer.decideAndStageProposalChanges,
			place: proposalServer.placeProposal,
		});
	});
});
