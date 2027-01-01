// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The JSON Schema a tool ADVERTISES, kept apart from the zod schema it is VALIDATED with.
//
// WHY. The contract declares free-form documents (a design, a verify report) with `z.json()`. Zod
// serialises that as a recursive `$defs` entry: an `anyOf` whose array branch's `items` and whose
// object branch's `additionalProperties` both point back at the entry itself. Claude Code and Codex
// accept that. The Gemini API refuses the whole request (400, "ref loops are only supported if they
// include optional or nullable property values, or a potentially-zero-length array items, but a ref
// loop of required fields was found at $defs.__schema0.anyOf.5.additionalProperties"; Gemini CLI
// 0.71.1, 2026-11-29). Google's function-calling guide states the rule: "If you use `$defs` and `$ref`
// for recursive types, make the recursive reference optional or nullable. Avoid recursing through
// required properties or arrays with `minItems` greater than zero."
//
// WHAT CHANGES. Only the advertised document. `advertisedSchema` hands the SDK a Standard Schema whose
// `validate` IS the zod schema's own, so the SDK checks a call's arguments and a result's structured
// content exactly as before, and `served` (served.ts) parses both again with the same zod schema. What
// the client reads has every reference to a recursive `$defs` entry replaced by `{}`. For `z.json()`
// that loses nothing: `{}` accepts every JSON value, which is what `z.json()` accepts.
//
// WHAT ENFORCES IT. `strictClientViolations` below states Gemini's rules as a check, and
// tests/mcp-compat/remote-route-conformance.test.ts runs it over every schema the route lists.

import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { z } from "zod";

/** One JSON Schema node, as the SDK and zod both type it. */
type SchemaNode = Record<string, unknown>;

/** A reference to the whole schema, which zod emits for a recursive root. */
const ROOT_REF = "#";

/** The prefix of a reference into the root's own `$defs`. */
const DEFS_REF_PREFIX = "#/$defs/";

/** What an advertised reference to a recursive definition becomes. */
const ANY_JSON_LEAF_DESCRIPTION = "Any JSON value.";

/** True when `value` is a plain JSON object (not an array, not null). */
function isNode(value: unknown): value is SchemaNode {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `$defs` entry a `$ref` names, or null when it names something else. */
function defNameOf(ref: unknown): string | null {
	if (typeof ref !== "string" || !ref.startsWith(DEFS_REF_PREFIX)) return null;
	return ref.slice(DEFS_REF_PREFIX.length);
}

/** Every `$defs` entry referenced anywhere inside `node` (called on bodies, never on a root's `$defs`). */
function refsIn(node: unknown, into: Set<string> = new Set()): Set<string> {
	if (Array.isArray(node)) {
		for (const item of node) refsIn(item, into);
	} else if (isNode(node)) {
		const name = defNameOf(node.$ref);
		if (name !== null) into.add(name);
		for (const value of Object.values(node)) refsIn(value, into);
	}
	return into;
}

/** The root's `$defs`, or an empty map. */
function defsOf(root: SchemaNode): Record<string, unknown> {
	return isNode(root.$defs) ? root.$defs : {};
}

/** The `$defs` entries that can reach themselves through references: the recursive ones. */
function recursiveDefs(root: SchemaNode): Set<string> {
	const defs = defsOf(root);
	const edges = new Map(Object.entries(defs).map(([name, body]) => [name, refsIn(body)]));
	const recursive = new Set<string>();
	for (const [start, refs] of edges) {
		const seen = new Set<string>();
		// A breadth-first walk: `for…of` visits what is pushed onto the queue while it runs.
		const queue = [...refs];
		for (const next of queue) {
			if (next === start) {
				recursive.add(start);
				break;
			}
			if (seen.has(next)) continue;
			seen.add(next);
			// A reference to a name `$defs` does not hold leads nowhere.
			queue.push(...(edges.get(next) ?? []));
		}
	}
	return recursive;
}

/** `value` with every reference to a name in `cut` replaced by the permissive leaf. */
function cutRefs(value: unknown, cut: ReadonlySet<string>): unknown {
	if (Array.isArray(value)) return value.map((item) => cutRefs(item, cut));
	return isNode(value) ? cutNode(value, cut) : value;
}

/** {@link cutRefs} for one schema node. */
function cutNode(node: SchemaNode, cut: ReadonlySet<string>): SchemaNode {
	const name = defNameOf(node.$ref);
	if (name !== null && cut.has(name)) {
		const { $ref: _dropped, ...siblings } = node;
		const leaf: SchemaNode = { ...siblings };
		if (typeof leaf.description !== "string") leaf.description = ANY_JSON_LEAF_DESCRIPTION;
		return cutNode(leaf, cut);
	}
	return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, cutRefs(value, cut)]));
}

/**
 * `schema` with no recursive `$defs`: every reference to a definition that can reach itself becomes
 * `{}` (described as "Any JSON value." unless the reference carried its own description), and any
 * definition left unreferenced is dropped. A schema with no recursion comes back equal to itself.
 */
export function portableJsonSchema(schema: SchemaNode): SchemaNode {
	const cut = recursiveDefs(schema);
	if (cut.size === 0) return schema;
	const rewritten = cutNode(schema, cut);
	const { $defs: _old, ...rest } = rewritten;
	// Keep a remaining definition only while something still points at it. None of them is recursive
	// any more, so a definition used only by one that is dropped goes on the next pass.
	let kept = Object.fromEntries(Object.entries(defsOf(rewritten)).filter(([name]) => !cut.has(name)));
	for (;;) {
		const used = refsIn([rest, Object.values(kept)]);
		const next = Object.fromEntries(Object.entries(kept).filter(([name]) => used.has(name)));
		if (Object.keys(next).length === Object.keys(kept).length) break;
		kept = next;
	}
	return Object.keys(kept).length > 0 ? { ...rest, $defs: kept } : rest;
}

/**
 * What the SDK is handed for one tool schema: validation is the zod schema's own `~standard.validate`,
 * untouched; the JSON Schema it advertises is the zod one passed through {@link portableJsonSchema}.
 *
 * `onInvalid`, when given, is awaited each time a value fails validation, before the failure is
 * returned. It is told nothing about the value: the server uses it to record that a call's arguments
 * were refused (call-log.ts), which the SDK answers before the tool's callback runs. The SDK awaits
 * `validate`, so the record is written before the refusal is answered.
 */
export function advertisedSchema(schema: z.ZodObject, onInvalid?: () => Promise<void>): StandardSchemaWithJSON {
	const std = schema["~standard"];
	return {
		"~standard": {
			version: 1,
			vendor: std.vendor,
			validate: (value, options) => {
				const result = std.validate(value, options);
				if (onInvalid === undefined) return result;
				return Promise.resolve(result).then(async (settled) => {
					if (settled.issues !== undefined) await onInvalid();
					return settled;
				});
			},
			jsonSchema: {
				input: (options) => portableJsonSchema(std.jsonSchema.input(options)),
				output: (options) => portableJsonSchema(std.jsonSchema.output(options)),
			},
		},
	};
}

// ── an argument schema that refuses an unknown key ──────────────────────────────────────────────
//
// WHY (SL-D16, E6). A zod `z.object` STRIPS a key it does not know: `{ project_id, enviroment_id }`
// parsed into `{ project_id }`, and the call ran on the project's default environment. A misspelt
// argument was dropped in silence, and its JSON Schema said nothing either way (zod writes
// `additionalProperties: false` only for the output side). An agent was never told.
//
// WHAT CHANGES. The advertised argument document closes every object that names its properties
// (`additionalProperties: false`, unless the schema already says otherwise), and validation refuses a
// key the document does not name, at any depth, saying which keys are allowed there. Free-form objects
// (a design, a JSON value: a record with no `properties`) stay open: what is wrong inside a design is
// the design validator's to say. The rule is read off the JSON Schema, not off zod's internals, so it
// holds for every tool a domain declares without that domain doing anything.

/** One key a value carries that its schema does not name. */
export interface UnknownKey {
	/** Where the object holding it sits, as path segments from the root. */
	path: (string | number)[];
	key: string;
	/** The keys that object may carry. */
	allowed: string[];
}

/** `node` with its `$ref` into `root`'s `$defs` (or to `root` itself) followed, at most a few hops. */
function deref(node: unknown, root: SchemaNode): SchemaNode | null {
	let current: unknown = node;
	for (let hop = 0; hop < 8 && isNode(current) && typeof current.$ref === "string"; hop++) {
		const ref: string = current.$ref;
		if (ref === ROOT_REF) current = root;
		else {
			const name = defNameOf(ref);
			current = name === null ? null : defsOf(root)[name];
		}
	}
	return isNode(current) ? current : null;
}

/** True for a plain JSON object value. */
function isObjectValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The branches of an `anyOf` / `oneOf`, followed through references. */
function branchesOf(node: SchemaNode, root: SchemaNode): SchemaNode[] {
	const members = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
	if (members === null) return [];
	return members.map((member) => deref(member, root)).filter((member): member is SchemaNode => member !== null);
}

/** An object schema's properties, or null when it names none (a record or a free-form object). */
function propertiesOf(node: SchemaNode): Record<string, unknown> | null {
	return isNode(node.properties) ? node.properties : null;
}

/** Walks `value` under `node`, collecting the keys no schema names. Bounded by the value's own depth. */
function collectUnknownKeys(value: unknown, node: SchemaNode, root: SchemaNode, path: (string | number)[], out: UnknownKey[]): void {
	if (path.length > 64) return;
	if (Array.isArray(node.allOf)) {
		for (const member of node.allOf) {
			const resolved = deref(member, root);
			if (resolved) collectUnknownKeys(value, resolved, root, path, out);
		}
	}
	const branches = branchesOf(node, root);
	if (branches.length > 0) {
		if (isObjectValue(value)) {
			const objects = branches.filter((branch) => propertiesOf(branch) !== null);
			// A branch that takes an object without naming its properties (a record, a free-form JSON value,
			// the permissive `{}`) admits any key, so nothing is unknown.
			const open = branches.some((branch) => propertiesOf(branch) === null && (branch.type === "object" || branch.type === undefined));
			if (objects.length === 0 || open) return;
			const merged: SchemaNode = {
				properties: Object.assign({}, ...objects.map((branch) => propertiesOf(branch))),
				additionalProperties: objects.every((branch) => branch.additionalProperties === undefined || branch.additionalProperties === false)
					? false
					: true,
			};
			collectUnknownKeys(value, merged, root, path, out);
		} else if (Array.isArray(value)) {
			const arrays = branches.filter((branch) => branch.items !== undefined);
			if (arrays.length === 1 && arrays[0]) collectUnknownKeys(value, arrays[0], root, path, out);
		}
		return;
	}
	if (isObjectValue(value)) {
		const properties = propertiesOf(node);
		const extra = node.additionalProperties;
		for (const [key, child] of Object.entries(value)) {
			const known = properties?.[key];
			if (known !== undefined) {
				const resolved = deref(known, root);
				if (resolved) collectUnknownKeys(child, resolved, root, [...path, key], out);
				continue;
			}
			// A schema that names its properties is closed unless it says otherwise; one that names none
			// (a record) is open, and its values follow `additionalProperties`.
			if (properties !== null && (extra === undefined || extra === false)) {
				out.push({ path, key, allowed: Object.keys(properties) });
				continue;
			}
			const resolved = deref(extra, root);
			if (resolved) collectUnknownKeys(child, resolved, root, [...path, key], out);
		}
		return;
	}
	if (Array.isArray(value)) {
		const items = deref(node.items, root);
		if (items) value.forEach((item, i) => collectUnknownKeys(item, items, root, [...path, i], out));
	}
}

/**
 * Every key in `value` that `schema` (a JSON Schema document) does not name, at any depth. An object
 * schema with `properties` is read as closed unless its `additionalProperties` says otherwise; a
 * record, or a schema with no `properties`, admits any key.
 */
export function unknownKeys(value: unknown, schema: SchemaNode): UnknownKey[] {
	const out: UnknownKey[] = [];
	collectUnknownKeys(value, schema, schema, [], out);
	return out;
}

/** The sentence an unknown key is refused with: the key, where, and what is allowed there. */
export function unknownKeyMessage(found: UnknownKey): string {
	const where = found.path.length > 0 ? ` in ${clip(found.path.map(String).join("."))}` : "";
	const allowed = found.allowed.length > 0 ? found.allowed.join(", ") : "none";
	return `Unknown key "${clip(found.key)}"${where}. Allowed keys: ${allowed}.`;
}

/** The longest caller-sent key or path an answer repeats back; longer ones are cut, marked with an ellipsis. */
const ECHO_MAX = 64;

/** `text` cut to {@link ECHO_MAX} characters: the caller's own key, repeated so it can find it, never at any length. */
function clip(text: string): string {
	return text.length > ECHO_MAX ? `${text.slice(0, ECHO_MAX)}…` : text;
}

/** `node` with `additionalProperties: false` on every object schema that names properties and says nothing else. */
export function closeObjects(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(closeObjects);
	if (!isNode(node)) return node;
	const closed = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, closeObjects(value)]));
	if (isNode(closed.properties) && closed.additionalProperties === undefined) closed.additionalProperties = false;
	return closed;
}

/** The input JSON Schema of each argument schema, built once. */
const inputDocuments = new WeakMap<z.ZodObject, SchemaNode>();

/** The JSON Schema document `schema`'s arguments are checked against for unknown keys. */
export function argumentDocument(schema: z.ZodObject): SchemaNode {
	const cached = inputDocuments.get(schema);
	if (cached) return cached;
	const built = portableJsonSchema(schema["~standard"].jsonSchema.input({ target: "draft-2020-12" }));
	inputDocuments.set(schema, built);
	return built;
}

/** The keys `args` carries that the tool's argument schema does not name. */
export function unknownArguments(schema: z.ZodObject, args: unknown): UnknownKey[] {
	return unknownKeys(args, argumentDocument(schema));
}

/**
 * What the SDK is handed for a tool's ARGUMENTS: {@link advertisedSchema}, with every object that names
 * its properties closed in the advertised document, and validation that refuses an unknown key (see
 * above) before zod's own checks run. `onInvalid` is awaited for either refusal.
 */
export function advertisedInputSchema(schema: z.ZodObject, onInvalid?: () => Promise<void>): StandardSchemaWithJSON {
	const base = advertisedSchema(schema)["~standard"];
	return {
		"~standard": {
			...base,
			validate: async (value, options) => {
				const unknown = unknownArguments(schema, value);
				const settled = await base.validate(value, options);
				const issues = [
					...unknown.map((found) => ({ message: unknownKeyMessage(found), path: found.path })),
					...(settled.issues ?? []),
				];
				if (issues.length === 0) return settled;
				if (onInvalid !== undefined) await onInvalid();
				return { issues };
			},
			jsonSchema: {
				input: (options) => {
					const closed = closeObjects(base.jsonSchema.input(options));
					return isNode(closed) ? closed : base.jsonSchema.input(options);
				},
				output: base.jsonSchema.output,
			},
		},
	};
}

// ── a result schema a cached client can still read ──────────────────────────────────────────────
//
// WHY. Zod serialises every `z.object` in a result as `additionalProperties: false`, and every
// `z.strictObject` the same way. A client validates `structuredContent` against the output schema it
// read at `tools/list`, and claude.ai keeps that list for the life of a connection. So adding ONE field
// to a result was a breaking change: on 2026-12-25 #9966 added `next_cursor` to `list_resources`, and
// every connection that had listed the tools before the deploy refused every `list_resources` answer
// ("Structured content does not match the tool's output schema: data must NOT have additional
// properties"), for every kind.
//
// WHAT CHANGES. Only the advertised RESULT document: every object in it is left open. A result is
// still parsed by the strict zod schema twice on the server (`served`, then the SDK through
// `~standard.validate`), so the server can return neither more nor other than the contract says; what
// a client is told is only that a later version may add fields, which is how the contract grows.
// Argument schemas keep `additionalProperties: false`: an unknown argument is still refused.

/** `node` with `additionalProperties: false` removed from every object schema at every depth. */
export function openObjects(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(openObjects);
	if (!isNode(node)) return node;
	return Object.fromEntries(
		Object.entries(node)
			.filter(([key, value]) => !(key === "additionalProperties" && value === false))
			.map(([key, value]) => [key, openObjects(value)]),
	);
}

/** {@link openObjects} for a root schema node. */
function openRoot(root: SchemaNode): SchemaNode {
	const opened = openObjects(root);
	return isNode(opened) ? opened : root;
}

/**
 * What the SDK is handed for a tool's OUTPUT schema: {@link advertisedSchema}, with every object in the
 * advertised document left open (see above), so a field added to a result in a later deploy does not
 * make a client that cached the earlier tool list refuse the answer. Validation is unchanged.
 */
export function advertisedResultSchema(schema: z.ZodObject): StandardSchemaWithJSON {
	const base = advertisedSchema(schema)["~standard"];
	return {
		"~standard": {
			...base,
			jsonSchema: {
				input: (options) => openRoot(base.jsonSchema.input(options)),
				output: (options) => openRoot(base.jsonSchema.output(options)),
			},
		},
	};
}

// ── the strict-client rules, as a check ──────────────────────────────────────────────────────────

/** A tool name the Gemini API accepts in a function declaration (its `FunctionDeclaration.name`:
 *  "a-z, A-Z, 0-9, or contain underscores, colons, dots, and dashes, with a maximum length of 128"). */
export const GEMINI_FUNCTION_NAME = /^[A-Za-z0-9_:.-]{1,128}$/;

/** One reference from inside a definition (or the root) to a `$defs` entry, and whether the path to
 *  it lets a value stop recursing. */
interface RefEdge {
	from: string;
	to: string;
	/** Where the `$ref` sits, written the way Gemini's error writes it (`$defs.X.anyOf.5.additionalProperties`). */
	at: string;
	/** True when the path passes an optional property, a nullable value or an array item that may be empty. */
	breaks: boolean;
}

/** True when `node` is `{ type: "null" }` or a type list holding only "null". */
function isNullSchema(node: unknown): boolean {
	return isNode(node) && (node.type === "null" || (Array.isArray(node.type) && node.type.length === 1 && node.type[0] === "null"));
}

/** True when an array schema may hold zero items. */
function mayBeEmpty(arraySchema: SchemaNode): boolean {
	return typeof arraySchema.minItems !== "number" || arraySchema.minItems === 0;
}

/** Walks `node`, recording each `$ref` into `$defs` with whether its path breaks recursion. */
function collectEdges(node: unknown, from: string, at: string, breaks: boolean, out: RefEdge[]): void {
	if (!isNode(node)) return;
	const to = defNameOf(node.$ref) ?? (node.$ref === ROOT_REF ? ROOT_REF : null);
	if (to !== null) out.push({ from, to, at, breaks });
	const nullableHere = node.nullable === true || (Array.isArray(node.type) && node.type.includes("null"));
	const required = new Set(Array.isArray(node.required) ? node.required.filter((k) => typeof k === "string") : []);
	if (isNode(node.properties)) {
		for (const [key, value] of Object.entries(node.properties)) {
			collectEdges(value, from, under(at, `properties.${key}`), breaks || nullableHere || !required.has(key), out);
		}
	}
	for (const key of ["additionalProperties", "propertyNames", "not", "if", "then", "else", "contains"]) {
		collectEdges(node[key], from, under(at, key), breaks || nullableHere, out);
	}
	if (isNode(node.patternProperties)) {
		for (const [key, value] of Object.entries(node.patternProperties)) {
			collectEdges(value, from, under(at, `patternProperties.${key}`), breaks || nullableHere, out);
		}
	}
	const emptyOk = mayBeEmpty(node);
	collectEdges(node.items, from, under(at, "items"), breaks || nullableHere || emptyOk, out);
	if (Array.isArray(node.prefixItems)) {
		node.prefixItems.forEach((item, i) => {
			collectEdges(item, from, under(at, `prefixItems.${i}`), breaks || nullableHere || emptyOk, out);
		});
	}
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const members = node[key];
		if (!Array.isArray(members)) continue;
		// A branch is nullable when a sibling alternative is null: `anyOf: [{ $ref }, { type: "null" }]`.
		const nullSibling = key !== "allOf" && members.some(isNullSchema);
		members.forEach((member, i) => {
			const branchBreaks = nullSibling && !isNullSchema(member) && isNode(member) && typeof member.$ref === "string";
			collectEdges(member, from, under(at, `${key}.${i}`), breaks || nullableHere || branchBreaks, out);
		});
	}
}

/** One step of a loop as Gemini writes it, with "#" for a reference at the root. */
function stepText(at: string): string {
	return at === "" ? ROOT_REF : at;
}

/** `at` extended by one segment, with no leading dot at the root. */
function under(at: string, segment: string): string {
	return at === "" ? segment : `${at}.${segment}`;
}

/** The reason one schema would be refused, with where. */
interface StrictClientViolation {
	rule: "required-ref-loop" | "root-not-object";
	at: string;
	message: string;
}

/**
 * The ways `schema` breaks the function-declaration rules a strict client (the Gemini API) applies:
 * a `$ref` cycle every step of which is required (no optional property, nullable value or
 * possibly-empty array item on it), and, for an input schema, a root that is not `type: "object"`
 * ("The schema must describe an object where the properties are the parameters to the function").
 */
export function strictClientViolations(schema: SchemaNode, io: "input" | "output"): StrictClientViolation[] {
	const violations: StrictClientViolation[] = [];
	if (io === "input" && schema.type !== "object") {
		violations.push({ rule: "root-not-object", at: "", message: "An input schema must be an object at its root." });
	}
	const edges: RefEdge[] = [];
	const { $defs: _defs, ...rootBody } = schema;
	collectEdges(rootBody, ROOT_REF, "", false, edges);
	for (const [name, body] of Object.entries(defsOf(schema))) collectEdges(body, name, `$defs.${name}`, false, edges);

	// A cycle of non-breaking edges: search from each definition along required edges only.
	// A path is walked breadth-first; `for…of` visits what is pushed onto `queue` while it runs.
	const required = edges.filter((edge) => !edge.breaks);
	const reported = new Set<string>();
	for (const start of new Set(required.map((edge) => edge.from))) {
		const queue = required.filter((edge) => edge.from === start).map((edge) => ({ first: edge, path: [edge], last: edge }));
		const seen = new Set<string>();
		for (const { first, path, last } of queue) {
			if (last.to === start) {
				const at = stepText(first.at);
				if (!reported.has(at)) {
					reported.add(at);
					violations.push({
						rule: "required-ref-loop",
						at,
						message: `A $ref loop of required fields: ${path.map((edge) => stepText(edge.at)).join(" -> ")}.`,
					});
				}
				continue;
			}
			if (seen.has(last.to)) continue;
			seen.add(last.to);
			for (const edge of required) if (edge.from === last.to) queue.push({ first, path: [...path, edge], last: edge });
		}
	}
	return violations;
}
