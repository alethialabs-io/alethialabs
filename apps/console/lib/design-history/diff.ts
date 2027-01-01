// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The structural diff of one design write (#10694, GP-X-12): which components were added, removed or
// changed, matched by their stable id, and which fields of each changed, before → after.
//
// WHAT IS COMPARED. The design: every column a person or an agent writes through a design, plus the
// normalized children. NOT compared: the row's identity and bookkeeping, and the OUTPUT columns a
// deploy writes back (status, endpoints, provider outputs, the built image). A save resets those to
// their defaults, as it always has, and the next deploy refills them; recording that as a change on
// every save would bury the change a person made.
//
// WHAT IS NEVER RECORDED. A value that could be a secret. The entry lands in `audit_log`, which is
// append-only and readable by every member of the organization for the retention window, so:
//   · a field whose name carries a credential word (`isCredentialKeyName`) at any depth,
//   · a `provider_config` key that is a credential on that component (`isCredentialKey`, the same rule
//     the write refuses new credentials by), and
//   · every environment variable's value (a service's `env[NAME].value`: plaintext in the design, and
//     the usual place a key is pasted)
// are named with `redacted: true` and no value (STD-07 E5). References — ids, names, secret names — are
// kept.
//
// BOUNDED. At most {@link DESIGN_DIFF_LIMITS}`.components` components and `.fieldsPerComponent` fields
// each, every string cut to `.valueChars`; `truncated` counts the components and fields left out.

import type { NodeKind } from "@/components/design-project/canvas/graph/types";
import { isCredentialKey } from "@/lib/cloud-providers/credential-knobs";
import { isCredentialKeyName } from "@/lib/cloud-providers/template-knobs";
import type { DesignComponentRow } from "@/lib/design-history/rows";
import type { DesignComponentChange, DesignKind, EventChange, EventChangeValue } from "@/types/jsonb.types";

/** The bounds of one Design history entry. */
export const DESIGN_DIFF_LIMITS = {
	components: 100,
	fieldsPerComponent: 50,
	valueChars: 200,
} as const;

/** Columns that are not design: identity, tenancy, bookkeeping, and what a deploy writes back. */
const NOT_DESIGN: ReadonlySet<string> = new Set([
	"id",
	"project_id",
	"environment_id",
	"org_id",
	"created_at",
	"updated_at",
	"status",
	"status_message",
	"estimated_monthly_cost",
	"endpoint",
	"reader_endpoint",
	"cluster_endpoint",
	"argocd_url",
	"provider_outputs",
	"repository_url",
	"resolved_image",
	"last_scanned_sha",
	"scan_status",
	"sync_status",
]);

/** The canvas kind whose template knobs decide a design kind's credential keys. */
const NODE_KIND: Partial<Record<DesignKind, NodeKind>> = {
	cluster: "cluster",
	dns: "dns",
	databases: "database",
	caches: "cache",
	queues: "queue",
	topics: "topic",
	nosql_tables: "nosql",
	secrets: "secret",
	storage_buckets: "bucket",
	container_registries: "registry",
	helm_registries: "helm_registry",
};

/** A flattened field: its value, or the marker that its value is never recorded. */
type Leaf = { redacted: false; value: EventChangeValue } | { redacted: true; value: string };

/** Cuts a string to the bound. */
function bounded(value: string): string {
	return value.length > DESIGN_DIFF_LIMITS.valueChars ? `${value.slice(0, DESIGN_DIFF_LIMITS.valueChars - 1)}…` : value;
}

/** A scalar as the diff records it; an object, array or other value is not a scalar. */
function scalarOf(value: unknown): { ok: true; value: EventChangeValue } | { ok: false } {
	if (value === null || value === undefined) return { ok: true, value: null };
	if (typeof value === "string") return { ok: true, value: bounded(value) };
	if (typeof value === "number" || typeof value === "boolean") return { ok: true, value };
	if (typeof value === "bigint") return { ok: true, value: value.toString() };
	if (value instanceof Date) return { ok: true, value: value.toISOString() };
	return { ok: false };
}

/** The elements' names when every element is an object with a distinct string `name`, else null. */
function namesOf(list: readonly unknown[]): string[] | null {
	const names: string[] = [];
	for (const item of list) {
		if (typeof item !== "object" || item === null || !("name" in item) || typeof item.name !== "string") return null;
		if (names.includes(item.name)) return null;
		names.push(item.name);
	}
	return names.length > 0 ? names : null;
}

/** Whether a field at `path` (its segments from the row down) is one whose value is never recorded. */
function isSecretPath(kind: DesignKind, path: readonly string[]): boolean {
	if (path.some((segment) => isCredentialKeyName(segment))) return true;
	// A service's environment variables: `env[NAME].value`.
	if (kind === "services" && path[0] === "env" && path.at(-1) === "value") return true;
	const nodeKind = NODE_KIND[kind];
	const at = path.indexOf("provider_config");
	if (nodeKind && at >= 0 && path[at + 1] !== undefined && isCredentialKey(nodeKind, path[at + 1])) return true;
	return false;
}

/**
 * Flattens a value into dotted field names. A list of named objects is keyed by name (`env[PORT].value`),
 * so a reorder is not a change; any other list of objects by position; a list of scalars is one field.
 */
function flatten(kind: DesignKind, value: unknown, path: string[], label: string, out: Map<string, Leaf>): void {
	if (isSecretPath(kind, path)) {
		// Compared by its serialized form so a change is still detected; the form itself is never recorded.
		out.set(label, { redacted: true, value: JSON.stringify(value ?? null) });
		return;
	}
	const scalar = scalarOf(value);
	if (scalar.ok) {
		out.set(label, { redacted: false, value: scalar.value });
		return;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) {
			out.set(label, { redacted: false, value: "[]" });
			return;
		}
		const list: readonly unknown[] = value;
		const names = namesOf(list);
		if (names) {
			list.forEach((item, i) => flatten(kind, item, [...path, names[i] ?? String(i)], `${label}[${names[i] ?? i}]`, out));
			return;
		}
		if (list.every((v) => scalarOf(v).ok)) {
			out.set(label, { redacted: false, value: bounded(JSON.stringify(list)) });
			return;
		}
		list.forEach((item, i) => flatten(kind, item, [...path, String(i)], `${label}[${i}]`, out));
		return;
	}
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value);
		if (entries.length === 0) {
			out.set(label, { redacted: false, value: "{}" });
			return;
		}
		for (const [key, child] of entries) flatten(kind, child, [...path, key], label ? `${label}.${key}` : key, out);
	}
}

/** The design fields of one row, flattened. */
function designFields(row: DesignComponentRow): Map<string, Leaf> {
	const out = new Map<string, Leaf>();
	for (const [key, value] of Object.entries(row.fields)) {
		if (NOT_DESIGN.has(key)) continue;
		flatten(row.kind, value, [key], key, out);
	}
	return out;
}

/** The recorded form of a change between two leaves (absent = null). */
function changeOf(field: string, from: Leaf | undefined, to: Leaf | undefined): EventChange | null {
	if (from?.value === to?.value && from?.redacted === to?.redacted) return null;
	if (from?.redacted || to?.redacted) return { field, from: null, to: null, redacted: true };
	return { field, from: from?.value ?? null, to: to?.value ?? null };
}

/** The field changes from `before` to `after` (either may be absent), in the after row's field order. */
function fieldChanges(before: Map<string, Leaf>, after: Map<string, Leaf>): EventChange[] {
	const changes: EventChange[] = [];
	const fields = [...after.keys(), ...[...before.keys()].filter((k) => !after.has(k))];
	for (const field of fields) {
		const change = changeOf(field, before.get(field), after.get(field));
		if (change) changes.push(change);
	}
	return changes;
}

/** The structural diff of a write, and how many components or fields its bounds left out. */
export interface DesignDiff {
	components: DesignComponentChange[];
	truncated: number;
}

/**
 * Compares an environment's component rows before and after a write, matching components by id.
 * A component whose id is only in `after` was added, only in `before` removed; one in both whose design
 * fields differ changed (a rename is a change of `name`, and says so in `renamed_from`). Added and changed
 * components come in the after rows' order, removals last. Unbounded: the caller applies {@link bound}.
 */
export function diffDesignRows(before: readonly DesignComponentRow[], after: readonly DesignComponentRow[]): DesignComponentChange[] {
	const beforeById = new Map(before.map((r) => [r.id, r]));
	const afterIds = new Set(after.map((r) => r.id));
	const all: DesignComponentChange[] = [];
	for (const row of after) {
		const prior = beforeById.get(row.id);
		const fields = fieldChanges(prior ? designFields(prior) : new Map(), designFields(row));
		if (!prior) {
			all.push({ kind: row.kind, id: row.id, name: row.name, op: "added", fields: fields.filter((f) => f.to !== null || f.redacted) });
			continue;
		}
		if (fields.length === 0) continue;
		const renamed = prior.name !== null && prior.name !== row.name ? { renamed_from: prior.name } : {};
		all.push({ kind: row.kind, id: row.id, name: row.name, op: "changed", ...renamed, fields });
	}
	for (const row of before) {
		if (!afterIds.has(row.id)) all.push({ kind: row.kind, id: row.id, name: row.name, op: "removed", fields: [] });
	}
	return all;
}

/**
 * The project row's own changes, as one `project` component: each key of `next` that is a column of
 * `stored` and differs from it. Empty when nothing changed.
 */
export function diffProjectRow(
	projectId: string,
	projectName: string,
	stored: object | undefined,
	next: object,
): DesignComponentChange[] {
	if (!stored) return [];
	const storedFields = new Map(Object.entries(stored));
	const before = new Map<string, Leaf>();
	const after = new Map<string, Leaf>();
	for (const [key, value] of Object.entries(next)) {
		if (value === undefined || !storedFields.has(key) || NOT_DESIGN.has(key)) continue;
		flatten("project", storedFields.get(key), [key], key, before);
		flatten("project", value, [key], key, after);
	}
	const fields = fieldChanges(before, after);
	return fields.length ? [{ kind: "project", id: projectId, name: projectName, op: "changed", fields }] : [];
}

/** Applies the entry's bounds to a list of component changes. */
export function bound(components: readonly DesignComponentChange[]): DesignDiff {
	let truncated = Math.max(0, components.length - DESIGN_DIFF_LIMITS.components);
	const kept = components.slice(0, DESIGN_DIFF_LIMITS.components).map((c) => {
		const over = c.fields.length - DESIGN_DIFF_LIMITS.fieldsPerComponent;
		if (over <= 0) return c;
		truncated += over;
		return { ...c, fields: c.fields.slice(0, DESIGN_DIFF_LIMITS.fieldsPerComponent) };
	});
	return { components: kept, truncated };
}
