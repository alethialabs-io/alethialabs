// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence read, moved from the `getOrgEvidence` server action onto the read router (#6126,
// ADR 0005 D1).
//
// Mocked boundary: the actor, the PDP and the roll-up query. Real: the procedure, the `query` base
// (its refusal mapping and actor binding), oRPC's input validation, and the environment rows /
// facet-count / cloud-bucketing logic and the keyset page cut (lib/queries/evidence-posture.ts) —
// so the result is shaped exactly as the client sees it. The receipt verifier and the trusted-key
// read are mocked too: what is pinned is that the page asks them once and carries their verdict.
// Pinned: the roll-up is asked for the ADDRESSED org over exactly the projects the PDP says the
// reader may view; the personal scope is read like any org (no "No environments yet" for a person
// with environments); the facet shaping; untrusted cloud and state strings cannot widen the filter;
// malformed input — a bad cursor or an oversized limit included — never reaches the database; a
// scope refusal is a typed FORBIDDEN.

import { createRouterClient, ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
	currentActor,
	authorize,
	listAccessible,
	queryOrgEvidence,
	readTrustedSigningKeys,
	verifyReceiptSignature,
	receiptAltered,
} = vi.hoisted(() => ({
		currentActor: vi.fn(),
		authorize: vi.fn(),
		listAccessible: vi.fn(),
		queryOrgEvidence: vi.fn(),
		readTrustedSigningKeys: vi.fn(),
		verifyReceiptSignature: vi.fn(),
		receiptAltered: vi.fn(),
	}));
vi.mock("@/lib/authz/guard", () => ({ currentActor, authorize }));
vi.mock("@/lib/evidence/trusted-keys", () => ({ readTrustedSigningKeys }));
vi.mock("@/lib/evidence/receipt-verify", () => ({ verifyReceiptSignature, receiptAltered }));
vi.mock("@/lib/jobs/visibility", () => ({
	viewableProjectIds: (actor: unknown) => listAccessible(actor, "view", "project"),
}));
vi.mock("@/lib/queries/evidence", () => ({ queryOrgEvidence }));

import { CLOUD_FILTER_VALUES } from "@/components/evidence/evidence-query";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import type { EvidenceEnvRow, OrgEvidence } from "@/lib/queries/evidence";
import type { VerifyReport } from "@/types/jsonb.types";
import { evidenceRouter } from "@/lib/rpc/procedures/evidence";

/** Minimal environment row for shaping tests. */
function mkRow(over: Partial<EvidenceEnvRow> & { id: string }): EvidenceEnvRow {
	return {
		projectId: over.projectId ?? "p1",
		projectName: over.projectName ?? "proj",
		projectSlug: null,
		environmentId: over.id,
		environmentName: over.environmentName ?? over.id,
		stage: over.stage ?? "production",
		provider: over.provider !== undefined ? over.provider : "aws",
		region: over.region ?? "eu-west-1",
		verify: over.verify ?? null,
		drift: over.drift ?? null,
		security: over.security ?? null,
	};
}

/** A roll-up around the given rows (summary counters kept plausible). */
function rollup(rows: EvidenceEnvRow[]): OrgEvidence {
	return {
		rows,
		waivers: [],
		summary: {
			environments: rows.length,
			verified: 0,
			warning: 0,
			failing: 0,
			notEvaluable: 0,
			unverified: rows.length,
			inSync: 0,
			drifted: 0,
			driftUnknown: rows.length,
			activeWaivers: 0,
			criticalHighVulns: 0,
			securityUnknown: rows.length,
		},
	};
}

const ACTOR: Actor = { userId: "user-1", orgId: "org-1", credential: "session" };
const client = createRouterClient(evidenceRouter, { context: { actor: ACTOR } });

beforeEach(() => {
	vi.clearAllMocks();
	currentActor.mockResolvedValue(ACTOR);
	listAccessible.mockResolvedValue(["p1", "p2"]);
	queryOrgEvidence.mockResolvedValue(rollup([]));
	authorize.mockResolvedValue(ACTOR);
	readTrustedSigningKeys.mockResolvedValue([]);
	receiptAltered.mockReturnValue(false);
});

describe("evidence.page — what it asks for", () => {
	it("reads the addressed org over exactly the projects the reader may view", async () => {
		await client.page({});
		expect(listAccessible).toHaveBeenCalledWith(ACTOR, "view", "project");
		expect(queryOrgEvidence).toHaveBeenCalledWith("org-1", ["p1", "p2"]);
	});

	it("reads the personal scope like any org — a person's own environments are evidence too", async () => {
		const personal: Actor = { userId: "user-1", orgId: "user-1", credential: "session" };
		currentActor.mockResolvedValue(personal);
		queryOrgEvidence.mockResolvedValue(rollup([mkRow({ id: "e1" })]));

		const result = await client.page({});
		expect(queryOrgEvidence).toHaveBeenCalledWith("user-1", ["p1", "p2"]);
		expect(result.universeEmpty).toBe(false);
		expect(result.rows.map((r) => r.environmentId)).toEqual(["e1"]);
	});

	it("a reader who may view no project gets an empty roll-up asked over no projects", async () => {
		listAccessible.mockResolvedValue([]);
		await client.page({});
		expect(queryOrgEvidence).toHaveBeenCalledWith("org-1", []);
	});
});

describe("evidence.page — result shape", () => {
	it("is a keyset page: environment rows, an exact end, facets and universeEmpty on page one", async () => {
		queryOrgEvidence.mockResolvedValue(rollup([mkRow({ id: "e1" }), mkRow({ id: "e2", projectId: "p2", projectName: "other" })]));
		const page = await client.page({});
		expect(page.rows.map((r) => r.id)).toEqual(["e2", "e1"]);
		expect(page.nextCursor).toBeNull();
		expect(page.universeEmpty).toBe(false);
		expect(page.facets).not.toBeNull();
	});

	it("a minted cursor goes back through the input schema and reads the next page", async () => {
		const E1 = "00000000-0000-4000-8000-000000000001";
		const E2 = "00000000-0000-4000-8000-000000000002";
		queryOrgEvidence.mockResolvedValue(
			rollup([mkRow({ id: E1, projectId: "p1", projectName: "a" }), mkRow({ id: E2, projectId: "p2", projectName: "b" })]),
		);
		const first = await client.page({ limit: 1 });
		expect(first.rows.map((r) => r.id)).toEqual([E1]);
		const second = await client.page({ limit: 1, cursor: first.nextCursor ?? undefined });
		expect(second.rows.map((r) => r.id)).toEqual([E2]);
		expect(second.nextCursor).toBeNull();
		expect(second.facets).toBeNull();
	});

	it("nothing visible is the universe-empty page (the onboarding render)", async () => {
		expect(await client.page({})).toMatchObject({ rows: [], nextCursor: null, universeEmpty: true });
	});

	it("lists every enum cloud as a cloud option (zero counts included), no 'other' by default", async () => {
		queryOrgEvidence.mockResolvedValue(
			rollup([
				mkRow({ id: "e1", provider: "aws" }),
				mkRow({ id: "e2", provider: "aws" }),
				mkRow({ id: "e3", provider: "hetzner" }),
			]),
		);
		const cloudOptions = (await client.page({})).facets?.cloudOptions ?? [];
		expect(cloudOptions.map((o) => o.value)).toEqual([...CLOUD_FILTER_VALUES]);
		const byValue = new Map(cloudOptions.map((o) => [o.value, o.count]));
		expect(byValue.get("aws")).toBe(2);
		expect(byValue.get("hetzner")).toBe(1);
		expect(byValue.get("gcp")).toBe(0);
	});

	it("adds the 'other' option only when rows fall outside the enum clouds", async () => {
		queryOrgEvidence.mockResolvedValue(
			rollup([mkRow({ id: "e1", provider: null }), mkRow({ id: "e2", provider: "mixed" })]),
		);
		const cloudOptions = (await client.page({})).facets?.cloudOptions ?? [];
		expect(cloudOptions.find((o) => o.value === "other")).toEqual({
			value: "other",
			label: "Other",
			count: 2,
		});
	});
});

describe("evidence.page — filtering", () => {
	const rows = [
		mkRow({ id: "e1", provider: "aws" }),
		mkRow({ id: "e2", provider: "gcp" }),
		mkRow({ id: "e3", provider: null }),
	];

	it("narrows rows to the selected clouds; facet counts stay over the unfiltered roll-up", async () => {
		queryOrgEvidence.mockResolvedValue(rollup(rows));
		const result = await client.page({ cloud: ["aws"] });
		expect(result.rows.map((r) => r.environmentId)).toEqual(["e1"]);
		expect(result.facets?.cloudOptions.find((o) => o.value === "aws")?.count).toBe(1);
		expect(result.facets?.cloudOptions.find((o) => o.value === "gcp")?.count).toBe(1);
	});

	it("selects the null/unknown-provider bucket via 'other'", async () => {
		queryOrgEvidence.mockResolvedValue(rollup(rows));
		const result = await client.page({ cloud: ["other"] });
		expect(result.rows.map((r) => r.environmentId)).toEqual(["e3"]);
	});

	it("ignores unknown cloud and state strings (untrusted input cannot widen the filter)", async () => {
		queryOrgEvidence.mockResolvedValue(rollup(rows));
		const result = await client.page({ cloud: ["not-a-cloud"], state: ["not-a-state"] });
		expect(result.rows).toHaveLength(3);
	});
});

describe("evidence.page — receipt signatures are decided on the server (S6)", () => {
	/** A row whose latest verify sealed a signed receipt. */
	function signedRow(id: string): EvidenceEnvRow {
		const report: VerifyReport = {
			verdict: "pass",
			catalog_version: "c",
			provider: "aws",
			controls: [],
			summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
		};
		return mkRow({
			id,
			verify: {
				jobId: "job-1",
				jobType: "DEPLOY",
				verdict: "pass",
				evaluatedAt: "2026-12-20T10:00:00.000Z",
				hasReceipt: true,
				summary: report.summary,
				report,
				receipt: {
					receipt: { version: "1", plan_sha256: "a", catalog_version: "c", provider: "aws", verdict: "pass", report },
					algorithm: "ed25519",
					signature: "sig",
					public_key: "key",
				},
			},
		});
	}

	it("a page with no receipt reads no keys", async () => {
		queryOrgEvidence.mockResolvedValue(rollup([mkRow({ id: "e1" })]));
		const page = await client.page({});
		expect(readTrustedSigningKeys).not.toHaveBeenCalled();
		expect(page.rows[0]?.signature).toBeUndefined();
	});

	it("reads the trusted keys once per page and carries each receipt's verdict", async () => {
		queryOrgEvidence.mockResolvedValue(rollup([signedRow("e1"), signedRow("e2")]));
		verifyReceiptSignature.mockReturnValue({ ok: true, verified: true, trust: "platform", key_id: "k1" });
		const page = await client.page({});
		expect(authorize).toHaveBeenCalledWith("view", { type: "org" });
		expect(readTrustedSigningKeys).toHaveBeenCalledTimes(1);
		expect(page.rows.map((r) => r.signature)).toEqual([
			{ ok: true, verified: true, trust: "platform", keyId: "k1" },
			{ ok: true, verified: true, trust: "platform", keyId: "k1" },
		]);
	});

	it("a receipt that doesn't match its signature ranks its row ahead of a drifted one, before the page is cut", async () => {
		const drifted = mkRow({
			id: "e-drift",
			projectName: "aaa",
			drift: { inSync: false, drifted: 2, scannedAt: "2026-12-25T10:00:00.000Z", details: [] },
		});
		const altered = { ...signedRow("e-altered"), projectName: "zzz" };
		queryOrgEvidence.mockResolvedValue(rollup([drifted, altered]));
		receiptAltered.mockImplementation((r: { signature?: string }) => r.signature === "sig");
		verifyReceiptSignature.mockReturnValue({ ok: false, verified: false, trust: "none", key_id: null });
		const page = await client.page({ limit: 1 });
		expect(page.rows.map((r) => [r.environmentId, r.attention])).toEqual([["e-altered", "altered"]]);
		expect(page.rows[0]?.states).toContain("altered");
		expect(page.facets?.stateOptions.find((o) => o.value === "altered")?.count).toBe(1);
	});

	it("a key set that cannot be read is handed to the verifier as an error — never trusted, never a refusal", async () => {
		queryOrgEvidence.mockResolvedValue(rollup([signedRow("e1")]));
		readTrustedSigningKeys.mockRejectedValue(new Error("down"));
		verifyReceiptSignature.mockReturnValue({ ok: true, verified: true, trust: "self", key_id: null });
		const page = await client.page({});
		expect(verifyReceiptSignature.mock.calls[0]?.[1]).toBeInstanceOf(Error);
		expect(page.rows[0]?.signature?.trust).toBe("self");
	});
});

describe("evidence.page — refusals and input", () => {
	it("a malformed input never reaches the database", async () => {
		await expect(client.page({ search: "x".repeat(201) })).rejects.toBeInstanceOf(ORPCError);
		await expect(client.page({ state: Array.from({ length: 33 }, () => "stopped") })).rejects.toBeInstanceOf(
			ORPCError,
		);
		await expect(client.page({ cursor: "not-a-cursor" })).rejects.toBeInstanceOf(ORPCError);
		await expect(client.page({ limit: 101 })).rejects.toBeInstanceOf(ORPCError);
		expect(queryOrgEvidence).not.toHaveBeenCalled();
	});

	it("a scope refusal is a typed FORBIDDEN, not an empty roll-up and not a 500", async () => {
		currentActor.mockRejectedValue(new ForbiddenError("view", { type: "org", id: "org-1" }, "no"));
		const err = await client.page({}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ORPCError);
		expect(err instanceof ORPCError && err.code).toBe("FORBIDDEN");
		expect(queryOrgEvidence).not.toHaveBeenCalled();
	});
});
