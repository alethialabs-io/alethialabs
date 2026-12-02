// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which environments get a candidate PLAN on a pull request (#8483, founder ruling on #6937).
//
// `projects.pr_plan_environments` is the setting: NULL (the default) plans every environment a pull
// request changes; a list of environment ids plans only those, and every other changed environment
// is SKIPPED BY THE SETTING — named on the "Alethia plan" check and on the plan comment with a fixed
// reason, never planned. A typical use is staging on the pull request and production at the merge.
//
// The setting is read and written by `alethia project update --pr-plan-environments <names|all>`
// (app/api/cli/projects/[id]/settings, project `edit`). People name environments; the column holds
// ids, so a rename keeps an environment selected. This module is the pure half: turning names into
// ids against the project's environments, ids back into names, and splitting a pull request's
// changed environments into planned and skipped. The database half is plan-environments-store.ts.

/** One environment of a project, as the setting resolves names against it. */
export interface ProjectEnvironmentRef {
	readonly id: string;
	readonly name: string;
}

/** The keyword that resets the setting to its default: every changed environment. */
const ALL_ENVIRONMENTS = "all";

/** The typed reason a name list is refused with: it names an environment the project does not have. */
const UNKNOWN_ENVIRONMENT = "unknown_environment";

/** The outcome of resolving the setting a caller asked for. */
type PlanEnvironmentsResolution =
	| { readonly ok: true; readonly ids: readonly string[] | null }
	| { readonly ok: false; readonly reason: typeof UNKNOWN_ENVIRONMENT; readonly unknown: readonly string[] };

/**
 * Resolves `requested` — `"all"`, or environment names — against the project's `environments`. `"all"`
 * resolves to null (the default). Names match exactly after trimming, a repeated name counts once, and
 * the ids come back in the order the names were given. Any name the project does not have refuses the
 * whole request, naming each one, so a typo can never quietly narrow what is planned.
 */
export function resolvePlanEnvironments(
	requested: typeof ALL_ENVIRONMENTS | readonly string[],
	environments: readonly ProjectEnvironmentRef[],
): PlanEnvironmentsResolution {
	if (requested === ALL_ENVIRONMENTS) return { ok: true, ids: null };
	const byName = new Map(environments.map((e) => [e.name, e.id]));
	const ids: string[] = [];
	const unknown: string[] = [];
	for (const raw of requested) {
		const name = raw.trim();
		const id = byName.get(name);
		if (id === undefined) {
			if (!unknown.includes(name)) unknown.push(name);
		} else if (!ids.includes(id)) {
			ids.push(id);
		}
	}
	if (unknown.length > 0) return { ok: false, reason: UNKNOWN_ENVIRONMENT, unknown };
	return { ok: true, ids };
}

/**
 * The names of the environments the stored setting `ids` selects, in the project's order, or null for
 * the default. An id whose environment was deleted is dropped; a setting whose every environment was
 * deleted reads as an empty list — it plans nothing on a pull request until it is set again.
 */
export function planEnvironmentNames(
	ids: readonly string[] | null,
	environments: readonly ProjectEnvironmentRef[],
): string[] | null {
	if (ids === null) return null;
	const selected = new Set(ids);
	return environments.filter((e) => selected.has(e.id)).map((e) => e.name);
}

/**
 * Splits the changed environment ids of a pull request head by the setting: `planned` keeps the
 * changed order; `skipped` is every changed environment the setting leaves out. A null setting plans
 * them all.
 */
export function splitByPlanSetting(
	changedIds: readonly string[],
	setting: readonly string[] | null | undefined,
): { planned: string[]; skipped: string[] } {
	if (setting === null || setting === undefined) return { planned: [...changedIds], skipped: [] };
	const selected = new Set(setting);
	return {
		planned: changedIds.filter((id) => selected.has(id)),
		skipped: changedIds.filter((id) => !selected.has(id)),
	};
}

/**
 * The environments of a head that were skipped by the setting: every changed environment with no plan
 * row. The loop creates a row for exactly the planned environments (advance.ts), so a changed
 * environment without one is one the setting left out — read back from the rows rather than from the
 * setting, so a setting changed while the plans run cannot rewrite what this head's check says.
 * Returned as `{ id, name }` in the changed order, the name being the design file's.
 */
export function skippedBySetting(
	changed: readonly ProjectEnvironmentRef[],
	plannedIds: ReadonlySet<string>,
): ProjectEnvironmentRef[] {
	return changed.filter((e) => !plannedIds.has(e.id));
}
