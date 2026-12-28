// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT EACH RESOURCE'S CHANGE DOES, attribute by attribute, for the approvals full review's Changes tab
// (approvals final design 2026-12-26 §3). Read from the stored OpenTofu `plan -json` the plan job
// already carries (`execution_metadata.plan_result`), so it needs no new server read.
//
// Lenient at every level, like parse-plan.ts: a truncated or unexpected plan degrades to fewer
// attributes, never a throw. Actions resolve through parse-plan's own ladder (`resolveAction`), so the
// counts, the lists and these diffs cannot disagree about what a resource does.
//
// A value the plan marks sensitive is never shown, before or after; a value known only after apply
// says so. Nested objects and lists are shown as compact JSON, cut at VALUE_MAX characters.

import { z } from "zod";
import { type PlanResource, resolveAction } from "./parse-plan";

/** The longest value shown before it is cut. */
const VALUE_MAX = 120;

/** Attributes that are bookkeeping, not configuration: never listed. */
const SKIP_KEYS = new Set(["id", "arn", "tags_all", "owner_id"]);

/** One attribute's change. */
export interface AttributeChange {
	key: string;
	/** The value before, as text; null when there was none (a create, or a new attribute). */
	before: string | null;
	/** The value after, as text; null when there will be none. */
	after: string | null;
	/** The value after is known only once the change is applied. */
	unknownAfter: boolean;
	/** The plan marks the value sensitive: neither side is shown. */
	sensitive: boolean;
}

/** One resource's change. */
export interface ResourceDiff {
	address: string;
	type: string;
	action: Exclude<PlanResource["action"], "no-op">;
	attributes: AttributeChange[];
}

/** A plan attribute map: anything OpenTofu nests there, or nothing. */
const attributes = z.record(z.string(), z.unknown()).nullable().catch(null);

/** A sensitivity or unknown mark: `true` for the whole value, or a map per attribute. */
const marks = z.union([z.boolean(), z.record(z.string(), z.unknown())]).catch(false);

const changeSchema = z
	.object({
		actions: z.array(z.string()).catch([]),
		before: attributes,
		after: attributes,
		after_unknown: marks,
		before_sensitive: marks,
		after_sensitive: marks,
	})
	.catch({ actions: [], before: null, after: null, after_unknown: false, before_sensitive: false, after_sensitive: false });

const planSchema = z
	.object({
		resource_changes: z
			.array(z.object({ address: z.string().catch(""), type: z.string().catch(""), change: changeSchema }))
			.catch([]),
	})
	.catch({ resource_changes: [] });

/** Whether `mark` flags attribute `key` (or the whole value). */
function marked(mark: boolean | Record<string, unknown>, key: string): boolean {
	if (typeof mark === "boolean") return mark;
	const v = mark[key];
	return v === true || (typeof v === "object" && v !== null);
}

/** An attribute value as one line of text; null for no value. */
export function valueText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = typeof value === "string" ? JSON.stringify(value) : typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
	return text.length > VALUE_MAX ? `${text.slice(0, VALUE_MAX - 1)}…` : text;
}

/** The changed attributes of one resource change, in key order. */
function attributeChanges(change: z.infer<typeof changeSchema>, action: ResourceDiff["action"]): AttributeChange[] {
	// A delete lists nothing: the resource and everything in it goes.
	if (action === "delete") return [];
	const before = change.before ?? {};
	const after = change.after ?? {};
	// An attribute known only after apply may be absent from `after`; its key is in `after_unknown`.
	const later = typeof change.after_unknown === "object" ? Object.keys(change.after_unknown) : [];
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after), ...later])].filter((k) => !SKIP_KEYS.has(k)).sort();
	const out: AttributeChange[] = [];
	for (const key of keys) {
		const sensitive = marked(change.before_sensitive, key) || marked(change.after_sensitive, key);
		const unknownAfter = marked(change.after_unknown, key);
		const was = valueText(before[key]);
		const will = unknownAfter ? null : valueText(after[key]);
		// Unchanged, and not about to be recomputed: not a change.
		if (!unknownAfter && was === will) continue;
		// A create's empty attributes are noise.
		if (action === "create" && will === null && !unknownAfter) continue;
		out.push({ key, before: sensitive ? null : was, after: sensitive ? null : will, unknownAfter, sensitive });
	}
	return out;
}

/** Every resource a plan changes, with its attribute changes, in the plan's order. */
export function planDiff(planResult: unknown): ResourceDiff[] {
	const { resource_changes } = planSchema.parse(planResult);
	const out: ResourceDiff[] = [];
	for (const rc of resource_changes) {
		const action = resolveAction(rc.change.actions);
		if (action === "no-op") continue;
		out.push({ address: rc.address, type: rc.type, action, attributes: attributeChanges(rc.change, action) });
	}
	return out;
}

/** The Changes tab's group order: what cannot be undone first (§3). */
export const DIFF_GROUP_ORDER: readonly ResourceDiff["action"][] = ["delete", "replace", "create", "update"];

/** The diffs grouped by action, in {@link DIFF_GROUP_ORDER}, empty groups dropped. */
export function groupDiffs(diffs: ResourceDiff[]): { action: ResourceDiff["action"]; items: ResourceDiff[] }[] {
	return DIFF_GROUP_ORDER.map((action) => ({ action, items: diffs.filter((d) => d.action === action) })).filter((g) => g.items.length > 0);
}
