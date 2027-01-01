// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Shared by the MCP beta checks (mcp-strict-input.mjs, mcp-id-producers.mjs): the served tool list as
// the route serves it, read from the pinned golden apps/console/tests/mcp-compat/golden/served-tools/
// (tests/mcp-compat/served-tools-snapshot.test.ts keeps it byte-identical to what `tools/list`
// answers, so reading it here reads the served definitions, not a re-derivation of them).
//
// A name starting with `_` keeps the runner (run.mjs) from running this as a check.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Where the golden lives, under the repository root. */
export const GOLDEN_DIR = "apps/console/tests/mcp-compat/golden/served-tools";

/**
 * The served lists and every tool definition, or the reason they cannot be read.
 * @param {string} root
 * @returns {{ ok: true, lists: { all: string[], byDefault: string[] }, tools: Map<string, any> } | { ok: false, finding: string }}
 */
export function readServedTools(root) {
	const dir = join(root, GOLDEN_DIR);
	const listFile = join(dir, "_list.json");
	if (!existsSync(listFile)) return { ok: false, finding: `${GOLDEN_DIR}/_list.json is missing: nothing to measure` };
	const list = JSON.parse(readFileSync(listFile, "utf8"));
	const all = list?.tools?.order;
	const byDefault = list?.default?.order;
	if (!Array.isArray(all) || all.length === 0) return { ok: false, finding: `${GOLDEN_DIR}/_list.json names no tools (tools.order)` };
	if (!Array.isArray(byDefault) || byDefault.length === 0) {
		return { ok: false, finding: `${GOLDEN_DIR}/_list.json has no default list (default.order)` };
	}
	const tools = new Map();
	for (const name of all) {
		const file = join(dir, `${name}.json`);
		if (!existsSync(file)) return { ok: false, finding: `${GOLDEN_DIR}/${name}.json is missing for a listed tool` };
		tools.set(name, JSON.parse(readFileSync(file, "utf8")));
	}
	return { ok: true, lists: { all, byDefault }, tools };
}

/**
 * Every subschema of `schema`, with a JSON-Pointer-like path, `$defs` included.
 * @param {unknown} schema
 * @param {string} [path]
 * @returns {Array<{ node: Record<string, any>, path: string }>}
 */
export function subschemas(schema, path = "") {
	if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [];
	/** @type {Record<string, any>} */
	const node = /** @type {any} */ (schema);
	const out = [{ node, path: path || "/" }];
	for (const [key, value] of Object.entries(node.properties ?? {})) out.push(...subschemas(value, `${path}/properties/${key}`));
	for (const key of ["$defs", "definitions", "patternProperties"]) {
		for (const [name, value] of Object.entries(node[key] ?? {})) out.push(...subschemas(value, `${path}/${key}/${name}`));
	}
	for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
		if (Array.isArray(node[key])) node[key].forEach((value, i) => out.push(...subschemas(value, `${path}/${key}/${i}`)));
	}
	for (const key of ["items", "additionalProperties", "not", "if", "then", "else"]) {
		if (node[key] !== null && typeof node[key] === "object") out.push(...subschemas(node[key], `${path}/${key}`));
	}
	return out;
}

/**
 * Every property name anywhere in `schema`.
 * @param {unknown} schema
 * @returns {Set<string>}
 */
export function propertyNames(schema) {
	const names = new Set();
	for (const { node } of subschemas(schema)) for (const key of Object.keys(node.properties ?? {})) names.add(key);
	return names;
}
