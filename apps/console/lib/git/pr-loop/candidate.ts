// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One environment's CANDIDATE design, read from the design plan a DESIGN_FILE job computed for the
// `alethia.yaml` at a pull request's head (spec git-app-pr-loop.md §4.4, GIT-G5).
//
// The DESIGN_FILE job (apps/runner/internal/agent/design_file.go, `planDesignFile`) posts
// `execution_metadata.design_file_result`: what `alethia plan` prints, as data. This module turns one
// environment of it into the component writes `alethia apply` would make for that environment — the
// same writes, chosen by the same rule (apps/cli/cmd/apply.go, the component loop):
//
//   - `create`    → the file's fields for the component, whole.
//   - `update`    → ONLY the fields that changed (`designfile.ChangedFields`), never a re-send of an
//                   unchanged one: the cluster's one-writer rule turns a re-sent `node_size` into
//                   `instance_types: []`.
//   - `unchanged` → nothing.
//   - anything else (`omitted`, `remove`) → nothing. Nothing is ever removed by a file (decision D5).
//
// The writes are then made inside a transaction that is rolled back (lib/git/pr-loop/candidate-writes.ts),
// so a PLAN job plans exactly the design a merge of this head would produce, and nothing is stored.
//
// WHAT IS NOT PLANNED HERE, and is said so rather than planned wrongly. An environment is planned only
// when everything the file changes about it is a component write: an environment the file creates (no
// id yet), an environment with problems, and one whose add-ons the file changes are refused with a
// named reason. The check then says that environment is planned after the merge.
//
// The result is DATA FROM A REPOSITORY. Every field here was written by whoever pushed the head; it is
// validated again by the component write path (`validateComponentFields`, the identity check) before
// any of it is written, and nothing here is ever rendered into a check or comment except through the
// allow-list in summary.ts.

import { z } from "zod";

/** One field that differs, as `designfile.FieldChange` serializes it. `key` names one key of a merged field. */
const fieldChangeSchema = z.object({
	field: z.string().min(1),
	key: z.string().optional(),
	to: z.unknown().optional(),
});

/** One component's difference, as `designfile.ComponentPlan` serializes it. */
const componentPlanSchema = z.object({
	kind: z.string().min(1),
	name: z.string().optional(),
	action: z.string(),
	fields: z.record(z.string(), z.unknown()).optional(),
	changes: z.array(fieldChangeSchema).optional(),
});

/** One add-on's difference, as `designfile.AddonPlan` serializes it. */
const addonPlanSchema = z.object({
	id: z.string(),
	action: z.string(),
});

/** One environment's difference, as `designfile.EnvPlan` serializes it. */
const envPlanSchema = z.object({
	name: z.string(),
	stage: z.string().optional(),
	action: z.string(),
	id: z.string().optional(),
	components: z.array(componentPlanSchema).nullish(),
	addons: z.array(addonPlanSchema).nullish(),
	problems: z.array(z.string()).nullish(),
});

/** The plan half of a design-file result, as `designfile.Plan` serializes it without its manifest. */
const designPlanSchema = z.object({
	project_id: z.string().optional(),
	identity_id: z.string().optional(),
	environments: z.array(envPlanSchema).nullish(),
	unmanaged: z.array(z.string()).nullish(),
});

/** The counts a design-file plan result carries. */
const countsSchema = z.object({
	environments: z.number().int().nonnegative(),
	components: z.number().int().nonnegative(),
	updates: z.number().int().nonnegative(),
	addon_enables: z.number().int().nonnegative(),
	addon_updates: z.number().int().nonnegative(),
});

/** `execution_metadata.design_file_result` of a DESIGN_FILE job in `plan` mode. */
const designFilePlanResultSchema = z.object({
	mode: z.literal("plan"),
	project: z.string(),
	has_changes: z.boolean(),
	refusal: z.string(),
	counts: countsSchema,
	plan: designPlanSchema,
});

/** A parsed design-file plan result. */
export type DesignFilePlanResult = z.infer<typeof designFilePlanResultSchema>;

/** One environment of a design-file plan. */
type DesignFileEnvPlan = z.infer<typeof envPlanSchema>;

/**
 * Reads a design-file plan result out of a DESIGN_FILE job's `execution_metadata`, or null when the
 * job posted none or posted something of another shape (a render result, a runner too old to say).
 */
export function readDesignFilePlanResult(executionMetadata: unknown): DesignFilePlanResult | null {
	if (typeof executionMetadata !== "object" || executionMetadata === null) return null;
	if (!("design_file_result" in executionMetadata)) return null;
	const parsed = designFilePlanResultSchema.safeParse(executionMetadata.design_file_result);
	return parsed.success ? parsed.data : null;
}

/**
 * One component write of a candidate design: `create` makes the component (a singleton's create is an
 * upsert, as the CLI's add route makes it); `update` changes the named fields of the existing one.
 * `name` is empty for a singleton.
 */
export interface CandidateComponentWrite {
	readonly action: "create" | "update";
	readonly kind: string;
	readonly name: string;
	readonly fields: Readonly<Record<string, unknown>>;
}

/**
 * Why an environment of a design plan is not planned as a candidate here. Each is a closed reason
 * the check can name without quoting anything from the repository.
 *
 *   - `not_in_file`         — the file does not describe this environment.
 *   - `new_environment`     — the file creates the environment; there is nothing to plan against yet.
 *   - `environment_changes` — the file changes the environment itself (its stage, placement or
 *                             lifecycle), which a component write cannot express.
 *   - `problems`            — the design plan found the environment cannot be reconciled as written.
 *   - `addon_changes`       — the file enables or changes an add-on; add-ons are planned after the
 *                             merge.
 */
const CANDIDATE_REFUSALS = [
	"not_in_file",
	"new_environment",
	"environment_changes",
	"problems",
	"addon_changes",
] as const;

/** One of {@link CANDIDATE_REFUSALS}. */
export type CandidateRefusal = (typeof CANDIDATE_REFUSALS)[number];

/** One environment's candidate: the writes to plan, or why it is not planned. */
export type EnvironmentCandidate =
	| { readonly ok: true; readonly writes: readonly CandidateComponentWrite[] }
	| { readonly ok: false; readonly reason: CandidateRefusal };

/**
 * The request body of a component update: the file's value for each changed field, a key of a merged
 * field (`provider_config`) under its field. A port of `designfile.ChangedFields`.
 */
export function changedFields(changes: ReadonlyArray<{ field: string; key?: string; to?: unknown }>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const c of changes) {
		if (!c.key) {
			out[c.field] = c.to ?? null;
			continue;
		}
		const existing = out[c.field];
		const keys: Record<string, unknown> =
			typeof existing === "object" && existing !== null && !Array.isArray(existing) ? { ...existing } : {};
		keys[c.key] = c.to ?? null;
		out[c.field] = keys;
	}
	return out;
}

/** True when the environment plan says the file changes the environment itself, not only its contents. */
function changesEnvironmentItself(env: DesignFileEnvPlan): boolean {
	return env.action !== "unchanged" && env.action !== "update";
}

/**
 * The candidate design of environment `environmentId` in `result`: the component writes `alethia apply`
 * would make there, or the reason it is not planned here.
 */
export function candidateForEnvironment(result: DesignFilePlanResult, environmentId: string): EnvironmentCandidate {
	const env = (result.plan.environments ?? []).find((e) => e.id === environmentId);
	if (!env) {
		const createsOne = (result.plan.environments ?? []).some((e) => !e.id && e.action === "create");
		return { ok: false, reason: createsOne ? "new_environment" : "not_in_file" };
	}
	if ((env.problems ?? []).length > 0) return { ok: false, reason: "problems" };
	if (changesEnvironmentItself(env)) return { ok: false, reason: "environment_changes" };
	if ((env.addons ?? []).some((a) => a.action === "create" || a.action === "update")) {
		return { ok: false, reason: "addon_changes" };
	}
	const writes: CandidateComponentWrite[] = [];
	for (const c of env.components ?? []) {
		if (c.action === "create") {
			writes.push({ action: "create", kind: c.kind, name: c.name ?? "", fields: c.fields ?? {} });
		} else if (c.action === "update") {
			const fields = changedFields(c.changes ?? []);
			if (Object.keys(fields).length > 0) {
				writes.push({ action: "update", kind: c.kind, name: c.name ?? "", fields });
			}
		}
	}
	return { ok: true, writes };
}

/**
 * The environments a design plan changes, by id, in the plan's order: every existing environment the
 * file describes whose components or add-ons it creates or updates, or that it changes itself. An
 * environment the file creates has no id and is not listed; {@link newEnvironmentNames} names those.
 */
export function changedEnvironmentIds(result: DesignFilePlanResult): string[] {
	return changedEnvironments(result).map((e) => e.id);
}

/**
 * The environments a design plan changes, as {@link changedEnvironmentIds} chooses them, each with the
 * name the design file gives it. The name is repository data: it reaches a check or comment only
 * through the allow-list renderers, which strip it to a safe name.
 */
export function changedEnvironments(result: DesignFilePlanResult): Array<{ id: string; name: string }> {
	const out: Array<{ id: string; name: string }> = [];
	for (const env of result.plan.environments ?? []) {
		if (!env.id) continue;
		const changed =
			env.action !== "unchanged" ||
			(env.components ?? []).some((c) => c.action === "create" || c.action === "update") ||
			(env.addons ?? []).some((a) => a.action === "create" || a.action === "update") ||
			(env.problems ?? []).length > 0;
		if (changed) out.push({ id: env.id, name: env.name });
	}
	return out;
}

/** The names of the environments a design plan creates. */
export function newEnvironmentNames(result: DesignFilePlanResult): string[] {
	return (result.plan.environments ?? []).filter((e) => !e.id && e.action === "create").map((e) => e.name);
}
