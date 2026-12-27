// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET /api/cli/evidence and GET /api/cli/evidence/exceptions — the read-only CLI parity of the
// Evidence page's environment list and exception log. What is held here is the BOUNDARY, not the
// roll-up (lib/queries/evidence*.ts, the page's own builders): the guard's refusal is the answer; the
// org a read is scoped to is the authorized actor's; the project set is the PDP's view answer; the
// filters reach the builder as the page's own; and the wire drops the report and receipt bodies.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ authorizeCli: vi.fn() }));
vi.mock("@/lib/cli/project-access", () => ({ cliViewableProjectIds: vi.fn() }));
vi.mock("@/lib/evidence/trusted-keys", () => ({ readTrustedSigningKeys: vi.fn(async () => []) }));
vi.mock("@/lib/queries/evidence-posture", () => ({ queryEvidencePosturePage: vi.fn() }));
vi.mock("@/lib/queries/evidence", () => ({ queryEvidenceWaiversPage: vi.fn() }));
vi.mock("@/lib/rpc/procedures/evidence", () => ({
	withSignatureVerdicts: vi.fn(async (page: unknown, readTrusted: () => Promise<unknown>) => {
		await readTrusted();
		return page;
	}),
}));

import { GET as LIST } from "@/app/api/cli/evidence/route";
import { GET as EXCEPTIONS } from "@/app/api/cli/evidence/exceptions/route";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { readTrustedSigningKeys } from "@/lib/evidence/trusted-keys";
import { queryEvidenceWaiversPage } from "@/lib/queries/evidence";
import { queryEvidencePosturePage } from "@/lib/queries/evidence-posture";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const PROJECT = "44444444-4444-4444-8444-444444444444";
const ENV = "66666666-6666-4666-8666-666666666666";
const JOB = "77777777-7777-4777-8777-777777777777";

const actor = { credential: "cli_session", userId: USER, orgId: ORG };

/** A request to `path` with `query`. */
function get(path: string, query = ""): Request {
	return new Request(`https://console.test${path}${query ? `?${query}` : ""}`);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorizeCli).mockResolvedValue({ actor, credential: "cli_session", orgScope: [ORG] } as never);
	vi.mocked(cliViewableProjectIds).mockResolvedValue([PROJECT]);
});

describe("GET /api/cli/evidence", () => {
	it("answers with the guard's refusal and reads nothing", async () => {
		vi.mocked(authorizeCli).mockResolvedValue({ error: new Response(null, { status: 403 }) } as never);
		expect((await LIST(get("/api/cli/evidence"))).status).toBe(403);
		expect(queryEvidencePosturePage).not.toHaveBeenCalled();
	});

	it("reads the actor's org over the projects it may view, with the page's filters, and drops the report bodies", async () => {
		vi.mocked(queryEvidencePosturePage).mockResolvedValue({
			rows: [
				{
					id: ENV,
					environmentId: ENV,
					environmentName: "prod",
					projectId: PROJECT,
					projectName: "web",
					projectSlug: "web",
					stage: "production",
					provider: "aws",
					region: "eu-west-1",
					attention: "drifted",
					states: ["drift"],
					sortText: "web prod",
					verify: { jobId: JOB, jobType: "DEPLOY", verdict: "pass", evaluatedAt: "2026-12-27T10:00:00.000Z", hasReceipt: true, summary: null, report: { secret: "report" }, receipt: null },
					drift: { inSync: false, drifted: 2, scannedAt: "2026-12-27T11:00:00.000Z", details: [{ address: "aws_s3_bucket.a" }] },
					security: null,
					exceptions: [{ jobId: JOB, environmentId: ENV, projectName: "web", environmentName: "prod", controls: ["C1"], reason: "r", by: "Maya", expiry: null, active: true, createdAt: "2026-12-27T09:00:00.000Z" }],
					signature: { ok: true, verified: true, trust: "platform", keyId: "k1" },
				},
			],
			nextCursor: null,
			facets: null,
			universeEmpty: false,
		} as never);
		const res = await LIST(get("/api/cli/evidence", "state=drift,stopped&cloud=aws&search=web&limit=10"));
		expect(res.status).toBe(200);
		expect(queryEvidencePosturePage).toHaveBeenCalledWith(
			ORG,
			[PROJECT],
			{ search: "web", state: ["drift", "stopped"], project: [], cloud: ["aws"] },
			{ cursor: undefined, limit: 10 },
		);
		expect(readTrustedSigningKeys).toHaveBeenCalledWith(actor);
		const body = await res.json();
		expect(body.next_cursor).toBeNull();
		expect(body.environments[0]).toMatchObject({
			environment_id: ENV,
			attention: "drifted",
			verify: { job_id: JOB, verdict: "pass", has_receipt: true },
			drift: { in_sync: false, drifted: 2 },
			signature: { ok: true, trust: "platform", key_id: "k1" },
			exceptions: [{ job_id: JOB, controls: ["C1"], expiry: null }],
		});
		expect(JSON.stringify(body)).not.toContain("report");
		expect(JSON.stringify(body)).not.toContain("aws_s3_bucket");
	});

	it("refuses a limit over the bound and a project that is not an id", async () => {
		expect((await LIST(get("/api/cli/evidence", "limit=500"))).status).toBe(400);
		expect((await LIST(get("/api/cli/evidence", "project=web"))).status).toBe(400);
		expect(queryEvidencePosturePage).not.toHaveBeenCalled();
	});
});

describe("GET /api/cli/evidence/exceptions", () => {
	it("lists the actor's org's exceptions over the projects it may view", async () => {
		vi.mocked(queryEvidenceWaiversPage).mockResolvedValue({
			rows: [
				{
					id: JOB,
					jobId: JOB,
					environmentId: null,
					projectName: null,
					environmentName: null,
					controls: ["C1"],
					reason: "vendor fix pending",
					by: "Maya",
					expiry: "2026-12-30T00:00:00.000Z",
					active: false,
					createdAt: "2026-12-20T09:00:00.000Z",
					ended: { at: "2026-12-21T09:00:00.000Z", by: "Ola", note: null },
				},
			],
			nextCursor: "next",
			facets: null,
			universeEmpty: false,
		});
		const res = await EXCEPTIONS(get("/api/cli/evidence/exceptions"));
		expect(res.status).toBe(200);
		expect(queryEvidenceWaiversPage).toHaveBeenCalledWith(ORG, [PROJECT], expect.objectContaining({ limit: 50 }));
		expect(await res.json()).toEqual({
			exceptions: [
				{
					job_id: JOB,
					environment_id: null,
					project_name: null,
					environment_name: null,
					controls: ["C1"],
					reason: "vendor fix pending",
					by: "Maya",
					expiry: "2026-12-30T00:00:00.000Z",
					active: false,
					created_at: "2026-12-20T09:00:00.000Z",
					ended: { at: "2026-12-21T09:00:00.000Z", by: "Ola", note: null },
				},
			],
			next_cursor: "next",
		});
	});

	it("refuses a cursor that is not one", async () => {
		expect((await EXCEPTIONS(get("/api/cli/evidence/exceptions", "cursor=junk"))).status).toBe(400);
	});
});
