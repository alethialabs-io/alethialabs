// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getServiceDb } from "@/lib/db";
import { cloudProvider } from "@/lib/db/schema";
import { jobsRunnerMustStop } from "@/lib/jobs/runner-stop";
import { verifyRunnerToken } from "@/lib/runners/auth";
import {
	RUNNER_CAPABILITIES_HEADER,
	parseRunnerCapabilities,
} from "@/lib/runners/snapshot-capabilities";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { log } from "@/lib/observability/log";

// Runners report the cloud providers their image can execute (per-cloud routing).
// Validated against the cloud_provider enum so only real providers reach the column.
// `.nullish()` because the full/"any provider" runner sends providers: null (its
// nil slice) to mean "no update" — distinct from a per-cloud image's ["aws"].
const providersSchema = z.array(z.enum(cloudProvider.enumValues)).nullish();

export async function POST(req: Request) {
	const { runnerId, tokenHash, error: authError } =
		await verifyRunnerToken(req);
	if (authError) return authError;

	let runnerVersion: string | null = null;
	let providers: string[] | null = null;
	try {
		const body = await req.json();
		runnerVersion = body.version ?? null;
		const parsed = providersSchema.safeParse(body.providers);
		if (!parsed.success) {
			return NextResponse.json(
				{ error: "Invalid providers (must be cloud_provider values)" },
				{ status: 400 },
			);
		}
		providers = parsed.data && parsed.data.length > 0 ? parsed.data : null;
	} catch {
		// Older runners send an empty body — that's fine (no version/providers update).
	}

	// Postgres array literal (values are enum-validated above); NULL keeps the
	// existing supported_providers (the full image reports none → stays "any").
	const providersLiteral = providers ? `{${providers.join(",")}}` : null;

	// The capabilities this runner advertises, stamped on runners.capabilities (#6458): claim_next_job
	// asks whether a LIVE runner in a job's pool has a capability the claiming runner lacks, and a
	// runner that is busy with a long job is kept "known capable" by its heartbeat, not only its
	// claims. A runner without the header stamps none. Joined and split in SQL, as in the claim route.
	const capabilityList = [...parseRunnerCapabilities(req.headers.get(RUNNER_CAPABILITIES_HEADER))].join(",");

	try {
		const db = getServiceDb();
		await db.execute(
			sql`select runner_heartbeat(${runnerId}::uuid, ${tokenHash}, ${runnerVersion}, ${providersLiteral}::cloud_provider[], string_to_array(${capabilityList}::text, ','))`,
		);
		// The jobs this runner must stop (lib/jobs/runner-stop.ts): its jobs the console cancelled — the
		// fallback for a wake-stream cancel event dropped while its SSE was disconnected — and its jobs
		// recover_stale_jobs failed while it was still alive, which no other path tells it about (#9468).
		// The runner stops each one it is still running (cancelIfRunning is a no-op for the rest).
		const stop = await jobsRunnerMustStop(db, runnerId);
		return NextResponse.json({
			success: true,
			cancelled_job_ids: stop,
		});
	} catch (err) {
		log.error("Heartbeat error", { err });
		return NextResponse.json(
			{ error: "Failed to update heartbeat" },
			{ status: 500 },
		);
	}
}
