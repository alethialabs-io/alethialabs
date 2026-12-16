// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #5090: an enqueue the env-status CAS refuses (another job is still in flight on the env) is a
// STATE CONFLICT, and POST /api/jobs must say so with a 409 carrying the action's message. It was a
// 500, so the first cli-demo run past #5061 printed "(status 500)" for a correct refusal — which
// reads as "the console broke" rather than "a job is already running here".
//
// The action module is mocked so the test pins the ROUTE's mapping alone; the throw site
// (enqueueEnvTransition) is what raises the typed error in production.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/app/server/actions/projects", () => ({
	planProject: vi.fn(),
	provisionProject: vi.fn(),
	destroyProject: vi.fn(),
}));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: vi.fn((_actor: unknown, fn: () => unknown) => fn()),
}));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: vi.fn() }));
vi.mock("@/lib/authz/guard", () => ({ ensureCliOrgAccess: vi.fn() }));
vi.mock("@/lib/cli/auth", () => ({ verifyCliToken: vi.fn() }));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
// The service database the route reads the in-flight job through (#9419); undefined unless a test
// sets it, which makes that read fail and answer no in-flight job.
const serviceDb = vi.hoisted(() => {
	const state: { db: unknown } = { db: undefined };
	return state;
});
vi.mock("@/lib/db", () => ({ getServiceDb: () => serviceDb.db }));

import { POST } from "@/app/api/jobs/route";
import {
	destroyProject,
	planProject,
	provisionProject,
} from "@/app/server/actions/projects";
import { getActiveScope } from "@/lib/auth/scope";
import { ensureCliOrgAccess } from "@/lib/authz/guard";
import { verifyCliToken } from "@/lib/cli/auth";
import { EnvStateConflictError } from "@/lib/db/env-status";

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ENV_ID = "55555555-5555-4555-8555-555555555555";
const RESOLVED_ENV_ID = "66666666-6666-4666-8666-666666666666";
const IN_FLIGHT_JOB = "77777777-7777-4777-8777-777777777777";

const conflictBody = z.object({
	error: z.string(),
	code: z.literal("env_state_conflict"),
	event: z.string(),
	environment_id: z.string().nullable(),
	in_flight: z.object({ job_id: z.string(), job_type: z.string(), status: z.string() }).nullable(),
});

/**
 * A service database whose one read — the in-flight job — answers `rows` (or throws `rows` when it
 * is an Error), recording each WHERE it is given.
 */
function inFlightDb(rows: unknown[] | Error, where: unknown[]) {
	return {
		select: () => ({
			from: () => ({
				where: (predicate: unknown) => {
					where.push(predicate);
					return {
						orderBy: () => ({
							limit: async () => {
								if (rows instanceof Error) throw rows;
								return rows;
							},
						}),
					};
				},
			}),
		}),
	};
}

/** POSTs a CLI enqueue body to the route under test. */
function post(body: Record<string, unknown>) {
	return POST(
		new Request("https://console.local/api/jobs", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	serviceDb.db = undefined;
	vi.mocked(verifyCliToken).mockResolvedValue({
		payload: { sub: "user-1" },
		error: null,
	} as never);
	vi.mocked(getActiveScope).mockResolvedValue({
		userId: "user-1",
		orgId: "org-1",
	} as never);
	vi.mocked(ensureCliOrgAccess).mockResolvedValue(null);
});

describe("POST /api/jobs — an env with a job in flight (#5090)", () => {
	it.each([
		["DEPLOY", provisionProject, "enqueueDeploy"],
		["PLAN", planProject, "enqueuePlan"],
		["DESTROY", destroyProject, "enqueueDestroy"],
	] as const)(
		"%s refused by the env-status CAS answers 409 with the action's message",
		async (jobType, action, context) => {
			const conflict = new EnvStateConflictError(context);
			vi.mocked(action).mockRejectedValue(conflict);

			const res = await post({
				job_type: jobType,
				configuration_id: PROJECT_ID,
				environment_id: ENV_ID,
			});

			expect(res.status).toBe(409);
			const body: unknown = await res.json();
			// #9419: the sentence every client shows is kept, and the body names the refused event.
			expect(body).toEqual({
				error: `${conflict.message} The ${jobType} was refused (${context}): No job is in flight on this environment, so its current status does not allow it.`,
				code: "env_state_conflict",
				event: context,
				environment_id: ENV_ID,
				in_flight: null,
			});
			expect(conflict.message).toMatch(/a job may already be in progress/);
		},
	);

	it.each([
		["DEPLOY", provisionProject, "enqueueDeploy", "PLAN"],
		["PLAN", planProject, "enqueuePlan", "DESTROY"],
		["DESTROY", destroyProject, "enqueueDestroy", "DEPLOY"],
	] as const)(
		"%s refused names the job in flight on the environment the action resolved (#9419)",
		async (jobType, action, context, inFlightType) => {
			const where: unknown[] = [];
			serviceDb.db = inFlightDb([{ job_id: IN_FLIGHT_JOB, job_type: inFlightType, status: "QUEUED" }], where);
			// The action resolved the default environment: the request named none.
			vi.mocked(action).mockRejectedValue(new EnvStateConflictError(context, RESOLVED_ENV_ID));

			const res = await post({ job_type: jobType, configuration_id: PROJECT_ID });

			expect(res.status).toBe(409);
			const body = conflictBody.parse(await res.json());
			expect(body.event).toBe(context);
			expect(body.environment_id).toBe(RESOLVED_ENV_ID);
			expect(body.in_flight).toEqual({ job_id: IN_FLIGHT_JOB, job_type: inFlightType, status: "QUEUED" });
			expect(body.error).toContain(`${inFlightType} job ${IN_FLIGHT_JOB} is QUEUED on this environment.`);
			// The read is scoped to the caller's org, the project it named and the refused environment.
			expect(where).toHaveLength(1);
		},
	);

	it("still answers 409, with no in-flight job, when the in-flight read fails", async () => {
		serviceDb.db = inFlightDb(new Error("db down"), []);
		vi.mocked(provisionProject).mockRejectedValue(new EnvStateConflictError("enqueueDeploy", RESOLVED_ENV_ID));

		const res = await post({ job_type: "DEPLOY", configuration_id: PROJECT_ID });

		expect(res.status).toBe(409);
		expect(conflictBody.parse(await res.json()).in_flight).toBeNull();
	});

	it("an UNtyped failure from the action is still a 500 — only the conflict is re-mapped", async () => {
		vi.mocked(provisionProject).mockRejectedValue(new Error("db exploded"));

		const res = await post({
			job_type: "DEPLOY",
			configuration_id: PROJECT_ID,
			environment_id: ENV_ID,
		});

		expect(res.status).toBe(500);
		const body: unknown = await res.json();
		expect(body).toEqual({ error: "db exploded" });
	});
});
