// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: rotating a registered runner's token, against real Postgres.
//
// Driven through the real CLI route (POST /api/cli/runners/:id/rotate-token) and checked with the
// real runner authentication (`verifyRunnerToken`, lib/runners/auth.ts) — the function every runner
// request passes through. What it proves:
//
//   1. the cut-over is immediate: the old token is refused on the very next request, and the token
//      the route returned is accepted;
//   2. a runner of another org is answered 404 and its token still works;
//   3. a deployed runner is refused (409) and its token still works;
//   4. a wake stream opened with the old token is closed at its next heartbeat, and the runner is
//      not marked lost by it (the real `runnerTokenStillHeld` against the real row).
//
// The CLI caller's authorization is stubbed (its own suite pins it: tests/lib/authz/
// authorize-cli-deferred.test.ts), and so is the activity write; the SQL that finds, scopes and
// rewrites the runner's token, and the SQL that authenticates a runner, are real.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { describeIfDb } from "./db";

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeCliDeferred: vi.fn(),
}));
// The fan-outs are not the subject; the stream's token re-check and presence SQL are.
vi.mock("@/lib/realtime", () => ({
	getWakeTransport: () => ({ subscribe: () => () => {} }),
	getCancelTransport: () => ({ subscribe: () => () => {} }),
}));
vi.mock("@/lib/authz/activity", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/activity")>()),
	recordActivity: vi.fn(),
}));

import { POST as rotatePost } from "@/app/api/cli/runners/[id]/rotate-token/route";
import { GET as wakeGet } from "@/app/api/runners/wake/route";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeCliDeferred } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { runnerUsageSessions, runners } from "@/lib/db/schema";
import { generateRunnerToken, verifyRunnerToken } from "@/lib/runners/auth";

const USER = randomUUID();
const ORG = randomUUID();
const OTHER_ORG = randomUUID();

/** A seeded runner and the plaintext token its row's hash was made from. */
interface Seeded {
	id: string;
	token: string;
}

let registered: Seeded;
let foreign: Seeded;
let deployed: Seeded;
let streamed: Seeded;

/** Inserts a runner of `org` with a fresh token and returns its id and that token. */
async function seed(org: string, provisioning: "registered" | "deployed"): Promise<Seeded> {
	const { token, hash } = generateRunnerToken();
	const [row] = await getServiceDb()
		.insert(runners)
		.values({
			user_id: USER,
			org_id: org,
			name: `it-rotate-${provisioning}-${randomUUID().slice(0, 8)}`,
			operator: "self",
			provisioning,
			token_hash: hash,
			status: "ONLINE",
		})
		.returning({ id: runners.id });
	if (!row) throw new Error("seed: no runner row");
	return { id: row.id, token };
}

/** Whether the runner authentication admits `id` with `token`. */
async function admits(id: string, token: string): Promise<boolean> {
	const req = new Request("https://example.test/api/jobs/claim", {
		method: "POST",
		headers: { "X-Runner-ID": id, "X-Runner-Token": token },
	});
	const result = await verifyRunnerToken(req);
	return !result.error && result.runnerId === id;
}

/** Calls the rotation route for runner `id` as a CLI caller acting in ORG. */
async function rotate(id: string): Promise<Response> {
	const req = new Request(`https://example.test/api/cli/runners/${id}/rotate-token`, { method: "POST" });
	return rotatePost(req, { params: Promise.resolve({ id }) });
}

describeIfDb("rotating a registered runner's token (real Postgres)", () => {
	beforeAll(async () => {
		registered = await seed(ORG, "registered");
		foreign = await seed(OTHER_ORG, "registered");
		deployed = await seed(ORG, "deployed");
		streamed = await seed(ORG, "registered");
	});

	afterAll(async () => {
		const ids = [registered.id, foreign.id, deployed.id, streamed.id];
		// The wake stream's presence refresh opens a usage session for the runner it serves.
		await getServiceDb().delete(runnerUsageSessions).where(inArray(runnerUsageSessions.runner_id, ids));
		await getServiceDb()
			.delete(runners)
			.where(inArray(runners.id, [registered.id, foreign.id, deployed.id, streamed.id]));
	});

	beforeEach(() => {
		vi.mocked(recordActivity).mockClear();
		vi.mocked(authorizeCliDeferred).mockResolvedValue({
			actor: { credential: "session", userId: USER, orgId: ORG },
			credential: "session",
			orgScope: [ORG],
		});
	});

	it("refuses the old token at once and accepts the new one", async () => {
		expect(await admits(registered.id, registered.token)).toBe(true);

		const res = await rotate(registered.id);
		expect(res.status).toBe(200);
		const body: unknown = await res.json();
		if (typeof body !== "object" || body === null || !("runner_token" in body) || typeof body.runner_token !== "string") {
			throw new Error("expected a runner_token in the answer");
		}
		const fresh = body.runner_token;

		expect(fresh).not.toBe(registered.token);
		expect(await admits(registered.id, registered.token)).toBe(false);
		expect(await admits(registered.id, fresh)).toBe(true);
		expect(authorizeCliDeferred).toHaveBeenCalledWith(expect.any(Request), "destroy", {
			type: "runner",
			id: registered.id,
		});
		expect(recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: ORG }),
			"rotate",
			{ type: "runner", id: registered.id },
			expect.objectContaining({ resourceName: expect.stringMatching(/^it-rotate-registered-/) }),
		);
	});

	it("answers 404 for another org's runner, whose token keeps working", async () => {
		const res = await rotate(foreign.id);
		expect(res.status).toBe(404);
		expect(await admits(foreign.id, foreign.token)).toBe(true);
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("refuses a deployed runner with 409, and its token keeps working", async () => {
		const res = await rotate(deployed.id);
		expect(res.status).toBe(409);
		expect(await admits(deployed.id, deployed.token)).toBe(true);
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("answers 404 for an id that is not a UUID, without a database error", async () => {
		const res = await rotate("not-a-runner");
		expect(res.status).toBe(404);
	});

	it("passes the guard's refusal through and changes nothing", async () => {
		const before = await rotate(registered.id);
		const body: unknown = await before.json();
		const current =
			typeof body === "object" && body !== null && "runner_token" in body && typeof body.runner_token === "string"
				? body.runner_token
				: "";

		vi.mocked(authorizeCliDeferred).mockResolvedValueOnce({
			error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
		});
		const res = await rotate(registered.id);
		expect(res.status).toBe(403);
		expect(await admits(registered.id, current)).toBe(true);
	});

	it("closes a wake stream opened with the old token at its next heartbeat, without marking the runner lost", async () => {
		// Only the interval is faked: the database I/O the heartbeat awaits stays real.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const res = await wakeGet(
				new Request("https://example.test/api/runners/wake", {
					headers: { "X-Runner-ID": streamed.id, "X-Runner-Token": streamed.token },
				}),
			);
			expect(res.status).toBe(200);
			const body = res.body;
			if (!body) throw new Error("no stream");
			const reader = body.getReader();
			expect((await reader.read()).done).toBe(false); // the connect-time wake

			// Still held: the first heartbeat pings.
			vi.advanceTimersByTime(10_000);
			expect(new TextDecoder().decode((await reader.read()).value)).toBe(":\n\n");

			expect((await rotate(streamed.id)).status).toBe(200);

			// The next heartbeat finds the token gone and ends the stream.
			vi.advanceTimersByTime(10_000);
			expect((await reader.read()).done).toBe(true);

			// Not marked lost by the old stream: still ONLINE from its last presence refresh. The presence
			// and lost calls are fire-and-forget, so give any stray one time to land before reading.
			await new Promise((resolve) => setTimeout(resolve, 500));
			const [row] = await getServiceDb()
				.select({ status: runners.status })
				.from(runners)
				.where(eq(runners.id, streamed.id));
			expect(row?.status).toBe("ONLINE");
		} finally {
			vi.useRealTimers();
		}
	});
});
