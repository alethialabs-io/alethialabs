// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET /api/cli/approvals and GET /api/cli/approvals/:id — the read-only CLI parity of the console's
// approvals list and decision sheet. What is held here is the BOUNDARY, not the query (that is
// lib/queries/approvals.ts, the console's own builder): the guard's refusal is the answer; the org a
// read is scoped to is the authorized actor's and never one the request names; the project set is the
// PDP's view answer, so a member who may view no project lists nothing and reads nothing; the filters
// reach the builder as the page's own; and a value outside a filter's closed set is refused.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ authorizeCli: vi.fn() }));
vi.mock("@/lib/cli/project-access", () => ({ cliViewableProjectIds: vi.fn() }));
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(),
	withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => unknown) => fn({ scoped: true })),
}));
vi.mock("@/lib/approvals/http", () => ({
	approvePath: (id: string) => `/approvals/${id}`,
	orgSlugOf: vi.fn(async () => "acme"),
	approvePathForOrg: vi.fn(async (_org: string, id: string) => `/acme/~/approvals?selected=${id}`),
}));
vi.mock("@/lib/queries/approvals", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/queries/approvals")>();
	return {
		...actual,
		queryApprovalsPage: vi.fn(actual.queryApprovalsPage),
		readApprovalDetail: vi.fn(actual.readApprovalDetail),
	};
});

import { GET as LIST } from "@/app/api/cli/approvals/route";
import { GET as GET_ONE } from "@/app/api/cli/approvals/[id]/route";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { withActorScope } from "@/lib/db";
import { type ApprovalDetail, type ApprovalListItem, queryApprovalsPage, readApprovalDetail } from "@/lib/queries/approvals";
import { encodeKeysetCursor } from "@/lib/queries/keyset";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const PROJECT = "44444444-4444-4444-8444-444444444444";
const APPROVAL = "55555555-5555-4555-8555-555555555555";
const ENV = "66666666-6666-4666-8666-666666666666";

/** A list row as the builder returns it. */
function row(over: Partial<ApprovalListItem> = {}): ApprovalListItem {
	return {
		id: APPROVAL,
		status: "pending",
		operation: "deploy",
		project_id: PROJECT,
		project_name: "web",
		environment_id: ENV,
		environment_name: "production",
		environment_stage: "production",
		plan_job_id: "77777777-7777-4777-8777-777777777777",
		digest_prefix: "abcd1234",
		requester_user_id: USER,
		requester_name: "Ada",
		requester_credential: "agent_oauth",
		requester_credential_name: "Claude Code",
		requester_credential_ref: "client-1",
		requester_credential_icon: null,
		created_at: "2026-12-26T10:00:00.000Z",
		expires_at: "2026-12-26T11:00:00.000Z",
		decided_at: null,
		approver_user_id: null,
		approver_name: null,
		consumed_job_id: null,
		plan_counts: null,
		verify_verdict: null,
		verify_warnings: 0,
		outcome: null,
		...over,
	};
}

/** A list request with `query`. */
function listReq(query = ""): Request {
	return new Request(`http://console.test/api/cli/approvals${query}`, { headers: { authorization: "Bearer t" } });
}

/** A one-by-id request for `id`. */
async function getOne(id: string): Promise<Response> {
	return GET_ONE(new Request(`http://console.test/api/cli/approvals/${id}`, { headers: { authorization: "Bearer t" } }), {
		params: Promise.resolve({ id }),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorizeCli).mockResolvedValue({
		actor: { credential: "session", userId: USER, orgId: ORG },
		credential: "session",
		orgScope: [ORG],
	} as never);
	vi.mocked(cliViewableProjectIds).mockResolvedValue([PROJECT]);
});

describe("GET /api/cli/approvals", () => {
	it("asks view on projects, and answers the guard's refusal as it is", async () => {
		vi.mocked(authorizeCli).mockResolvedValueOnce({ error: new Response("forbidden", { status: 403 }) } as never);
		const res = await LIST(listReq());
		expect(res.status).toBe(403);
		expect(vi.mocked(authorizeCli).mock.calls[0]?.slice(1)).toEqual(["view", { type: "project" }]);
		expect(queryApprovalsPage).not.toHaveBeenCalled();
	});

	it("lists nothing to a member who may view no project", async () => {
		vi.mocked(cliViewableProjectIds).mockResolvedValueOnce([]);
		// The real builder: with no viewable project it answers empty without reading a row.
		const res = await LIST(listReq());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ approvals: [], next_cursor: null });
		expect(vi.mocked(queryApprovalsPage).mock.calls[0]?.[2]).toEqual([]);
	});

	it("scopes the read to the authorized actor's org, never one the request names", async () => {
		vi.mocked(queryApprovalsPage).mockResolvedValueOnce({ rows: [], nextCursor: null, facets: null, universeEmpty: null });
		await LIST(listReq(`?org=${OTHER_ORG}&organization_id=${OTHER_ORG}`));
		expect(vi.mocked(withActorScope).mock.calls[0]?.[0]).toMatchObject({ orgId: ORG, userId: USER });
		expect(vi.mocked(queryApprovalsPage).mock.calls[0]?.[1]).toBe(ORG);
		expect(vi.mocked(queryApprovalsPage).mock.calls[0]?.[2]).toEqual([PROJECT]);
	});

	it("hands the page's filters and the keyset page to the console's builder", async () => {
		const next = encodeKeysetCursor({ at: "2026-12-26T09:00:00.000Z", id: APPROVAL });
		vi.mocked(queryApprovalsPage).mockResolvedValueOnce({ rows: [row()], nextCursor: next, facets: null, universeEmpty: null });
		const cursor = encodeKeysetCursor({ at: "2026-12-26T12:00:00.000Z", id: APPROVAL });
		const res = await LIST(
			listReq(`?status=pending,approved&operation=destroy&credential=service_token&environment=${ENV}&search=web&limit=10&cursor=${cursor}`),
		);
		expect(res.status).toBe(200);
		const [, , , filter, page] = vi.mocked(queryApprovalsPage).mock.calls[0] ?? [];
		expect(filter).toEqual({
			status: ["pending", "approved"],
			operation: ["destroy"],
			credential: ["service_token"],
			environment: [ENV],
			search: "web",
		});
		expect(page).toEqual({ cursor: { at: "2026-12-26T12:00:00.000Z", id: APPROVAL }, limit: 10 });
		const body = await res.json();
		expect(body.next_cursor).toBe(next);
		expect(body.approvals[0]).toMatchObject({ id: APPROVAL, digest_prefix: "abcd1234", approve_path: `/acme/~/approvals?selected=${APPROVAL}` });
	});

	it("sends no status filter when none is named (every status), and the default page size", async () => {
		vi.mocked(queryApprovalsPage).mockResolvedValueOnce({ rows: [], nextCursor: null, facets: null, universeEmpty: null });
		await LIST(listReq("?status=&search="));
		const [, , , filter, page] = vi.mocked(queryApprovalsPage).mock.calls[0] ?? [];
		expect(filter).toEqual({ status: undefined, operation: undefined, credential: undefined, environment: undefined, search: undefined });
		expect(page).toEqual({ cursor: undefined, limit: 50 });
	});

	it.each([
		["a status outside the closed set", "?status=pendng"],
		["an operation outside the closed set", "?operation=approve"],
		["an environment that is not an id", "?environment=prod"],
		["a limit above the page ceiling", "?limit=101"],
		["a limit of zero", "?limit=0"],
		["a malformed cursor", "?cursor=not-a-cursor"],
	])("refuses %s with 400 and reads nothing", async (_what, query) => {
		const res = await LIST(listReq(query));
		expect(res.status).toBe(400);
		expect(queryApprovalsPage).not.toHaveBeenCalled();
	});
});

describe("GET /api/cli/approvals/:id", () => {
	it("answers the guard's refusal as it is", async () => {
		vi.mocked(authorizeCli).mockResolvedValueOnce({ error: new Response("forbidden", { status: 403 }) } as never);
		expect((await getOne(APPROVAL)).status).toBe(403);
		expect(readApprovalDetail).not.toHaveBeenCalled();
	});

	it("answers 404 for an id that is not a UUID, without a read", async () => {
		const res = await getOne("nope");
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ code: "not_found" });
		expect(readApprovalDetail).not.toHaveBeenCalled();
	});

	it("answers 404 to a member who may view no project (the real read, no row touched)", async () => {
		vi.mocked(cliViewableProjectIds).mockResolvedValueOnce([]);
		const res = await getOne(APPROVAL);
		expect(res.status).toBe(404);
		expect(vi.mocked(readApprovalDetail).mock.calls[0]?.[2]).toEqual([]);
	});

	it("answers 404 for an approval outside the caller's org or projects — the same as one that does not exist", async () => {
		vi.mocked(readApprovalDetail).mockResolvedValueOnce(null);
		const res = await getOne(APPROVAL);
		expect(res.status).toBe(404);
		expect(vi.mocked(readApprovalDetail).mock.calls[0]?.slice(1, 4)).toEqual([ORG, [PROJECT], APPROVAL]);
	});

	it("answers the sheet's read and the path where a person decides it", async () => {
		const detail: ApprovalDetail = { ...row(), note: "ship it", decision_reason: null };
		vi.mocked(readApprovalDetail).mockResolvedValueOnce(detail);
		const res = await getOne(APPROVAL);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ approval: detail, approve_path: `/acme/~/approvals?selected=${APPROVAL}` });
	});
});
