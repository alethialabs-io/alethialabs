// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// I10: every refusal of an illegal event is a 409 WITH THE TRANSITION CONTEXT, never a 500 (PX-L5,
// #9383; spec §4.4).
//
// The environment machine refuses an enqueue its CAS does not allow by throwing EnvStateConflictError,
// which carries the refused event (`context`: enqueueDeploy, enqueuePlan, enqueueDestroy). POST
// /api/jobs maps it — and this test drives every enqueue event of the declared table through that
// mapping, so an event added to ENV_TRANSITIONS is covered without editing this file.
//
// Two halves, kept apart on purpose:
//   * the status: 409, never 500 — HOLDS today (#5090 fixed it);
//   * the context in the body — EXPECTED TO FAIL, tracked by the digest finding in #9419: the body is
//     `{ error: <sentence> }` and the sentence is the same for every event, so a client cannot tell a
//     plan in flight from a destroy in flight. When the body names the event, flip `expectedMissing`.
//
// The runner side of I10 (a report from a runner that does not own the job is a 409, not a 500) is
// pinned by tests/api/jobs/status-route.test.ts ("answers 409 when the RPC refuses the post for
// ownership") and by the database tier, which proves the RPC raises that SQLSTATE for every foreign
// report (tests/integration/exercise-state-job.test.ts).

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/projects", () => ({
	planProject: vi.fn(),
	provisionProject: vi.fn(),
	destroyProject: vi.fn(),
}));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: (_actor: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: async () => ({ userId: "user-1", orgId: "org-1" }) }));
vi.mock("@/lib/authz/guard", () => ({ ensureCliOrgAccess: async () => null }));
vi.mock("@/lib/cli/auth", () => ({ verifyCliToken: async () => ({ payload: { sub: "user-1" }, error: null }) }));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { POST } from "@/app/api/jobs/route";
import { destroyProject, planProject, provisionProject } from "@/app/server/actions/projects";
import { EnvStateConflictError } from "@/lib/db/env-status";
import { ENVIRONMENT_ENQUEUE_EVENTS, type EnvironmentEvent } from "@/lib/state-machines/environment";

/** The route's job type for each enqueue event, and the action that raises it. */
const ROUTES: Partial<Record<EnvironmentEvent, { jobType: string; action: typeof provisionProject | typeof planProject | typeof destroyProject }>> = {
	enqueueDeploy: { jobType: "DEPLOY", action: provisionProject },
	enqueuePlan: { jobType: "PLAN", action: planProject },
	enqueueDestroy: { jobType: "DESTROY", action: destroyProject },
};

/** A CLI enqueue through the route under test. */
function post(jobType: string) {
	return POST(
		new Request("https://console.local/api/jobs", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				job_type: jobType,
				configuration_id: "44444444-4444-4444-8444-444444444444",
				environment_id: "55555555-5555-4555-8555-555555555555",
			}),
		}),
	);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("[I10] a refused enqueue answers 409 with its transition context", () => {
	// enqueueAutoHeal has no route: the reconcile loop queues it, and its refusal is a no-op, not a response.
	const routed = ENVIRONMENT_ENQUEUE_EVENTS.filter((e) => e !== "enqueueAutoHeal");

	it("routes every user-driven enqueue event of the declared table", () => {
		expect(routed.filter((e) => ROUTES[e] === undefined)).toEqual([]);
	});

	it.each(routed)("%s refused by the CAS is a 409, never a 500", async (event) => {
		const route = ROUTES[event];
		if (!route) throw new Error(`no route for ${event}`);
		vi.mocked(route.action).mockRejectedValue(new EnvStateConflictError(event));
		const res = await post(route.jobType);
		expect(res.status).toBe(409);
	});

	it("names the refused event in the body — EXPECTED TO FAIL, tracked by #9419 (digest)", async () => {
		const missing: string[] = [];
		for (const event of routed) {
			const route = ROUTES[event];
			if (!route) continue;
			vi.mocked(route.action).mockRejectedValue(new EnvStateConflictError(event));
			const text = await (await post(route.jobType)).text();
			if (!text.includes(event)) missing.push(event);
		}
		// When the body carries the context, this is []: make it the expectation and drop the label.
		const expectedMissing = ["enqueueDeploy", "enqueuePlan", "enqueueDestroy"];
		expect(missing.sort()).toEqual(expectedMissing.sort());
	});
});
