// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The job log download (Jobs S10): the whole log as a text file, for a reader the log stream would
// serve, and nothing for anyone else.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ID = "7b9d1f3a-5c7e-4a9b-8d1f-3a5c7e9b1d2f";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

const h = vi.hoisted(() => ({
	owner: "u-1" as string | null,
	forbid: null as Response | null,
	jobRows: [] as unknown[],
	/** The log rows each read answers, in order. */
	batches: [] as unknown[][],
	afters: [] as unknown[],
	visible: true,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/owner", () => ({ getOwner: async () => h.owner }));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: async (userId: string) => ({ userId, orgId: ORG }) }));
vi.mock("@/lib/auth/step-up", () => ({
	requestSignInPolicyDecision: async () => ({ kind: "ok" }),
	apiSignInPolicyRefusal: () => new Response("step up", { status: 403 }),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeUserId: async () => h.forbid }));
vi.mock("@/lib/jobs/visibility", () => ({ isJobVisible: async () => h.visible }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: (cond: unknown) => ({
					limit: async () => h.jobRows,
					orderBy: () => ({
						limit: async () => {
							h.afters.push(cond);
							return h.batches.shift() ?? [];
						},
					}),
				}),
			}),
		}),
	}),
}));

import { GET } from "@/app/api/stream/jobs/[id]/download/route";

const call = (id = ID) => GET(new Request(`https://x/api/stream/jobs/${id}/download`), { params: Promise.resolve({ id }) });

beforeEach(() => {
	h.owner = "u-1";
	h.forbid = null;
	h.jobRows = [{ org_id: ORG, project_id: null, job_type: "DEPLOY", environment_id: null, config_snapshot: {} }];
	h.batches = [];
	h.afters = [];
	h.visible = true;
});

describe("GET /api/stream/jobs/:id/download", () => {
	it("sends the whole log as a text file, one line per log line", async () => {
		h.batches = [[{ id: 1, log_chunk: "Initializing…" }, { id: 2, log_chunk: "Apply complete!\n" }]];
		const res = await call();
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(res.headers.get("content-disposition")).toBe('attachment; filename="job-7b9d1f3a.log"');
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		expect(await res.text()).toBe("Initializing…\nApply complete!\n");
	});

	it("sends an empty file for a job that wrote nothing", async () => {
		const res = await call();
		expect(await res.text()).toBe("");
	});

	it("answers a signed-out request 401 and a refused one with the refusal", async () => {
		h.owner = null;
		expect((await call()).status).toBe(401);
		h.owner = "u-1";
		h.forbid = new Response("Forbidden", { status: 403 });
		expect((await call()).status).toBe(403);
	});

	it("answers a job outside the caller's tenancy, or one they cannot see, as not found", async () => {
		h.jobRows = [{ org_id: "another-org", project_id: null, job_type: "DEPLOY", environment_id: null, config_snapshot: {} }];
		expect((await call()).status).toBe(404);
		h.jobRows = [{ org_id: ORG, project_id: "p", job_type: "DEPLOY", environment_id: null, config_snapshot: {} }];
		h.visible = false;
		expect((await call()).status).toBe(404);
	});

	it("answers an id that is not a uuid as not found, before any read", async () => {
		const res = await call("../../etc");
		expect(res.status).toBe(404);
		expect(h.afters).toHaveLength(0);
	});
});
