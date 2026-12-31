// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10665: the one writer. What a row carries — the typed actor, the surface, the place, the event name —
// whether it comes through the PDP's recordActivity, recordSystemActivity, or the writer directly. Only
// the insert is a stand-in.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ values: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/alerts/emit", () => ({ emitActionEvent: vi.fn() }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({ insert: () => ({ values: h.values }) }),
}));

import { recordActivity, recordAllowed, recordSystemActivity } from "@/lib/authz/activity";
import { activityEventValues } from "@/lib/events/record";
import { actorFromScope } from "@/lib/events/actor";
import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";
import type { Actor } from "@/lib/authz/types";

const USER = "11111111-1111-1111-1111-111111111111";
const ORG = "22222222-2222-2222-2222-222222222222";

/** The single row written. */
function written(): Record<string, unknown> {
	expect(h.values).toHaveBeenCalledTimes(1);
	const [row] = h.values.mock.calls[0] ?? [];
	if (typeof row !== "object" || row === null) throw new Error("no row written");
	return { ...row };
}

beforeEach(() => {
	vi.clearAllMocks();
	h.values.mockReturnValue(Promise.resolve());
});

describe("recordActivity writes the typed actor", () => {
	it("an MCP agent is recorded as an agent for its person, not as the person", () => {
		const agent: Actor = { userId: USER, orgId: ORG, credential: "agent_oauth", credentialRef: "oauth-client-1" };
		recordActivity(agent, "edit", { type: "project", id: "33333333-3333-3333-3333-333333333333" }, { resourceName: "payments-api", actor: { client: "Claude Code" } });
		expect(written()).toMatchObject({
			actor_id: USER,
			actor_kind: "agent",
			via: "mcp",
			client: "Claude Code",
			credential_ref: "oauth-client-1",
			project_id: "33333333-3333-3333-3333-333333333333",
			event: "project.edit",
		});
	});

	it("a service token is recorded as a token minted by its person", () => {
		const token: Actor = { userId: USER, orgId: ORG, credential: "service_token", credentialRef: "tok-1" };
		recordActivity(token, "plan", { type: "project", id: "p" });
		expect(written()).toMatchObject({ actor_id: USER, actor_kind: "token", credential_ref: "tok-1", via: "cli" });
	});

	it("carries the caller's event name, place and details", () => {
		recordActivity({ userId: USER, orgId: ORG }, "deploy", { type: "project", id: "p" }, {
			event: "deploy.requested",
			place: { environmentId: "e", jobId: "j", approvalId: "a" },
			details: { kind: "plan", plan_sha256: "abc", cost_delta_monthly: 38 },
		});
		expect(written()).toMatchObject({
			event: "deploy.requested",
			project_id: "p",
			environment_id: "e",
			job_id: "j",
			approval_id: "a",
			details: { kind: "plan", plan_sha256: "abc", cost_delta_monthly: 38 },
		});
	});

	it("recordAllowed passes the place and the event through", () => {
		recordAllowed({ userId: USER, orgId: ORG }, "destroy", { type: "project", id: "p" }, { resourceName: "x", event: "environment.destroy_requested", place: { environmentId: "e" } });
		expect(written()).toMatchObject({ event: "environment.destroy_requested", environment_id: "e", resource_name: "x" });
	});

	it("a failed write is logged, never thrown into the request", async () => {
		h.values.mockReturnValue(Promise.reject(new Error("db down")));
		expect(() => recordActivity({ userId: USER, orgId: ORG }, "edit", { type: "org", id: ORG })).not.toThrow();
		await new Promise((r) => setTimeout(r, 0));
	});
});

describe("recordSystemActivity", () => {
	it("writes the system actor as kind system", async () => {
		await recordSystemActivity(ORG, "cluster_missing", { type: "environment", id: "e" }, { reason: "gone", resourceName: "prod" });
		expect(written()).toMatchObject({ actor_id: SYSTEM_ACTOR_ID, actor_kind: "system", via: "schedule", environment_id: "e", event: "environment.cluster_missing" });
	});
});

describe("activityEventValues", () => {
	const actor = actorFromScope({ userId: USER, orgId: ORG });

	it("a job resource is its own place; an explicit place wins field by field", () => {
		const v = activityEventValues({ orgId: ORG, actor, action: "edit", resource: { type: "job", id: "j1" }, place: { projectId: "p1" } });
		expect(v).toMatchObject({ job_id: "j1", project_id: "p1", environment_id: null, component_id: null });
		const w = activityEventValues({ orgId: ORG, actor, action: "edit", resource: { type: "job", id: "j1" }, place: { jobId: "j2" } });
		expect(w.job_id).toBe("j2");
	});

	it("names the event by the legacy rule when the caller gives none", () => {
		expect(activityEventValues({ orgId: ORG, actor, action: "verify_exception.ended", resource: { type: "job" } }).event).toBe("verify_exception.ended");
		expect(activityEventValues({ orgId: ORG, actor, action: "assign", resource: { type: "grant" } })).toMatchObject({
			event: "grant.assign",
			decision: true,
			resource_id: null,
			reason: null,
			details: null,
		});
	});
});
