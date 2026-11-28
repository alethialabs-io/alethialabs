// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The platform audit discipline, shared by every writer of `platform_audit`: the staff app
// (apps/admin) and the console's own operator routes (the test-organization flag and switch).
//
// A committed `attempt` row, carrying the REQUIRED reason, is written BEFORE the act, so a mutation
// that crashes mid-flight is still on record. A `result` row (`ok` or `error`) is written after.
// Both are plain INSERTs; the table's trigger (console programmables.sql) makes them immutable even
// to the service role that writes them.
//
// The package owns no database connection, so the caller passes the one INSERT it may make. That
// keeps this file free of either app's `getServiceDb`, and keeps both apps writing the same rows.

import type { NewPlatformAudit } from "./schema";
import type { PlatformAuditInput } from "./types";

/** Inserts one `platform_audit` row on the caller's service connection. */
export type PlatformAuditWrite = (row: NewPlatformAudit) => Promise<unknown>;

/** What a platform-operator act is recorded as. */
export interface PlatformAuditEntry {
	/** The operator's email, from a verified identity — never from the request body. */
	actor: string;
	/** A stable slug, e.g. "grant_enterprise" | "set_test_org" | "switch_test_org". */
	action: string;
	/** The target org, or null for a create (the id is the result). */
	orgId: string | null;
	/** REQUIRED free-text justification. Blank throws before anything is written. */
	reason: string;
	/** What the operator asked for, verbatim. */
	input: PlatformAuditInput;
}

/**
 * Runs `run` between an `attempt` row and a `result` row in `platform_audit`. Throws when the reason
 * is blank (nothing is written), rethrows `run`'s error after recording it as `outcome: "error"`.
 */
export async function withPlatformAudit<T>(
	write: PlatformAuditWrite,
	entry: PlatformAuditEntry,
	run: () => Promise<T>,
): Promise<T> {
	const reason = entry.reason?.trim();
	if (!reason) throw new Error("A reason is required for operator actions.");
	const base = {
		actorEmail: entry.actor,
		action: entry.action,
		targetOrgId: entry.orgId,
		input: entry.input,
		reason,
	};
	await write({ ...base, phase: "attempt" });
	try {
		const out = await run();
		await write({ ...base, phase: "result", outcome: "ok" });
		return out;
	} catch (err) {
		await write({
			...base,
			phase: "result",
			outcome: "error",
			detail: err instanceof Error ? err.message : String(err),
		});
		throw err;
	}
}
