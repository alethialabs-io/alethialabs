// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// A JSON Schema validator for exactly the keywords the exercise's schemas use, and a REFUSAL for
// every other keyword. A partial validator that skips what it does not know validates nothing
// about that keyword and says nothing, so the schema file and this code would silently disagree;
// `assertSupported` makes the disagreement an error instead, and the findings self-test runs it
// over docs/exercise/findings.schema.json.

/** The keywords this validator enforces, plus the annotations it may ignore. */
const ENFORCED = new Set([
	"type",
	"required",
	"properties",
	"additionalProperties",
	"enum",
	"const",
	"pattern",
	"minLength",
	"maxLength",
	"minItems",
	"maxItems",
	"uniqueItems",
	"items",
]);
const ANNOTATIONS = new Set(["$schema", "$id", "title", "description", "$comment", "examples"]);

/**
 * Throw when `schema` uses a keyword this validator does not enforce.
 * @param {unknown} schema
 * @param {string} [at]
 */
export function assertSupported(schema, at = "#") {
	if (schema === null || typeof schema !== "object") throw new Error(`${at}: a schema must be an object`);
	for (const [k, v] of Object.entries(schema)) {
		if (!ENFORCED.has(k) && !ANNOTATIONS.has(k)) throw new Error(`${at}: keyword "${k}" is not enforced by scripts/exercise/lib/json-schema.mjs`);
		if (k === "properties") for (const [p, s] of Object.entries(/** @type {object} */ (v))) assertSupported(s, `${at}/properties/${p}`);
		if (k === "items") assertSupported(v, `${at}/items`);
		if (k === "additionalProperties" && typeof v !== "boolean") throw new Error(`${at}: additionalProperties must be a boolean here`);
	}
}

/**
 * The JSON type name of a value, `integer` included.
 * @param {unknown} v
 * @returns {string}
 */
function typeOf(v) {
	if (v === null) return "null";
	if (Array.isArray(v)) return "array";
	if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
	return typeof v;
}

/**
 * Every way `value` fails `schema`, as `path: message` lines. Empty when it validates.
 * @param {Record<string, any>} schema
 * @param {unknown} value
 * @param {string} [at]
 * @returns {string[]}
 */
export function validate(schema, value, at = "$") {
	const errors = [];
	const t = typeOf(value);
	if (schema.type !== undefined) {
		const want = Array.isArray(schema.type) ? schema.type : [schema.type];
		const okType = want.includes(t) || (t === "integer" && want.includes("number"));
		if (!okType) return [`${at}: is ${t}, want ${want.join("|")}`];
	}
	if (schema.const !== undefined && value !== schema.const) errors.push(`${at}: must be ${JSON.stringify(schema.const)}`);
	if (schema.enum !== undefined && !schema.enum.includes(value)) errors.push(`${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
	if (typeof value === "string") {
		if (schema.minLength !== undefined && [...value].length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`);
		if (schema.maxLength !== undefined && [...value].length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`);
		if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
	}
	if (Array.isArray(value)) {
		if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: fewer than ${schema.minItems} items`);
		if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: more than ${schema.maxItems} items`);
		if (schema.uniqueItems === true && new Set(value.map((x) => JSON.stringify(x))).size !== value.length) errors.push(`${at}: items are not unique`);
		if (schema.items !== undefined) value.forEach((x, i) => errors.push(...validate(schema.items, x, `${at}[${i}]`)));
	}
	if (t === "object") {
		const obj = /** @type {Record<string, unknown>} */ (value);
		for (const r of schema.required ?? []) if (!(r in obj)) errors.push(`${at}: ${r} is required`);
		const props = schema.properties ?? {};
		for (const [k, v] of Object.entries(obj)) {
			if (k in props) errors.push(...validate(props[k], v, `${at}.${k}`));
			else if (schema.additionalProperties === false) errors.push(`${at}: unknown property ${k}`);
		}
	}
	return errors;
}
