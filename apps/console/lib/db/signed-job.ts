// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The single stamp for a job insert's config_snapshot signature (Phase A). Wrap every job insert's
// values with signedJob(...) so no enqueue path — console (buildConfigSnapshot), CLI, reconcile,
// canvas-jobs, byo-iac/charts, runner-lifecycle, dispatchers — ships a provisioning snapshot the
// claim endpoint can't authenticate. Centralized here so a new job-insert site is a one-token
// change, not a security gap. See lib/runners/snapshot-sig.ts.
//
// It is also where `requested_via` is stamped (Jobs S4, lib/jobs/requested-via.ts): the surface the
// request came through, read from the actor it bound. A caller that knows better passes its own value,
// which is kept. Display only — the signature above is the security half of this file.

import type { jobs } from "@/lib/db/schema";
import { requestedViaNow } from "@/lib/jobs/requested-via";
import { signSnapshot } from "@/lib/runners/snapshot-sig";

type JobInsert = typeof jobs.$inferInsert;

/**
 * Stamp `config_snapshot_sig` (HMAC of the snapshot) onto a job insert's values, and the surface that
 * asked for it when the values do not say (left out entirely for the console and the system, so a
 * console insert's values are what its caller wrote).
 */
export function signedJob(values: JobInsert): JobInsert {
	const via = values.requested_via === undefined ? requestedViaNow() : null;
	return {
		...values,
		...(via !== null ? { requested_via: via } : {}),
		config_snapshot_sig: signSnapshot(values.config_snapshot ?? {}),
	};
}
