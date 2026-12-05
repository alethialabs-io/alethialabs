// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The `/api/cli/proposals` routes (#8730) — what `alethia proposal show|accept|reject|place` call.
// The guard, the project and environment resolvers and the proposal server are mocked at their
// boundary, so these pin what each route asks of them (the verb, the open proposal, the revision, the
// environment, the actor the server runs as) and how it answers each refusal.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getInjectedActor } from "@/lib/authz/actor-context";
import type { Actor } from "@/lib/authz/types";
import type { ProposalChangeResult, ProposalChangeset, ProposalView } from "@/lib/proposals/contract";
import type { ProposalStagedResult } from "@/lib/proposals/stage";

const authorizeCli = vi.fn();
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: (req: Request, action: string, resource: unknown) => authorizeCli(req, action, resource),
}));
const resolveCliProjectAuthorized = vi.fn();
vi.mock("@/lib/cli/project-access", () => ({
	resolveCliProjectAuthorized: (actor: unknown, id: string, action: string) => resolveCliProjectAuthorized(actor, id, action),
}));
const resolveCliEnvironment = vi.fn();
vi.mock("@/lib/cli/resolve-project", () => ({
	resolveCliEnvironment: (projectId: string, ref: string) => resolveCliEnvironment(projectId, ref),
}));

/** The actor each proposal-server call ran as, in call order. */
const ranAs: (Actor | undefined)[] = [];
const server = vi.hoisted(() => ({
	readProjectProposal: vi.fn<(projectId: string) => Promise<ProposalView | null>>(),
	decide: vi.fn<(input: unknown, target: { environmentId: string | null }) => Promise<ProposalStagedResult>>(),
	place: vi.fn<(input: unknown) => Promise<ProposalChangeResult>>(),
}));
vi.mock("@/lib/proposals/server", () => ({
	readProjectProposal: (projectId: string) => {
		ranAs.push(getInjectedActor());
		return server.readProjectProposal(projectId);
	},
	decideAndStageProposalChanges: (input: unknown, target: { environmentId: string | null }) => {
		ranAs.push(getInjectedActor());
		return server.decide(input, target);
	},
	placeProposal: (input: unknown) => {
		ranAs.push(getInjectedActor());
		return server.place(input);
	},
}));

import { GET } from "@/app/api/cli/proposals/route";
import { POST as DECIDE } from "@/app/api/cli/proposals/decisions/route";
import { POST as PLACE } from "@/app/api/cli/proposals/placement/route";

const ACTOR: Actor = { userId: "u-1", orgId: "org-a", credential: "cli_session" };
const PROJECT = "44444444-4444-4444-8444-444444444444";
const PROPOSAL = "55555555-5555-4555-8555-555555555555";
const ENV = "66666666-6666-4666-8666-666666666666";
const IDENTITY = "77777777-7777-4777-8777-777777777777";

/** A placed changeset at `revision` with one undecided database. */
function changeset(revision: number, decision: "pending" | "accepted" = "pending"): ProposalChangeset {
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
				payload: { name: "main", engine: "postgres" },
				why: [{ repo_url: "https://github.com/acme/api", path: "package.json", line: 3, signal: '"pg"', verified: true }],
				confidence: 0.9,
				cost: { monthly: 12.5, currency: "USD", basis: "fallback" },
				decision,
			},
		],
	};
}

const READY: ProposalView = { state: "ready", proposal_id: PROPOSAL, origin: "scan", changeset: changeset(3) };

/** A JSON POST the CLI sends. */
function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
	return new Request(`http://x/api/cli/proposals/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	ranAs.length = 0;
	authorizeCli.mockReset().mockResolvedValue({ actor: ACTOR });
	resolveCliProjectAuthorized.mockReset().mockResolvedValue({ id: PROJECT, project_name: "shop" });
	resolveCliEnvironment.mockReset().mockResolvedValue({ id: ENV, name: "staging", stage: "staging" });
	server.readProjectProposal.mockReset().mockResolvedValue(READY);
	server.decide.mockReset();
	server.place.mockReset();
});

describe("GET /api/cli/proposals", () => {
	it("asks project view and answers the open proposal, flattened, as the CLI's actor", async () => {
		const res = await GET(new Request("http://x/api/cli/proposals?project=shop"));
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "shop", "view");
		expect(ranAs).toEqual([ACTOR]);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({ project_id: PROJECT, state: "ready", proposal_id: PROPOSAL, revision: 3 });
		expect(body.changes[0]).toMatchObject({
			key: "database:main",
			decision: "pending",
			monthly_cost: 12.5,
			reasons: 1,
			verified_reasons: 1,
			decided_by: null,
		});
	});

	it("answers state none for a project with no open proposal, and 404 for a project it may not view", async () => {
		server.readProjectProposal.mockResolvedValue(null);
		const none = await GET(new Request("http://x/api/cli/proposals?project=shop"));
		expect(await none.json()).toMatchObject({ state: "none", proposal_id: null, changes: [] });

		resolveCliProjectAuthorized.mockResolvedValue(null);
		const hidden = await GET(new Request("http://x/api/cli/proposals?project=shop"));
		expect(hidden.status).toBe(404);
	});
});

describe("POST /api/cli/proposals/decisions", () => {
	it("decides the open proposal at the caller's revision, staged in the named environment", async () => {
		server.decide.mockResolvedValue({
			ok: true,
			changeset: changeset(4, "accepted"),
			staging: { project_id: PROJECT, environment_id: ENV, staged: ["database:main"], unstaged: [] },
		});
		const res = await DECIDE(
			post("decisions", {
				project: "shop",
				revision: 3,
				environment: "staging",
				decisions: [{ key: "database:main", decision: "accepted" }],
			}),
		);
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "edit", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "shop", "edit");
		expect(resolveCliEnvironment).toHaveBeenCalledWith(PROJECT, "staging");
		expect(server.decide).toHaveBeenCalledWith(
			{ proposal_id: PROPOSAL, revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
			{ environmentId: ENV },
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			project_id: PROJECT,
			proposal_id: PROPOSAL,
			revision: 4,
			environment_id: ENV,
			staged: ["database:main"],
			unstaged: [],
		});
	});

	it("does not reach the proposal for a person who may only view the project", async () => {
		// The project resolver answers null for "edit" to a viewer — the same 404 as an absent project.
		resolveCliProjectAuthorized.mockImplementation(async (_a: unknown, _id: string, action: string) =>
			action === "edit" ? null : { id: PROJECT },
		);
		const res = await DECIDE(
			post("decisions", { project: "shop", revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] }),
		);
		expect(res.status).toBe(404);
		expect(server.decide).not.toHaveBeenCalled();
		expect(server.readProjectProposal).not.toHaveBeenCalled();
	});

	it("runs a request `alethia mcp` made for an agent as an agent-marked actor", async () => {
		server.decide.mockResolvedValue({
			ok: true,
			changeset: changeset(4, "accepted"),
			staging: { project_id: PROJECT, environment_id: ENV, staged: ["database:main"], unstaged: [] },
		});
		await DECIDE(
			post(
				"decisions",
				{ project: "shop", revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] },
				{ "X-Alethia-Agent": "claude-code", "X-Alethia-Agent-Tool": "proposal_accept" },
			),
		);
		expect(ranAs.at(-1)).toEqual({ ...ACTOR, onBehalfOfAgent: true });
		expect(server.decide).toHaveBeenCalledWith(expect.anything(), { environmentId: null });
	});

	it("answers each refusal with its status, code, sentence and next step", async () => {
		const decide = (reason: ProposalStagedResult) => {
			server.decide.mockResolvedValueOnce(reason);
			return DECIDE(
				post("decisions", { project: "shop", revision: 3, decisions: [{ key: "queue:gone", decision: "accepted" }] }),
			);
		};
		const stale = await decide({ ok: false, reason: "stale_revision" });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "stale_revision", key: null, hint: expect.stringContaining("Read the proposal again") });

		const unknown = await decide({ ok: false, reason: "unknown_change", key: "queue:gone" });
		expect(unknown.status).toBe(400);
		expect(await unknown.json()).toMatchObject({ code: "unknown_change", key: "queue:gone" });

		const unplaced = await decide({ ok: false, reason: "not_placed" });
		expect(unplaced.status).toBe(409);
	});

	it("is 404 not_found when the project has no open proposal, and 404 for an unknown environment", async () => {
		server.readProjectProposal.mockResolvedValue(null);
		const none = await DECIDE(
			post("decisions", { project: "shop", revision: 3, decisions: [{ key: "database:main", decision: "accepted" }] }),
		);
		expect(none.status).toBe(404);
		expect(await none.json()).toMatchObject({ code: "not_found" });
		expect(server.decide).not.toHaveBeenCalled();

		resolveCliEnvironment.mockResolvedValue(null);
		const env = await DECIDE(
			post("decisions", {
				project: "shop",
				revision: 3,
				environment: "nope",
				decisions: [{ key: "database:main", decision: "accepted" }],
			}),
		);
		expect(env.status).toBe(404);
		expect(await env.json()).toMatchObject({ code: "unknown_environment" });
	});

	it("refuses a malformed body before reading anything", async () => {
		const res = await DECIDE(post("decisions", { project: "shop", revision: -1, decisions: [] }));
		expect(res.status).toBe(400);
		expect(resolveCliProjectAuthorized).not.toHaveBeenCalled();
	});
});

describe("POST /api/cli/proposals/placement", () => {
	it("places the open proposal at the caller's revision and answers it priced again", async () => {
		server.place.mockResolvedValue({ ok: true, changeset: changeset(4) });
		const res = await PLACE(
			post("placement", { project: "shop", revision: 3, identity_id: IDENTITY, region: "eu-central-1" }),
		);
		expect(server.place).toHaveBeenCalledWith({
			proposal_id: PROPOSAL,
			revision: 3,
			identity_id: IDENTITY,
			region: "eu-central-1",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ state: "ready", revision: 4, origin: "scan" });
	});

	it("answers an unusable account 400 with its code", async () => {
		server.place.mockResolvedValue({ ok: false, reason: "unusable_identity" });
		const res = await PLACE(
			post("placement", { project: "shop", revision: 3, identity_id: IDENTITY, region: "eu-central-1" }),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "unusable_identity" });
	});
});
