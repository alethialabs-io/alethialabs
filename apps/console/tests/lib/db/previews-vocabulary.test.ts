// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The preview table holds its closed vocabularies as CHECK constraints generated from the lists in
// lib/db/schema/previews.ts. This holds each CHECK, each partial-index predicate and the history
// trigger's `live` array to the list it was generated from, so a word added to a list without its
// constraint (or the reverse) fails here.
//
// No Go side has a preview state or end-reason vocabulary yet (the renderer,
// packages/core/argocd/applicationset_preview.go, has no caller); the executor lane adds its Go
// constants to a fixture this test then reads. The one Go fact the table reuses is the namespace rule:
// packages/core/names says a namespace is a DNS-1123 label of at most 63 characters, and the last block
// pins the namespace CHECK to it. It reads the Go source as text: a boundary stated on purpose. It
// catches a different length or pattern in names_gen.go, not a rewrite that drops those exact lines;
// a rewrite like that fails the assertion loudly rather than passing silently.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { is, SQL } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
	PREVIEW_END_REASONS,
	PREVIEW_END_REASONS_BY_STATE,
	PREVIEW_FINAL_STATES,
	PREVIEW_LIVE_STATES,
	PREVIEW_MAX_LIFETIME_DAYS,
	PREVIEW_NAMESPACE_MAX_LENGTH,
	PREVIEW_STATES,
	PREVIEW_UP_STATES,
	previews,
} from "@/lib/db/schema";

const NAMES_GO = join(__dirname, "../../../../../packages/core/names/names_gen.go");
const PROGRAMMABLES = join(__dirname, "../../../lib/db/programmables.sql");

/** The SQL text of a drizzle SQL object, raw chunks joined. */
function sqlText(value: { queryChunks: unknown[] }): string {
	return value.queryChunks.map((c) => (typeof c === "object" && c !== null && "value" in c ? String(c.value) : "")).join("");
}

/** The SQL text of one named CHECK constraint on the table. */
function checkSql(name: string): string {
	const found = getTableConfig(previews).checks.find((c) => c.name === name);
	if (!found) throw new Error(`no check ${name}`);
	return sqlText(found.value);
}

/** The WHERE predicate of one named index on the table. */
function indexWhere(name: string): string {
	const found = getTableConfig(previews).indexes.find((i) => i.config.name === name);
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

describe("each CHECK is generated from its list", () => {
	it.each([
		["previews_state", PREVIEW_STATES],
		["previews_end_reason", PREVIEW_END_REASONS],
		["previews_ended_when_final", PREVIEW_LIVE_STATES],
		["previews_end_reason_when_final", PREVIEW_LIVE_STATES],
		["previews_end_detail_when_final", PREVIEW_FINAL_STATES],
		["previews_up_states", PREVIEW_UP_STATES],
	] as const)("%s", (name, list) => {
		expect(inMembers(checkSql(name))).toEqual([...list]);
	});

	it("each final state takes only its own end reasons", () => {
		const text = checkSql("previews_end_reason_fits_state");
		for (const state of PREVIEW_FINAL_STATES) {
			expect(text).toContain(
				`(state = '${state}' AND end_reason IN (${PREVIEW_END_REASONS_BY_STATE[state].map((r) => `'${r}'`).join(", ")}))`,
			);
		}
		expect(Object.keys(PREVIEW_END_REASONS_BY_STATE)).toEqual([...PREVIEW_FINAL_STATES]);
		expect(new Set(PREVIEW_END_REASONS).size).toBe(PREVIEW_END_REASONS.length);
	});

	it("every state is live or final, and the up states are live", () => {
		const final = PREVIEW_STATES.filter((s) => !PREVIEW_LIVE_STATES.some((l) => l === s));
		expect(final).toEqual([...PREVIEW_FINAL_STATES]);
		for (const s of PREVIEW_UP_STATES) expect(PREVIEW_LIVE_STATES).toContain(s);
	});

	it("the hard cap and the time-to-live defaults are R-28's seven days", () => {
		expect(PREVIEW_MAX_LIFETIME_DAYS).toBe(7);
		expect(checkSql("previews_hard_cap")).toContain(`interval '${PREVIEW_MAX_LIFETIME_DAYS} days'`);
		const cols = getTableConfig(previews).columns;
		for (const name of ["expires_at", "hard_expires_at"]) {
			const col = cols.find((c) => c.name === name);
			if (!col || !is(col.default, SQL)) {
				throw new Error(`${name} has no SQL default`);
			}
			expect(sqlText(col.default)).toBe(`(now() + interval '${PREVIEW_MAX_LIFETIME_DAYS} days')`);
		}
	});
});

describe("the index predicates and the history trigger are the state lists", () => {
	it.each(["uq_previews_live_pull_request", "uq_previews_live_environment_number", "uq_previews_live_namespace", "idx_previews_expiring"])(
		"%s covers every live state",
		(idx) => {
			expect(inMembers(indexWhere(idx))).toEqual([...PREVIEW_LIVE_STATES]);
		},
	);

	it("the trigger's live array equals the TS list", () => {
		expect(plpgsqlArray("previews_keep_history", "live")).toEqual([...PREVIEW_LIVE_STATES]);
	});
});

describe("the namespace is the Kubernetes namespace rule", () => {
	const go = readFileSync(NAMES_GO, "utf8");

	it("bounds the namespace as packages/core/names does", () => {
		expect(go).toMatch(new RegExp(`const NamespaceMaxLength = ${PREVIEW_NAMESPACE_MAX_LENGTH}\\b`));
		// The CHECK spells the label with its length inside the pattern; Go keeps the length apart. They
		// must accept and refuse the same strings (the Go pattern under Go's length bound).
		const goPattern = /const NamespacePatternSource = "([^"]+)"/.exec(go)?.[1];
		if (!goPattern) throw new Error("names_gen.go: no NamespacePatternSource");
		const goLabel = new RegExp(goPattern);
		const checkPattern = /namespace ~ '([^']+)'/.exec(checkSql("previews_namespace"))?.[1];
		if (!checkPattern) throw new Error("previews_namespace: no pattern");
		const sqlLabel = new RegExp(checkPattern);
		const samples = ["preview-7", "a", "7", "a-b-c", "a".repeat(63), "a".repeat(64), "-a", "a-", "A1", "a_b", "a.b", "", "pr--1"];
		const sqlVerdicts = samples.map((sample) => [sample, sqlLabel.test(sample)]);
		const goVerdicts = samples.map((sample) => [sample, goLabel.test(sample) && sample.length <= PREVIEW_NAMESPACE_MAX_LENGTH]);
		expect(sqlVerdicts).toEqual(goVerdicts);
	});
});
