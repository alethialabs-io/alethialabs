// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Describe it" on the proposal server (create-project SPEC §3):
//   · a description is stored as a READY proposal of origin `agent`: no scans, no sources, the
//     description's words as each change's reason, UNPLACED (no account or price is read: the screen
//     prices it for the account the person picks) and checked by the board's design check;
//   · a new Fill in replaces the caller's previous unattached one, so each person holds at most one;
//   · it reads back by id for its author, and through the project once attached;
//   · Create attaches it by id, under `edit` on the project, placed where the person chose — and only
//     the caller's own, unattached, `agent` proposal: never a scan proposal, never another person's;
//     a project that already has an open proposal is a typed refusal.
//
// Mocked boundary as in server.test.ts: the guard, the RLS transaction (a pass-through), the
// repository (an in-memory table), the meter, the verified accounts and the live price table.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DescribedInference } from "@/lib/scanner/describe";
import { type FakeProposalDb, resetProposalDb } from "./fake-repository";

const db = vi.hoisted((): { value: FakeProposalDb } => ({ value: { jobs: [], proposals: [], loads: [], locks: [] } }));
const who = vi.hoisted(() => ({ userId: "00000000-0000-4000-8000-0000000000a1", orgId: "00000000-0000-4000-8000-0000000000b1" }));
const spies = vi.hoisted(() => ({
	identities: vi.fn(async (): Promise<{ id: string; provider: string; name: string; displayId: string }[]> => []),
	authorizeRead: vi.fn(async (_action: string, _resource: { type: string; id?: string }) => who),
	currentActor: vi.fn(async () => who),
}));

vi.mock("@/lib/authz/guard", () => ({
	authorize: async () => who,
	authorizeRead: spies.authorizeRead,
	currentActor: spies.currentActor,
}));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: async () => "visible" }));
vi.mock("@/lib/db", () => ({ withActorScope: (_actor: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("@/lib/proposals/repository", async () => {
	const { createFakeRepository: make } = await import("./fake-repository");
	return make(db.value);
});
vi.mock("@/lib/scanner/infer", () => ({ inferStack: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ recordAiUsage: vi.fn(), meteringFailed: () => () => undefined }));
vi.mock("@/app/server/actions/aws/identities", () => ({ getVerifiedCloudIdentities: spies.identities }));
vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));

const server = await import("@/lib/proposals/server");
const { DESCRIBED_ATTACH_WINDOW_HOURS, DESCRIBED_CHECK_WINDOW_HOURS } = await import("@/lib/proposals/describe-sweep");

const PROJECT = "00000000-0000-4000-8000-00000000e001";
const AWS = { id: "00000000-0000-4000-8000-00000000c001", provider: "aws", name: "aws", displayId: "aws" };
const GCP = { id: "00000000-0000-4000-8000-00000000c002", provider: "gcp", name: "gcp", displayId: "gcp" };
const USAGE = { model: "anthropic/test-model", inputTokens: 100, outputTokens: 30, cachedInputTokens: 0 };

/** A description of an API with a database the person asked for and a secret the model reasoned. */
const DESCRIBED: DescribedInference = {
	inference: {
		repo_url: "",
		scan_path: "",
		services: [],
		stack: {
			runtime: "node",
			summary: "An API with a database.",
			scale: "small",
			container: { dockerfile: false },
			needs: [
				{
					kind: "database",
					engine: "postgresql",
					name: "checkout-db",
					confidence: 0.9,
					rationale: "stores orders",
					evidence: [{ path: "", signal: "a Postgres database" }],
				},
				{
					kind: "secret",
					name: "api-keys",
					confidence: 0.6,
					rationale: "holds the payment keys",
					evidence: [{ path: "", signal: "holds the payment keys" }],
				},
			],
		},
	},
	evidence: [
		{ repo_url: "", path: "", signal: "a Postgres database", verified: true },
		{ repo_url: "", path: "", signal: "holds the payment keys", verified: false },
	],
	name: "checkout",
	area: "Europe",
	areaQuote: "EU customers only",
};

beforeEach(() => {
	resetProposalDb(db.value);
	spies.identities.mockResolvedValue([]);
	spies.authorizeRead.mockReset();
	spies.authorizeRead.mockImplementation(async () => who);
	spies.currentActor.mockReset();
	spies.currentActor.mockImplementation(async () => who);
});

describe("storeDescribedProposal", () => {
	it("stores a ready agent proposal with no scans, its reasons the description's words, checked", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(stored.checked).toBe(true);
		const [row] = db.value.proposals;
		expect(row).toMatchObject({
			id: stored.proposalId,
			org_id: who.orgId,
			created_by: who.userId,
			project_id: null,
			origin: "agent",
			status: "ready",
			scan_job_ids: [],
			sources: [],
			model: "anthropic/test-model",
			input_tokens: 100,
		});
		const db0 = stored.changeset.changes.find((c) => c.key === "database:checkout-db");
		expect(db0?.why).toEqual([{ repo_url: "", path: "", signal: "a Postgres database", verified: true }]);
		const secret = stored.changeset.changes.find((c) => c.component_type === "secret");
		expect(secret?.why).toEqual([{ repo_url: "", path: "", signal: "holds the payment keys", verified: false }]);
		// No repository: no source repository change, and nothing names one.
		expect(stored.changeset.changes.some((c) => c.component_type === "source_repo")).toBe(false);
		// Unplaced and unpriced.
		expect(stored.changeset.placement).toBeNull();
		expect(stored.changeset.changes.every((c) => c.cost === null)).toBe(true);
	});

	it("reads no cloud account and no price, even when the caller has accounts", async () => {
		spies.identities.mockResolvedValue([AWS]);
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(spies.identities).not.toHaveBeenCalled();
		expect(stored.changeset.placement).toBeNull();
	});

	it("replaces the caller's previous unattached one, and leaves everyone else's", async () => {
		const first = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const teammate = { ...who, userId: "00000000-0000-4000-8000-0000000000a2" };
		const theirs = await server.storeDescribedProposal(teammate, DESCRIBED, USAGE);
		const second = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(db.value.proposals.map((p) => p.id).sort()).toEqual([theirs.proposalId, second.proposalId].sort());
		expect(db.value.proposals.some((p) => p.id === first.proposalId)).toBe(false);
		expect(db.value.locks).toContain(`proposal-described:${who.orgId}:${who.userId}`);
	});

	it("keeps an attached one when the same person fills in again", async () => {
		db.value.projects = { [PROJECT]: { cloud_identity_id: null, region: "eu-west-1", user_id: who.userId, created_at: new Date() } };
		const first = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(await server.attachDescribedProposal({ project_id: PROJECT, proposal_id: first.proposalId })).toMatchObject({ ok: true });
		await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(db.value.proposals.some((p) => p.id === first.proposalId && p.project_id === PROJECT)).toBe(true);
		expect(db.value.proposals).toHaveLength(2);
	});

	it("reads back by id for its author, and for nobody else while unattached", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(await server.readProposal(stored.proposalId)).toMatchObject({ state: "ready", origin: "agent" });
		spies.currentActor.mockImplementation(async () => ({ ...who, userId: "00000000-0000-4000-8000-0000000000a2" }));
		expect(await server.readProposal(stored.proposalId)).toBeNull();
	});
});

describe("attachDescribedProposal", () => {
	/** PROJECT as the caller just made it, on `identity` in `region`. */
	function madeNow(identity: string | null, region: string, extra: { user_id?: string; created_at?: Date } = {}) {
		db.value.projects = { [PROJECT]: { cloud_identity_id: identity, region, user_id: who.userId, created_at: new Date(), ...extra } };
	}

	beforeEach(() => madeNow(null, "eu-west-1"));

	it("attaches the caller's proposal under edit on the project, placed where the PROJECT runs", async () => {
		spies.identities.mockResolvedValue([AWS, GCP]);
		madeNow(GCP.id, "europe-west3");
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const attached = await server.attachDescribedProposal({ project_id: PROJECT, proposal_id: stored.proposalId });
		expect(attached).toEqual({ ok: true, proposal_id: stored.proposalId, placement: "placed" });
		expect(spies.authorizeRead).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		const view = await server.readProjectProposal(PROJECT);
		if (view?.state !== "ready") throw new Error(`expected ready, got ${view?.state}`);
		expect(view.origin).toBe("agent");
		expect(view.changeset.placement).toEqual({ identity_id: GCP.id, provider: "gcp", region: "europe-west3" });
		expect(db.value.locks).toContain(`proposal-row:${stored.proposalId}`);
	});

	it("answers not_placed when the project's account is not one the caller can use", async () => {
		spies.identities.mockResolvedValue([AWS]);
		madeNow(GCP.id, "europe-west3");
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(await server.attachDescribedProposal({ project_id: PROJECT, proposal_id: stored.proposalId })).toEqual({
			ok: true,
			proposal_id: stored.proposalId,
			placement: "not_placed",
		});
	});

	it("is idempotent: the same proposal attached again answers ok, and the board lands on it", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const input = { project_id: PROJECT, proposal_id: stored.proposalId };
		expect(await server.attachDescribedProposal(input)).toMatchObject({ ok: true });
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: true, proposal_id: stored.proposalId, placement: "placed" });
		expect(db.value.proposals.filter((p) => p.project_id === PROJECT)).toHaveLength(1);
		// The landing the board reads after a Describe create: "Created …" with this proposal.
		expect(await server.readProjectLanding(PROJECT)).toEqual({ state: "attached", proposal_id: stored.proposalId, scan_job_ids: [] });
	});

	it("attaches once: the same proposal on another project answers not_found", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(await server.attachDescribedProposal({ project_id: PROJECT, proposal_id: stored.proposalId })).toMatchObject({ ok: true });
		const OTHER = "00000000-0000-4000-8000-00000000e002";
		db.value.projects = { ...db.value.projects, [OTHER]: { cloud_identity_id: null, region: "eu-west-1", user_id: who.userId, created_at: new Date() } };
		expect(await server.attachDescribedProposal({ project_id: OTHER, proposal_id: stored.proposalId })).toEqual({
			ok: false,
			reason: "not_found",
		});
	});

	it("refuses another person's proposal, a scan proposal and one that does not exist", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const input = { project_id: PROJECT, proposal_id: stored.proposalId };
		const [row] = db.value.proposals;
		if (!row) throw new Error("expected the stored row");
		db.value.proposals = [{ ...row, created_by: "00000000-0000-4000-8000-0000000000a2" }];
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: false, reason: "not_found" });
		db.value.proposals = [{ ...row, origin: "scan" }];
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: false, reason: "not_found" });
		// Gone (swept, replaced, or never there) is `expired`: the screen asks for Fill in again.
		expect(
			await server.attachDescribedProposal({ ...input, proposal_id: "00000000-0000-4000-8000-00000000ffff" }),
		).toEqual({ ok: false, reason: "expired" });
		expect(db.value.proposals.every((p) => p.project_id === null)).toBe(true);
	});

	it("refuses not_new: a project someone else made, an old one, or one that holds another proposal", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const input = { project_id: PROJECT, proposal_id: stored.proposalId };
		madeNow(null, "eu-west-1", { user_id: "00000000-0000-4000-8000-0000000000a2" });
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: false, reason: "not_new" });
		madeNow(null, "eu-west-1", { created_at: new Date(Date.now() - 25 * 60 * 60 * 1000) });
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: false, reason: "not_new" });
		madeNow(null, "eu-west-1");
		const [row] = db.value.proposals;
		if (!row) throw new Error("expected the stored row");
		db.value.proposals.push({ ...row, id: "00000000-0000-4000-8000-00000000eeee", origin: "scan", project_id: PROJECT });
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: false, reason: "not_new" });
		expect(db.value.proposals.find((p) => p.id === stored.proposalId)?.project_id).toBeNull();
	});

	it("answers ok for a concurrent replay that waited on the lock behind the first attach", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const [row] = db.value.proposals;
		if (!row) throw new Error("expected the stored row");
		// The first attach committed while this one waited; this one's landing read ran before it.
		db.value.proposals = [{ ...row, project_id: PROJECT }];
		db.value.race = true;
		expect(await server.attachDescribedProposal({ project_id: PROJECT, proposal_id: stored.proposalId })).toEqual({
			ok: true,
			proposal_id: stored.proposalId,
			placement: "placed",
		});
	});

	it("answers not_new when another proposal wins the race to the project's one open slot", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const [row] = db.value.proposals;
		if (!row) throw new Error("expected the stored row");
		db.value.proposals.push({ ...row, id: "00000000-0000-4000-8000-00000000eeee", origin: "scan", project_id: PROJECT });
		db.value.race = true;
		expect(await server.attachDescribedProposal({ project_id: PROJECT, proposal_id: stored.proposalId })).toEqual({
			ok: false,
			reason: "not_new",
		});
		expect(db.value.proposals.find((p) => p.id === stored.proposalId)?.project_id).toBeNull();
	});

	it("refuses one past the attach window as expired, and attaches one inside it", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const [row] = db.value.proposals;
		if (!row) throw new Error("expected the stored row");
		const input = { project_id: PROJECT, proposal_id: stored.proposalId };
		db.value.proposals = [{ ...row, created_at: new Date(Date.now() - (DESCRIBED_ATTACH_WINDOW_HOURS * 60 + 1) * 60_000) }];
		expect(await server.attachDescribedProposal(input)).toEqual({ ok: false, reason: "expired" });
		db.value.proposals = [{ ...row, created_at: new Date(Date.now() - (DESCRIBED_ATTACH_WINDOW_HOURS * 60 - 5) * 60_000) }];
		expect(await server.attachDescribedProposal(input)).toMatchObject({ ok: true });
	});

	it("asks for edit on the project before it reads anything", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		spies.authorizeRead.mockRejectedValueOnce(new Error("forbidden"));
		await expect(server.attachDescribedProposal({ project_id: PROJECT, proposal_id: stored.proposalId })).rejects.toThrow(
			"forbidden",
		);
		expect(db.value.proposals[0]?.project_id).toBeNull();
	});
});


describe("checkDescribedProposal", () => {
	it("answers ok for the caller's own unattached one inside the check window", async () => {
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		expect(await server.checkDescribedProposal({ proposal_id: stored.proposalId })).toEqual({ ok: true });
	});

	it("answers expired for one gone, past the check window, attached, or another person's", async () => {
		expect(await server.checkDescribedProposal({ proposal_id: "00000000-0000-4000-8000-00000000ffff" })).toEqual({
			ok: false,
			reason: "expired",
		});
		const stored = await server.storeDescribedProposal(who, DESCRIBED, USAGE);
		const [row] = db.value.proposals;
		if (!row) throw new Error("expected the stored row");
		db.value.proposals = [{ ...row, created_at: new Date(Date.now() - (DESCRIBED_CHECK_WINDOW_HOURS * 60 + 1) * 60_000) }];
		expect(await server.checkDescribedProposal({ proposal_id: stored.proposalId })).toEqual({ ok: false, reason: "expired" });
		db.value.proposals = [{ ...row, project_id: PROJECT }];
		expect(await server.checkDescribedProposal({ proposal_id: stored.proposalId })).toEqual({ ok: false, reason: "expired" });
		db.value.proposals = [row];
		spies.currentActor.mockImplementation(async () => ({ ...who, userId: "00000000-0000-4000-8000-0000000000a2" }));
		expect(await server.checkDescribedProposal({ proposal_id: stored.proposalId })).toEqual({ ok: false, reason: "expired" });
	});

	it("checks inside the attach window, which is inside the sweep's", () => {
		expect(DESCRIBED_CHECK_WINDOW_HOURS).toBeLessThan(DESCRIBED_ATTACH_WINDOW_HOURS);
		expect(DESCRIBED_ATTACH_WINDOW_HOURS).toBeLessThan(23);
	});
});
