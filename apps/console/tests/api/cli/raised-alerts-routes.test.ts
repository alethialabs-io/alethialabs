// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET /api/cli/alerts/raised and GET /api/cli/alerts/raised/:id — the read-only CLI parity of the
// alerts the organization raised. What is held here is the BOUNDARY: the guard's refusal is the
// answer; the org read is the authorized actor's, never one the request names; the filters reach the
// read; a value outside a filter's closed set is refused, not dropped.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ authorizeCli: vi.fn() }));
vi.mock("@/lib/approvals/http", () => ({ orgSlugOf: vi.fn(async () => "acme") }));
vi.mock("@/lib/ai/mcp/read-deps", () => ({
	alertPath: (slug: string | null, id: string) => (slug ? `/${slug}/~/alerts?alert=${id}` : `/alerts?alert=${id}`),
}));
vi.mock("@/lib/queries/alerts-feed", async (importOriginal) => ({
	alertWire: (await importOriginal<typeof import("@/lib/queries/alerts-feed")>()).alertWire,
	queryAlertsPage: vi.fn(),
	readAlert: vi.fn(),
}));

import { GET as GET_ONE } from "@/app/api/cli/alerts/raised/[id]/route";
import { GET as LIST } from "@/app/api/cli/alerts/raised/route";
import { orgSlugOf } from "@/lib/approvals/http";
import { authorizeCli } from "@/lib/authz/guard";
import { type AlertRecord, queryAlertsPage, readAlert } from "@/lib/queries/alerts-feed";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "44444444-4444-4444-8444-444444444444";
const ALERT = "88888888-8888-4888-8888-888888888888";

/** A record as the read returns it. */
function record(over: Partial<AlertRecord> = {}): AlertRecord {
	return {
		id: ALERT,
		signal: "system.deploy.failed",
		title: "Deploy failed",
		severity: "critical",
		events: 2,
		lastAt: "2026-12-26T10:05:00.000Z",
		projectName: "web",
		environmentName: "production",
		status: "open",
		subjectKey: "env:e1",
		projectId: PROJECT,
		environmentId: "e1",
		firstAt: "2026-12-26T10:00:00.000Z",
		acknowledgedAt: null,
		snoozedUntil: null,
		resolvedAt: null,
		resolvedReason: null,
		summary: "The deploy failed at apply.",
		...over,
	};
}

/** A request to `path`. */
function req(path: string): Request {
	return new Request(`http://console.test${path}`, { headers: { authorization: "Bearer t" } });
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorizeCli).mockResolvedValue({
		actor: { credential: "session", userId: "u1", orgId: ORG },
		credential: "session",
		orgScope: [ORG],
	} as never);
});

describe("GET /api/cli/alerts/raised", () => {
	it("answers the guard's refusal as it is, and reads nothing", async () => {
		vi.mocked(authorizeCli).mockResolvedValueOnce({ error: new Response("forbidden", { status: 403 }) } as never);
		const res = await LIST(req("/api/cli/alerts/raised"));
		expect(res.status).toBe(403);
		expect(authorizeCli).toHaveBeenCalledWith(expect.anything(), "view_alerts", { type: "alert" });
		expect(queryAlertsPage).not.toHaveBeenCalled();
	});

	it("reads the actor's org with the filters, and gives each row its console path", async () => {
		vi.mocked(queryAlertsPage).mockResolvedValue({ rows: [record()], nextCursor: "next" });
		const res = await LIST(req(`/api/cli/alerts/raised?status=open,snoozed&project=${PROJECT}&limit=5&org=${PROJECT}`));
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.next_cursor).toBe("next");
		expect(body.alerts).toEqual([
			{
				id: ALERT,
				signal: "system.deploy.failed",
				title: "Deploy failed",
				severity: "critical",
				status: "open",
				subject: "env:e1",
				events: 2,
				project_id: PROJECT,
				project: "web",
				environment_id: "e1",
				environment: "production",
				first_at: "2026-12-26T10:00:00.000Z",
				last_at: "2026-12-26T10:05:00.000Z",
				acknowledged_at: null,
				snoozed_until: null,
				resolved_at: null,
				resolved_reason: null,
				summary: "The deploy failed at apply.",
				console_path: `/acme/~/alerts?alert=${ALERT}`,
			},
		]);
		expect(queryAlertsPage).toHaveBeenCalledWith(
			ORG,
			{ status: ["open", "snoozed"], projectId: PROJECT, environmentId: undefined },
			{ cursor: undefined, limit: 5 },
		);
	});

	it("an empty page reads no slug, and no status means every status", async () => {
		vi.mocked(queryAlertsPage).mockResolvedValue({ rows: [], nextCursor: null });
		const res = await LIST(req("/api/cli/alerts/raised"));
		expect(await res.json()).toEqual({ alerts: [], next_cursor: null });
		expect(vi.mocked(queryAlertsPage).mock.lastCall?.[1]).toMatchObject({ status: undefined });
		expect(orgSlugOf).not.toHaveBeenCalled();
	});

	it("refuses a status outside the set, a project that is not an id and a limit above 100", async () => {
		for (const q of ["?status=opne", "?project=web", "?limit=500", "?cursor=garbage"]) {
			const res = await LIST(req(`/api/cli/alerts/raised${q}`));
			expect({ q, status: res.status }).toEqual({ q, status: 400 });
		}
		expect(queryAlertsPage).not.toHaveBeenCalled();
	});
});

describe("GET /api/cli/alerts/raised/:id", () => {
	const params = (id: string) => ({ params: Promise.resolve({ id }) });

	it("answers the alert of the actor's org with its console path", async () => {
		vi.mocked(readAlert).mockResolvedValue(record({ status: "resolved", resolvedReason: "recovered" }));
		const res = await GET_ONE(req(`/api/cli/alerts/raised/${ALERT}`), params(ALERT));
		expect(res.status).toBe(200);
		expect((await res.json()).alert).toMatchObject({
			id: ALERT,
			status: "resolved",
			resolved_reason: "recovered",
			console_path: `/acme/~/alerts?alert=${ALERT}`,
		});
		expect(readAlert).toHaveBeenCalledWith(ORG, ALERT);
	});

	it("answers 404 for an unknown id and for one that is not an id, without reading the latter", async () => {
		vi.mocked(readAlert).mockResolvedValue(null);
		expect((await GET_ONE(req(`/api/cli/alerts/raised/${ALERT}`), params(ALERT))).status).toBe(404);
		expect((await GET_ONE(req("/api/cli/alerts/raised/x"), params("x"))).status).toBe(404);
		expect(readAlert).toHaveBeenCalledTimes(1);
	});

	it("answers the guard's refusal as it is", async () => {
		vi.mocked(authorizeCli).mockResolvedValueOnce({ error: new Response("forbidden", { status: 403 }) } as never);
		expect((await GET_ONE(req(`/api/cli/alerts/raised/${ALERT}`), params(ALERT))).status).toBe(403);
		expect(readAlert).not.toHaveBeenCalled();
	});
});
