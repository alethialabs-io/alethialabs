// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a job's Changes tab shows (Jobs final design §3.1), built on the server from the rows the
// runner wrote, so the client receives the answer and never the raw plan document.
//
// Four shapes:
//   - a PLAN: its resources grouped Destroy, Replace, Create, Update, each with an attribute table,
//     its monthly cost and its verification. A destroy plan records identity only, and says so.
//   - a DEPLOY or DESTROY: the same resources read from the plan it carried out, each with its
//     apply state, and a sentence saying how many of them were applied.
//   - a DETECT_DRIFT: which resources no longer match the last deploy, by attribute PATH.
//   - nothing, for every other job.
//
// THE VALUES THIS MODULE SEES ARE ALREADY FILTERED. The runner stores a plan's planned values
// without any value OpenTofu marks sensitive or unknown until apply
// (apps/runner/internal/agent/plan_metadata.go). Where it also records WHICH paths it dropped
// (`sensitive_paths`, and the unknown mask), the table says "hidden · sensitive" or "known after
// apply" for that path; it never has a value to show there. A plan stored before the runner kept
// `before` has no Before column: the table says After only rather than invent a "before".

import { z } from "zod";
import { readUnpricedReason } from "@/lib/plan/cost-estimate";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";
import { parseCostBreakdown } from "@/lib/plan/parse-cost";
import { resolveAction } from "@/lib/plan/parse-plan";
import type { DriftNormalizedReason, DriftResourceKind, PlanCostUnpricedReason, VerifyStatus } from "@/types/jsonb.types";

/** A change kind the tab groups by, in the order it draws them: Destroy is read first. */
export type ChangeKind = "delete" | "replace" | "create" | "update";

/** The order the groups are drawn in. */
export const CHANGE_KIND_ORDER: readonly ChangeKind[] = ["delete", "replace", "create", "update"];

/** One side of an attribute row. */
export type AttributeValue =
	| { state: "value"; text: string }
	/** Planned, and not known until the apply runs (`after_unknown`). */
	| { state: "unknown" }
	/** OpenTofu marks it sensitive: the runner kept the path, never the value. */
	| { state: "sensitive" }
	/** No value on this side (a created resource has no before; a removed attribute no after). */
	| { state: "absent" };

/** One attribute row of a resource's table. */
export interface ChangeAttribute {
	path: string;
	/** Null when the plan did not record before-values at all (a plan stored before it did). */
	before: AttributeValue | null;
	after: AttributeValue;
	/** True when the two sides differ, or the runner listed the path as changed. */
	changed: boolean;
}

/** What happened to one planned change in the apply that carried it out. */
export type ApplyState = "applied" | "applying" | "failed" | "stopped" | "not_reached" | "waiting";

/** One resource the plan changes. */
export interface ChangeResource {
	address: string;
	type: string;
	kind: ChangeKind;
	/** The resource's monthly cost from the plan's breakdown, when it is priced there. */
	monthlyCost: number | null;
	/** The attribute paths that force a replacement ("image forces replacement"). */
	replacedBy: string[];
	attributes: ChangeAttribute[];
	/** True when the table was cut at {@link MAX_ATTRIBUTES_PER_RESOURCE} rows. */
	attributesTruncated: boolean;
	/** Null for a plan, and for an apply whose runner recorded no per-resource progress. */
	apply: { state: ApplyState; error: string | null } | null;
}

/** One verification control, in plain words. */
export interface ChangeControl {
	id: string;
	title: string;
	status: VerifyStatus;
	/** What the control could not inspect on this plan, or the first finding's message. */
	note: string | null;
}

/** The verification the tab lists: notable controls first, the passes after them. */
export interface ChangeVerification {
	phase: "plan" | "applied";
	catalogVersion: string;
	controls: ChangeControl[];
	counts: { fail: number; warn: number; notEvaluable: number; pass: number };
}

/** The monthly cost line: now → after, and the change. */
export interface ChangeCost {
	currency: string;
	now: number | null;
	after: number | null;
	delta: number | null;
}

/** Another job the tab links to. */
export interface ChangeJobRef {
	id: string;
	status: string;
	created_at: string | null;
}

/** A PLAN job's changes. */
export interface PlanChanges {
	kind: "plan";
	destroyPlan: boolean;
	resources: ChangeResource[];
	/** True when the plan recorded before-values, so the table has a Before column. */
	beforeKnown: boolean;
	cost: ChangeCost | null;
	/** Why the plan has no cost, as the runner recorded it; null when priced or not recorded. */
	unpriced: PlanCostUnpricedReason | null;
	verification: ChangeVerification | null;
	/** The deploy or destroy that carried this plan out, when one did. */
	appliedBy: ChangeJobRef | null;
}

/** A DEPLOY or DESTROY job's changes: applied against planned. */
export interface ApplyChanges {
	kind: "apply";
	operation: "deploy" | "destroy";
	/** Where the apply is: still running, or how it ended. */
	outcome: "running" | "succeeded" | "failed" | "cancelled";
	plan: ChangeJobRef | null;
	resources: ChangeResource[];
	beforeKnown: boolean;
	/** How many planned changes were applied; null when the runner recorded no per-resource progress. */
	applied: number | null;
	cost: ChangeCost | null;
	unpriced: PlanCostUnpricedReason | null;
	/** The post-apply verification, when the apply finished and it ran. */
	verification: ChangeVerification | null;
}

/** A dismissed drift difference, with the reason the detector gave. */
export interface DriftDismissed {
	address: string;
	attributes: string[];
	reason: DriftNormalizedReason;
}

/** A DETECT_DRIFT job's changes. */
export interface DriftChanges {
	kind: "drift";
	drifted: { address: string; type: string; kind: DriftResourceKind; attributes: string[] }[];
	dismissed: DriftDismissed[];
	unmanagedKnown: boolean;
	/** The deploy the environment is compared with: its last successful one before this check. */
	baseline: ChangeJobRef | null;
}

/** What the Changes tab shows; null when the job has none. */
export type JobChanges = PlanChanges | ApplyChanges | DriftChanges | null;

/** The rows the builder reads. */
export interface JobChangesInput {
	job: {
		job_type: string;
		status: string;
		destroy_plan: boolean;
		execution_metadata: unknown;
	};
	/** For a deploy or destroy: the plan it carried out. */
	plan: { id: string; status: string; created_at: string | null; execution_metadata: unknown } | null;
	/** For a plan: the newest deploy or destroy that carried it out. */
	appliedBy: ChangeJobRef | null;
	/** For a drift check: the environment's last successful deploy before it. */
	baseline: ChangeJobRef | null;
}

/** The most rows one resource's attribute table carries. */
export const MAX_ATTRIBUTES_PER_RESOURCE = 80;

/** The longest value text sent to the client; the rest is cut with an ellipsis. */
const MAX_VALUE_CHARS = 240;

/** Whether a value is a plain JSON object. */
function isRecord(v: unknown): v is { [key: string]: unknown } {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** One path step in the runner's path syntax: `.name`, `["odd key"]` or `[0]`. */
function step(prefix: string, key: string | number): string {
	if (typeof key === "number") return `${prefix}[${key}]`;
	if (IDENT.test(key)) return prefix === "" ? key : `${prefix}.${key}`;
	return `${prefix}[${JSON.stringify(key)}]`;
}

/** A scalar as table text, cut to {@link MAX_VALUE_CHARS}. */
function valueText(v: unknown): string {
	const text = typeof v === "string" ? v : JSON.stringify(v);
	return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS - 1)}…` : text;
}

/**
 * Flattens a planned value into leaf paths, in the value's own order. An empty object or list is a
 * leaf ("{}", "[]"); null is absent and is skipped.
 */
function flatten(v: unknown, prefix: string, out: Map<string, string>): void {
	if (v === null || v === undefined) return;
	if (Array.isArray(v)) {
		if (v.length === 0 && prefix !== "") out.set(prefix, "[]");
		v.forEach((member, i) => flatten(member, step(prefix, i), out));
		return;
	}
	if (isRecord(v)) {
		const keys = Object.keys(v);
		if (keys.length === 0 && prefix !== "") out.set(prefix, "{}");
		for (const k of keys) flatten(v[k], step(prefix, k), out);
		return;
	}
	if (prefix !== "") out.set(prefix, valueText(v));
}

/** The paths an `after_unknown` mask marks (a `true` anywhere, at the depth it appears). */
function maskPaths(mask: unknown, prefix: string, out: Set<string>): void {
	if (mask === true) {
		if (prefix !== "") out.add(prefix);
		return;
	}
	if (Array.isArray(mask)) mask.forEach((m, i) => maskPaths(m, step(prefix, i), out));
	else if (isRecord(mask)) for (const k of Object.keys(mask)) maskPaths(mask[k], step(prefix, k), out);
}

/** Whether `path` is `marked` or sits under it. */
function under(path: string, marked: Set<string>): boolean {
	if (marked.has(path)) return true;
	for (const m of marked) if (path.startsWith(`${m}.`) || path.startsWith(`${m}[`)) return true;
	return false;
}

/** A path list the runner recorded (`sensitive_paths`, `changed_paths`): strings only. */
function pathList(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : [];
}

/** OpenTofu's `replace_paths`: each a list of keys; rendered in the same path syntax. */
function replacePaths(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	const out: string[] = [];
	for (const p of v) {
		if (!Array.isArray(p)) continue;
		let path = "";
		for (const k of p) {
			if (typeof k === "string" || typeof k === "number") path = step(path, k);
		}
		if (path !== "") out.push(path);
	}
	return out;
}

/** One side's value at a path. */
function sideValue(path: string, values: Map<string, string>, unknown: Set<string>, sensitive: Set<string>): AttributeValue {
	if (under(path, sensitive)) return { state: "sensitive" };
	if (under(path, unknown)) return { state: "unknown" };
	const text = values.get(path);
	return text === undefined ? { state: "absent" } : { state: "value", text };
}

/** The attribute table of one resource change, changed rows first. */
function attributesOf(change: { [key: string]: unknown }, beforeKnown: boolean): { rows: ChangeAttribute[]; truncated: boolean } {
	const after = new Map<string, string>();
	const before = new Map<string, string>();
	const unknown = new Set<string>();
	flatten(change.after, "", after);
	if (beforeKnown) flatten(change.before, "", before);
	maskPaths(change.after_unknown, "", unknown);
	const sensitive = new Set(pathList(change.sensitive_paths));
	const listedChanged = new Set(pathList(change.changed_paths));

	// Every path either side names, the unknown and sensitive ones included: their values were
	// dropped, so they appear only in the masks.
	const paths = [...new Set([...after.keys(), ...unknown, ...sensitive, ...before.keys()])];
	const rows = paths.map((path): ChangeAttribute => {
		const a = sideValue(path, after, unknown, sensitive);
		const b = beforeKnown ? sideValue(path, before, new Set(), sensitive) : null;
		const differs =
			b !== null && (a.state !== b.state || (a.state === "value" && b.state === "value" && a.text !== b.text));
		return { path, before: b, after: a, changed: listedChanged.has(path) || differs || a.state === "unknown" };
	});
	if (beforeKnown) rows.sort((x, y) => Number(y.changed) - Number(x.changed));
	return {
		rows: rows.slice(0, MAX_ATTRIBUTES_PER_RESOURCE),
		truncated: rows.length > MAX_ATTRIBUTES_PER_RESOURCE,
	};
}

const resourceChangeSchema = z.object({
	address: z.string(),
	type: z.string().catch(""),
	change: z.record(z.string(), z.unknown()).catch({}),
});

const planResultSchema = z.object({
	resource_changes: z.array(z.unknown()).catch([]),
});

/** The kind a change's actions resolve to; null for a no-op or a read. */
function kindOf(actions: unknown): ChangeKind | null {
	const list = Array.isArray(actions) ? actions.filter((a): a is string => typeof a === "string") : [];
	const action = resolveAction(list);
	return action === "no-op" ? null : action;
}

/** The monthly cost of each priced resource, by address. */
function costsByAddress(costBreakdown: unknown): Map<string, number> {
	const out = new Map<string, number>();
	if (!isRecord(costBreakdown)) return out;
	try {
		for (const r of parseCostBreakdown(costBreakdown).resources) {
			if (r.monthlyCost !== null) out.set(r.name, r.monthlyCost);
		}
	} catch {
		// An unreadable breakdown prices nothing; the facts strip says so separately.
	}
	return out;
}

/** The plan's resources, grouped in draw order, and whether before-values were recorded. */
function resourcesOf(meta: { [key: string]: unknown }, destroyPlan: boolean): { resources: ChangeResource[]; beforeKnown: boolean } {
	const plan = planResultSchema.safeParse(meta.plan_result);
	if (!plan.success) return { resources: [], beforeKnown: false };
	const costs = costsByAddress(meta.cost_breakdown);
	const changes = plan.data.resource_changes.flatMap((raw) => {
		const parsed = resourceChangeSchema.safeParse(raw);
		return parsed.success ? [parsed.data] : [];
	});
	// A destroy plan records identity only; a plan stored before `before` was kept has no Before.
	const beforeKnown = !destroyPlan && changes.some((c) => "before" in c.change || "changed_paths" in c.change);
	const resources: ChangeResource[] = [];
	for (const c of changes) {
		const kind = kindOf(c.change.actions);
		if (kind === null) continue;
		const table = destroyPlan ? { rows: [], truncated: false } : attributesOf(c.change, beforeKnown);
		resources.push({
			address: c.address,
			type: c.type,
			kind,
			monthlyCost: kind === "delete" ? null : (costs.get(c.address) ?? null),
			replacedBy: kind === "replace" ? replacePaths(c.change.replace_paths) : [],
			attributes: table.rows,
			attributesTruncated: table.truncated,
			apply: null,
		});
	}
	resources.sort((a, b) => CHANGE_KIND_ORDER.indexOf(a.kind) - CHANGE_KIND_ORDER.indexOf(b.kind));
	return { resources, beforeKnown };
}

/** The plan's cost line, or null when it is not priced. */
function costOf(meta: { [key: string]: unknown }): ChangeCost | null {
	const totals = readPlanCostTotals(meta.cost_breakdown);
	if (!totals) return null;
	const now = totals.totalMonthly !== null && totals.diffMonthly !== null ? totals.totalMonthly - totals.diffMonthly : null;
	return { currency: totals.currency, now, after: totals.totalMonthly, delta: totals.diffMonthly };
}

const verifySchema = z.object({
	catalog_version: z.string().catch(""),
	phase: z.string().optional(),
	controls: z
		.array(
			z.object({
				id: z.string(),
				title: z.string(),
				status: z.enum(["pass", "fail", "warn", "not_evaluable"]),
				coverage: z.string().optional(),
				findings: z.array(z.object({ message: z.string() })).optional().catch(undefined),
			}),
		)
		.catch([]),
});

const STATUS_ORDER: readonly VerifyStatus[] = ["fail", "warn", "not_evaluable", "pass"];

/** A stored verification report as the tab lists it; null when there is none to read. */
export function verificationOf(report: unknown): ChangeVerification | null {
	const parsed = verifySchema.safeParse(report);
	if (!parsed.success || parsed.data.controls.length === 0) return null;
	const controls = parsed.data.controls
		.map((c): ChangeControl => ({
			id: c.id,
			title: c.title,
			status: c.status,
			note: c.coverage ?? c.findings?.[0]?.message ?? null,
		}))
		.sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
	const count = (s: VerifyStatus) => controls.filter((c) => c.status === s).length;
	return {
		phase: parsed.data.phase === "applied" ? "applied" : "plan",
		catalogVersion: parsed.data.catalog_version,
		controls,
		counts: { fail: count("fail"), warn: count("warn"), notEvaluable: count("not_evaluable"), pass: count("pass") },
	};
}

// The runner's per-resource apply record (`execution_metadata.apply_result`): every planned
// resource seeded `pending`, then moved through `applying` to `applied` or `failed`. A runner that
// predates it writes nothing, and the tab then says the progress was not recorded.
const applyResultSchema = z.object({
	resources: z
		.array(
			z.object({
				address: z.string(),
				state: z.string(),
				error: z.string().nullish(),
			}),
		)
		.catch([]),
});

const LIVE = new Set(["QUEUED", "CLAIMED", "PROCESSING"]);

/** Each planned resource's apply state, and how many were applied; null states when not recorded. */
function applyStates(resources: ChangeResource[], status: string, record: unknown): { resources: ChangeResource[]; applied: number | null } {
	if (status === "SUCCESS") {
		// A successful apply carried out every planned change: OpenTofu applies a saved plan whole.
		return { resources: resources.map((r) => ({ ...r, apply: { state: "applied", error: null } })), applied: resources.length };
	}
	const parsed = applyResultSchema.safeParse(record);
	if (!parsed.success || parsed.data.resources.length === 0) return { resources, applied: null };
	const byAddress = new Map(parsed.data.resources.map((r) => [r.address, r]));
	const live = LIVE.has(status);
	let stoppedMarked = false;
	const out = resources.map((r): ChangeResource => {
		const rec = byAddress.get(r.address);
		const error = rec?.error ?? null;
		switch (rec?.state) {
			case "applied":
				return { ...r, apply: { state: "applied", error: null } };
			case "failed":
				return { ...r, apply: { state: "failed", error } };
			case "applying":
				return { ...r, apply: { state: live ? "applying" : "failed", error } };
			default: {
				if (live) return { ...r, apply: { state: "waiting", error: null } };
				// The first change a cancel never reached is where it stopped.
				if (status === "CANCELLED" && !stoppedMarked) {
					stoppedMarked = true;
					return { ...r, apply: { state: "stopped", error: null } };
				}
				return { ...r, apply: { state: "not_reached", error: null } };
			}
		}
	});
	return { resources: out, applied: out.filter((r) => r.apply?.state === "applied").length };
}

const driftSchema = z.object({
	details: z
		.array(
			z.object({
				address: z.string(),
				type: z.string().catch(""),
				kind: z.enum(["modified", "deleted", "other"]).catch("other"),
				attributes: z.array(z.string()).optional().catch(undefined),
			}),
		)
		.catch([]),
	normalized_details: z
		.array(
			z.object({
				address: z.string(),
				attributes: z.array(z.string()).optional().catch(undefined),
				reason: z.enum([
					"empty_collection",
					"undeclared_collection",
					"computed_attribute",
					"sensitivity_only",
					"assignment_back_reference",
					"inapplicable_field",
					"kubernetes_owned",
				]),
			}),
		)
		.optional()
		.catch(undefined),
	unmanaged_known: z.boolean().catch(false),
});

/** The execution metadata as an object; empty when it is not one. */
function metaOf(v: unknown): { [key: string]: unknown } {
	return isRecord(v) ? v : {};
}

/** Builds what the Changes tab shows from the job's rows. Pure. */
export function buildJobChanges(input: JobChangesInput): JobChanges {
	const { job } = input;
	const meta = metaOf(job.execution_metadata);

	if (job.job_type === "PLAN") {
		if (job.status !== "SUCCESS") return null;
		const destroyPlan = job.destroy_plan || meta.destroy_plan === true;
		const { resources, beforeKnown } = resourcesOf(meta, destroyPlan);
		return {
			kind: "plan",
			destroyPlan,
			resources,
			beforeKnown,
			cost: destroyPlan ? null : costOf(meta),
			unpriced: destroyPlan ? null : readUnpricedReason(meta.cost_estimate),
			// A teardown plans no values, so there is nothing to verify.
			verification: destroyPlan ? null : verificationOf(meta.verify_result),
			appliedBy: input.appliedBy,
		};
	}

	if (job.job_type === "DEPLOY" || job.job_type === "DESTROY") {
		if (job.status === "QUEUED" || job.status === "CLAIMED") return null;
		const planMeta = metaOf(input.plan?.execution_metadata);
		const destroyPlan = job.job_type === "DESTROY" || planMeta.destroy_plan === true;
		const planned = resourcesOf(planMeta, destroyPlan);
		const { resources, applied } = applyStates(planned.resources, job.status, meta.apply_result);
		const report = job.status === "SUCCESS" && job.job_type === "DEPLOY" ? verificationOf(meta.verify_result) : null;
		return {
			kind: "apply",
			operation: job.job_type === "DESTROY" ? "destroy" : "deploy",
			outcome:
				job.status === "SUCCESS" ? "succeeded" : job.status === "FAILED" ? "failed" : job.status === "CANCELLED" ? "cancelled" : "running",
			plan: input.plan ? { id: input.plan.id, status: input.plan.status, created_at: input.plan.created_at } : null,
			resources,
			beforeKnown: planned.beforeKnown,
			applied,
			cost: destroyPlan ? null : costOf(planMeta),
			unpriced: destroyPlan ? null : readUnpricedReason(planMeta.cost_estimate),
			verification: report?.phase === "applied" ? report : null,
		};
	}

	if (job.job_type === "DETECT_DRIFT") {
		if (job.status !== "SUCCESS") return null;
		const parsed = driftSchema.safeParse(meta.drift_posture);
		if (!parsed.success) return null;
		return {
			kind: "drift",
			drifted: parsed.data.details.map((d) => ({ address: d.address, type: d.type, kind: d.kind, attributes: d.attributes ?? [] })),
			dismissed: (parsed.data.normalized_details ?? []).map((n) => ({
				address: n.address,
				attributes: n.attributes ?? [],
				reason: n.reason,
			})),
			unmanagedKnown: parsed.data.unmanaged_known,
			baseline: input.baseline,
		};
	}

	return null;
}
