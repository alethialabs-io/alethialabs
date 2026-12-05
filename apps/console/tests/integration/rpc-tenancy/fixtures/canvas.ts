// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `canvas.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, boardInput, envOf, field, identityOf, projectOf, regionOf } from "../kit";

/** The `canvas.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "canvas",
	fixtures: {
		// The Architecture board's reads (#6119). Each answers for ONE environment and names it, so the
		// reveal is "the answer names that org's environment" — an empty status or a refusal names none.
		"canvas.environmentStatus": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(field(out, "environment"), "id") === envOf(s, org),
		},
		"canvas.addons": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		"canvas.byoCharts": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		"canvas.chartWorkloads": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		"canvas.iacSource": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		// The board's Destroy reads its tree first; the tree names the environment it was read for.
		"canvas.destroyTree": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		// The review plan (#6831) names the environment it answers for; another org's is refused.
		"canvas.reviewPlan": {
			kind: "by-id",
			input: boardInput,
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		"canvas.environmentJobs": {
			// The seeded environments have no jobs, so the reveal is that the read ANSWERED (a page) —
			// another org's environment is refused before any row is read.
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org), environmentId: envOf(s, org) }),
			reveals: (out) => Array.isArray(field(out, "rows")),
		},
		"canvas.capabilities": {
			kind: "by-id",
			input: (s, org) => ({ identityId: identityOf(s, org), region: null }),
			reveals: (out, s, org) => field(out, "identityId") === identityOf(s, org),
		},
		// The board's git state (#6937) is project-scoped: it names the project it answered for, and another
		// org's project is refused before any row is read.
		"canvas.gitBoard": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org) }),
			reveals: (out, s, org) => field(field(out, "management"), "project_id") === projectOf(s, org),
		},
		"canvas.cloudInventory": {
			kind: "by-id",
			input: (s, org) => ({ identityId: identityOf(s, org) }),
			reveals: (out, _s, org) => {
				const regions = field(out, "regions");
				return Array.isArray(regions) && regions.includes(regionOf(org));
			},
		},
	},
};
