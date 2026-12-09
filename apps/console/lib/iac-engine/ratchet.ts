// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The engine ratchet's write half (IAC-P2f, docs/design/iac-engine-selection.md §3.2).
//
// `project_environments.engine_last_applied` is the newest OpenTofu version that has written an
// environment's state. The runner's resolver never runs an older engine than it (§3.4), because
// upstream promises upgrades within 1.x and does not promise downgrades. This module moves it: when a
// STATE-WRITING job (DEPLOY, DESTROY, STATE_SURGERY) reaches a terminal status — failed and cancelled
// included, since an apply that died part-way may already have written state — the engine the job
// proves ran is recorded, and only ever upward.
//
// The comparison is semantic and done here, not in SQL (no SQL semver). It runs under a row lock on
// the environment, so two terminal jobs landing at once cannot both read the old value and the lower
// of them win.

import { eq } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { projectEnvironments } from "@/lib/db/schema";
import type { ProvisionJobType } from "@/lib/db/schema/enums";
import type { ExecutionMetadata } from "@/types/jsonb.types";
import { parseIacEngine } from "./metadata";

/** The job types that write an environment's state, and so move its ratchet. */
export const STATE_WRITING_JOB_TYPES: readonly ProvisionJobType[] = ["DEPLOY", "DESTROY", "STATE_SURGERY"];

/**
 * An exact OpenTofu version, as the `project_environments` CHECK constraints accept it. A value that
 * does not match is never written: the column would refuse it, and a ratchet read off an unparseable
 * version could not be compared anyway.
 */
const EXACT_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?$/;

/** Trim and drop one leading "v" ("v1.13.11" → "1.13.11"), as the runner's `SameVersion` does. */
function normalize(v: string): string {
	const t = v.trim();
	return t.startsWith("v") ? t.slice(1) : t;
}

/** The normalised version when it is exact, else null. */
function exactVersion(v: string | null | undefined): string | null {
	if (typeof v !== "string") return null;
	const n = normalize(v);
	return EXACT_VERSION.test(n) ? n : null;
}

/** The engine a terminal state-writing job proves wrote state, or null when it recorded none. */
export function engineThatWroteState(metadata: ExecutionMetadata | null): string | null {
	// The signed receipt's `tofu_version` is read from the plan JSON the engine wrote: the strongest
	// evidence. The unsigned `iac_engine.ran` (the binary's own report) is the fallback.
	const signed = exactVersion(metadata?.verify_receipt?.receipt?.tofu_version);
	if (signed) return signed;
	return exactVersion(parseIacEngine(metadata)?.ran);
}

/** Compare two prerelease strings by semver's rules: dot-separated, numeric parts numerically. */
function comparePrerelease(a: string, b: string): number {
	const pa = a.split(".");
	const pb = b.split(".");
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const x = pa[i];
		const y = pb[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const xn = /^\d+$/.test(x);
		const yn = /^\d+$/.test(y);
		if (xn && yn) {
			const d = Number(x) - Number(y);
			if (d !== 0) return d;
		} else if (xn !== yn) {
			return xn ? -1 : 1;
		} else if (x !== y) {
			return x < y ? -1 : 1;
		}
	}
	return 0;
}

/** Compare two exact OpenTofu versions: negative, zero or positive. Throws on a non-version. */
export function compareEngineVersions(a: string, b: string): number {
	const ma = EXACT_VERSION.exec(normalize(a));
	const mb = EXACT_VERSION.exec(normalize(b));
	if (!ma || !mb) {
		throw new Error(`not an exact OpenTofu version: ${!ma ? JSON.stringify(a) : JSON.stringify(b)}`);
	}
	for (let i = 1; i <= 3; i++) {
		const d = Number(ma[i]) - Number(mb[i]);
		if (d !== 0) return d;
	}
	const pa = ma[4];
	const pb = mb[4];
	// A release ranks above any of its prereleases (1.13.0-rc1 < 1.13.0).
	if (pa === undefined && pb === undefined) return 0;
	if (pa === undefined) return 1;
	if (pb === undefined) return -1;
	return comparePrerelease(pa, pb);
}

/** What {@link recordEngineApplied} did: whether it raised the ratchet, from what, to what. */
export interface EngineRatchetOutcome {
	raised: boolean;
	from: string | null;
	to: string | null;
}

/**
 * Raise project_environments.engine_last_applied to the job's engine when it is newer, and record the
 * job. A no-op for a job that does not write state, records no engine, or recorded an older one.
 */
export async function recordEngineApplied(
	tx: Tx,
	job: {
		id: string;
		job_type: ProvisionJobType;
		environment_id: string | null;
		execution_metadata: ExecutionMetadata | null;
	},
): Promise<EngineRatchetOutcome> {
	if (!STATE_WRITING_JOB_TYPES.includes(job.job_type) || !job.environment_id) {
		return { raised: false, from: null, to: null };
	}
	const recorded = engineThatWroteState(job.execution_metadata);
	if (!recorded) return { raised: false, from: null, to: null };

	const [env] = await tx
		.select({ engine_last_applied: projectEnvironments.engine_last_applied })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, job.environment_id))
		.for("update");
	if (!env) return { raised: false, from: null, to: recorded };

	const current = exactVersion(env.engine_last_applied);
	if (current && compareEngineVersions(recorded, current) <= 0) {
		return { raised: false, from: current, to: current };
	}
	await tx
		.update(projectEnvironments)
		.set({ engine_last_applied: recorded, engine_last_applied_job_id: job.id })
		.where(eq(projectEnvironments.id, job.environment_id));
	return { raised: true, from: current, to: recorded };
}
