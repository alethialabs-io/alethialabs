// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { timingSafeStrEqual } from "@/lib/auth/internal-auth";
import { getServiceDb } from "@/lib/db";
import { jobs, runners } from "@/lib/db/schema";
import { createHash, randomBytes } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

export type RunnerAuthResult = {
	runnerId: string;
	tokenHash: string;
	/** "managed" | "self" — lets callers require per-job binding for managed runners. */
	operator: string;
	error: NextResponse | null;
};

/** SHA-256 hex digest of a runner token — what we store + compare (never the plaintext). */
export function hashRunnerToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** Mints a fresh runner bearer token + its stored hash. */
export function generateRunnerToken(): { token: string; hash: string } {
	const token = randomBytes(32).toString("hex");
	return { token, hash: hashRunnerToken(token) };
}

export async function verifyRunnerToken(
	req: Request,
): Promise<RunnerAuthResult> {
	const runnerId = req.headers.get("X-Runner-ID");
	const runnerToken = req.headers.get("X-Runner-Token");

	if (!runnerId || !runnerToken) {
		return {
			runnerId: "",
			tokenHash: "",
			operator: "",
			error: NextResponse.json(
				{ error: "Missing X-Runner-ID or X-Runner-Token" },
				{ status: 401 },
			),
		};
	}

	const tokenHash = hashRunnerToken(runnerToken);

	const db = getServiceDb();
	const [runner] = await db
		.select({
			id: runners.id,
			token_hash: runners.token_hash,
			operator: runners.operator,
		})
		.from(runners)
		.where(eq(runners.id, runnerId))
		.limit(1);

	// Constant-time even though both sides are SHA-256 hashes: a plain `!==` still leaks a
	// byte-wise prefix match, and "the compared value is a hash" is a reason it's hard to
	// exploit, not a reason to leave the side channel open. Keeps the last hand-rolled
	// secret compare consistent with the rest of the internal-auth surface.
	if (!runner || !timingSafeStrEqual(tokenHash, runner.token_hash)) {
		return {
			runnerId: "",
			tokenHash: "",
			operator: "",
			error: NextResponse.json(
				{ error: "Invalid runner ID or token" },
				{ status: 401 },
			),
		};
	}

	return { runnerId, tokenHash, operator: runner.operator, error: null };
}

/**
 * True while runner `runnerId` still holds the token whose hash is `tokenHash`: its row exists and
 * its stored `token_hash` is that hash. The wake stream, which outlives one request, asks this on
 * every heartbeat so it follows the runner's current token.
 *
 * A failed read answers false: the caller closes the connection, and a runner that still holds
 * its token reconnects and is authenticated afresh.
 */
export async function runnerTokenStillHeld(runnerId: string, tokenHash: string): Promise<boolean> {
	try {
		const [runner] = await getServiceDb()
			.select({ token_hash: runners.token_hash })
			.from(runners)
			.where(eq(runners.id, runnerId))
			.limit(1);
		return runner !== undefined && timingSafeStrEqual(tokenHash, runner.token_hash);
	} catch {
		return false;
	}
}

/**
 * Confirms the authenticated runner owns the given job. Runner-facing job routes
 * that read job-scoped data (logs, plan artifacts, the job row) MUST call this after
 * verifyRunnerToken — otherwise any valid runner token can read/write another org's
 * job. Returns a 404/403 NextResponse to return as-is, or null when the runner owns it.
 * (The DB functions update_job_status/insert_job_log already enforce the same scope in
 * SQL; this matches that guard at the HTTP layer for the direct-query routes.)
 */
export async function verifyRunnerOwnsJob(
	runnerId: string,
	jobId: string,
): Promise<NextResponse | null> {
	const db = getServiceDb();
	const [job] = await db
		.select({ runner_id: jobs.runner_id })
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);

	if (!job) {
		return NextResponse.json({ error: "Job not found" }, { status: 404 });
	}
	if (job.runner_id !== runnerId) {
		return NextResponse.json(
			{ error: "Runner does not own this job" },
			{ status: 403 },
		);
	}
	return null;
}

/** How a runner may read a job: as the runner that ran it, or as the runner applying its plan. */
export type RunnerJobAccess = "owner" | "applies_plan";

/** The statuses of an apply that is in a runner's hands right now. */
const IN_FLIGHT_APPLY = ["CLAIMED", "PROCESSING"] as const;

/**
 * Confirms the authenticated runner may READ the given job, and says on what ground:
 *
 * - `owner`: the runner owns the job, as {@link verifyRunnerOwnsJob} checks;
 * - `applies_plan`: the job is a PLAN, and this runner holds an in-flight DEPLOY or DESTROY of the
 *   same org that names it as `plan_job_id`. The runner applying a reviewed plan (or tearing down a
 *   reviewed destroy plan, #7455) downloads that plan and reads its status, whichever runner made it.
 *   Only that plan, only while the apply or destroy is claimed or running. Which KIND of plan each may
 *   apply is the runner's check (plan_binding.go), and the console's at insert.
 *
 * Returns the 404/403 to answer with, or the access ground. Writes keep {@link verifyRunnerOwnsJob}.
 */
export async function verifyRunnerMayReadJob(
	runnerId: string,
	jobId: string,
): Promise<{ error: NextResponse; access?: undefined } | { error: null; access: RunnerJobAccess }> {
	const db = getServiceDb();
	const [job] = await db
		.select({ runner_id: jobs.runner_id, job_type: jobs.job_type, org_id: jobs.org_id })
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);

	if (!job) {
		return { error: NextResponse.json({ error: "Job not found" }, { status: 404 }) };
	}
	if (job.runner_id === runnerId) return { error: null, access: "owner" };
	if (job.job_type === "PLAN" && job.org_id !== null) {
		const [apply] = await db
			.select({ id: jobs.id })
			.from(jobs)
			.where(
				and(
					eq(jobs.plan_job_id, jobId),
					eq(jobs.runner_id, runnerId),
					eq(jobs.org_id, job.org_id),
					inArray(jobs.job_type, ["DEPLOY", "DESTROY"]),
					inArray(jobs.status, [...IN_FLIGHT_APPLY]),
				),
			)
			.limit(1);
		if (apply) return { error: null, access: "applies_plan" };
	}
	return {
		error: NextResponse.json({ error: "Runner does not own this job" }, { status: 403 }),
	};
}
