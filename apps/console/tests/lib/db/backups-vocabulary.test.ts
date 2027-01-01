// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The backup and restore tables hold their closed vocabularies as CHECK constraints generated from the
// lists in lib/db/schema/backups.ts. This holds each CHECK and each partial-index predicate to the list
// it was generated from, so a word added to a list without its constraint (or the reverse) fails here.
//
// No Go side exists for these sets yet (packages/core has no backup, restore or drill vocabulary). The one
// Go fact the tables reuse is the receipt signature: packages/core/verify/receipt.go signs only ed25519,
// and its KeyID is the first 8 bytes of sha256(public key) in hex. The last block pins the drill
// receipt's algorithm list and key-id pattern to that source, and to org_signing_key's algorithm.
// It reads the Go source as text: a boundary stated on purpose. It catches a second algorithm or a
// different key-id length added in receipt.go, not a rewrite that drops those exact lines. A rewrite
// like that fails the assertion loudly rather than passing silently.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
	BACKUP_METHODS,
	BACKUP_METHODS_BY_KIND,
	BACKUP_PITR_METHODS,
	BACKUP_POLICY_STATES,
	BACKUP_RESOURCE_KINDS,
	backupPolicies,
	DRILL_CHECK_OUTCOMES,
	DRILL_FINAL_STATES,
	DRILL_LIVE_STATES,
	DRILL_STATES,
	DRILL_TRIGGERS,
	orgSigningKey,
	RECEIPT_SIGNATURE_ALGORITHMS,
	RESTORE_POINT_KINDS,
	RESTORE_RUN_LIVE_STATES,
	RESTORE_RUN_PRE_SWITCH_STATES,
	RESTORE_RUN_STATES,
	RESTORE_RUN_WAITING_STATES,
	restoreDrills,
	restoreRuns,
	SIGNATURE_KEY_ID_PATTERN,
} from "@/lib/db/schema";
import type { RestoreDrillCheck } from "@/types/jsonb.types";

const RECEIPT_GO = join(__dirname, "../../../../../packages/core/verify/receipt.go");
const PROGRAMMABLES = join(__dirname, "../../../lib/db/programmables.sql");

type Table = Parameters<typeof getTableConfig>[0];

/** The SQL text of a drizzle SQL object, raw chunks joined. */
function sqlText(value: { queryChunks: unknown[] }): string {
	return value.queryChunks.map((c) => (typeof c === "object" && c !== null && "value" in c ? String(c.value) : "")).join("");
}

/** The SQL text of one named CHECK constraint on a table. */
function checkSql(table: Table, name: string): string {
	const found = getTableConfig(table).checks.find((c) => c.name === name);
	if (!found) throw new Error(`no check ${name}`);
	return sqlText(found.value);
}

/** The WHERE predicate of one named index on a table. */
function indexWhere(table: Table, name: string): string {
	const found = getTableConfig(table).indexes.find((i) => i.config.name === name);
	if (!found?.config.where) throw new Error(`no partial index ${name}`);
	return sqlText(found.config.where);
}

/** The quoted members of the first `IN (…)` in a SQL text, in order. */
function inMembers(text: string): string[] {
	const m = /IN \(([^)]*)\)/.exec(text);
	if (!m) throw new Error(`no IN list in ${text}`);
	return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** The members of the plpgsql `name CONSTANT text[] := ARRAY[…]` declared inside one function. */
function plpgsqlArray(fn: string, name: string): string[] {
	const sqlFile = readFileSync(PROGRAMMABLES, "utf8");
	const start = sqlFile.indexOf(`FUNCTION public.${fn}()`);
	if (start < 0) throw new Error(`no function ${fn}`);
	const body = sqlFile.slice(start, sqlFile.indexOf("$$;", start));
	const m = new RegExp(`\\b${name} CONSTANT text\\[\\] := ARRAY\\[([^\\]]*)\\]`).exec(body);
	if (!m) throw new Error(`no ${name} in ${fn}`);
	return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** Every key of the drill check shape, optional ones included: TypeScript refuses a missing or extra key. */
const CHECK_KEYS: Required<RestoreDrillCheck> = { check: "", outcome: "pass", evidence_ref: "", measured: 0 };

const TABLES = [
	[backupPolicies, "backup_policies"],
	[restoreRuns, "restore_runs"],
	[restoreDrills, "restore_drills"],
] as const;

describe("each CHECK is generated from its list", () => {
	it.each(TABLES)("%#: the resource kind and method CHECKs of %s", (table, name) => {
		expect(inMembers(checkSql(table, `${name}_resource_kind`))).toEqual([...BACKUP_RESOURCE_KINDS]);
		expect(inMembers(checkSql(table, `${name}_method`))).toEqual([...BACKUP_METHODS]);
		const fits = checkSql(table, `${name}_method_fits_kind`);
		for (const kind of BACKUP_RESOURCE_KINDS) {
			expect(fits).toContain(`(resource_kind = '${kind}' AND method IN (${BACKUP_METHODS_BY_KIND[kind].map((m) => `'${m}'`).join(", ")}))`);
		}
	});

	it("every method belongs to exactly one resource kind", () => {
		const all = BACKUP_RESOURCE_KINDS.flatMap((k) => [...BACKUP_METHODS_BY_KIND[k]]);
		expect([...all].sort()).toEqual([...BACKUP_METHODS].sort());
		for (const m of BACKUP_PITR_METHODS) expect(BACKUP_METHODS_BY_KIND.database).toContain(m);
	});

	it.each([
		[backupPolicies, "backup_policies_state", BACKUP_POLICY_STATES],
		[restoreRuns, "restore_runs_point_kind", RESTORE_POINT_KINDS],
		[restoreRuns, "restore_runs_state", RESTORE_RUN_STATES],
		[restoreRuns, "restore_runs_finished_when_final", RESTORE_RUN_LIVE_STATES],
		[restoreDrills, "restore_drills_trigger_kind", DRILL_TRIGGERS],
		[restoreDrills, "restore_drills_state", DRILL_STATES],
		[restoreDrills, "restore_drills_finished_when_final", DRILL_FINAL_STATES],
		[restoreDrills, "restore_drills_signature_algorithm", RECEIPT_SIGNATURE_ALGORITHMS],
	] as const)("%#: %s", (table, name, list) => {
		expect(inMembers(checkSql(table, name))).toEqual([...list]);
	});

	it("the drill checks CHECK names every outcome, wraps each part in IS TRUE, and reads keys the shape has", () => {
		const text = checkSql(restoreDrills, "restore_drills_checks_shape");
		const outcomes = [...text.matchAll(/@\.outcome == "([a-z]+)"/g)].map((m) => m[1]);
		expect(outcomes).toEqual([...DRILL_CHECK_OUTCOMES]);
		expect(text.match(/IS TRUE/g)).toHaveLength(2);
		expect(Object.keys(CHECK_KEYS)).toEqual(expect.arrayContaining(["check", "outcome"]));
		const outcome: RestoreDrillCheck["outcome"] = CHECK_KEYS.outcome;
		expect(DRILL_CHECK_OUTCOMES).toContain(outcome);
		expect(checkSql(restoreDrills, "restore_drills_succeeded").match(/IS TRUE/g)).toHaveLength(2);
	});
});

describe("the index predicates and the history triggers are the state lists", () => {
	it("one live restore per source covers every live state, on both resource keys", () => {
		for (const idx of ["uq_restore_runs_database", "uq_restore_runs_cluster_scope"]) {
			expect(inMembers(indexWhere(restoreRuns, idx))).toEqual([...RESTORE_RUN_LIVE_STATES]);
		}
	});

	it("one live drill per resource covers every live drill state", () => {
		for (const idx of ["uq_restore_drills_database", "uq_restore_drills_cluster_scope"]) {
			expect(inMembers(indexWhere(restoreDrills, idx))).toEqual([...DRILL_LIVE_STATES]);
		}
	});

	it("the waiting index covers the live states that wait on a person", () => {
		expect(inMembers(indexWhere(restoreRuns, "idx_restore_runs_waiting"))).toEqual([...RESTORE_RUN_WAITING_STATES]);
		for (const s of RESTORE_RUN_WAITING_STATES) expect(RESTORE_RUN_LIVE_STATES).toContain(s);
	});

	it("the triggers' live and pre-switch arrays equal the TS lists", () => {
		expect(plpgsqlArray("restore_runs_keep_history", "live")).toEqual([...RESTORE_RUN_LIVE_STATES]);
		expect(plpgsqlArray("restore_runs_keep_history", "pre_switch")).toEqual([...RESTORE_RUN_PRE_SWITCH_STATES]);
		expect(plpgsqlArray("restore_drills_keep_history", "live")).toEqual([...DRILL_LIVE_STATES]);
		for (const s of RESTORE_RUN_PRE_SWITCH_STATES) expect(RESTORE_RUN_LIVE_STATES).toContain(s);
	});

	it("every run state is live or final, and the final ones are the outcomes", () => {
		const final = RESTORE_RUN_STATES.filter((s) => !RESTORE_RUN_LIVE_STATES.some((l) => l === s));
		expect(final).toEqual(["retired", "discarded", "failed", "refused", "abandoned"]);
		const drillFinal = DRILL_STATES.filter((s) => !DRILL_LIVE_STATES.some((l) => l === s));
		expect(drillFinal).toEqual([...DRILL_FINAL_STATES]);
	});
});

describe("the drill receipt's signature is the verifier's", () => {
	const go = readFileSync(RECEIPT_GO, "utf8");

	it("signs with the one algorithm receipt.go signs and verifies", () => {
		const signed = [...go.matchAll(/Algorithm:\s+"([a-z0-9]+)"/g)].map((m) => m[1]);
		expect(signed).toEqual([...RECEIPT_SIGNATURE_ALGORITHMS]);
		expect(go).toContain(`if s.Algorithm != "${RECEIPT_SIGNATURE_ALGORITHMS[0]}"`);
		expect(orgSigningKey.algorithm.default).toBe(RECEIPT_SIGNATURE_ALGORITHMS[0]);
	});

	it("records the key id in KeyID's shape: 8 bytes of sha256, hex", () => {
		expect(go).toMatch(/func KeyID\(pub ed25519\.PublicKey\) string \{\s+sum := sha256\.Sum256\(pub\)\s+return hex\.EncodeToString\(sum\[:8\]\)/);
		expect(SIGNATURE_KEY_ID_PATTERN).toBe("^[0-9a-f]{16}$");
		expect(checkSql(restoreDrills, "restore_drills_signature_key_id")).toContain(SIGNATURE_KEY_ID_PATTERN);
	});
});
