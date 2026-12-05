// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `environments.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, envOf, field, PROJECT_SLUG, projectOf } from "../kit";

/** The `environments.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "environments",
	fixtures: {
		// The Environments page's reads (#6120). `overview` addresses the project by its SLUG — the same
		// slug names a project in each org — so the answer must be the ADDRESSED org's project; in the
		// personal scope (community's answer for every org address) the slug names no project at all.
		// The dialog and drawer reads are addressed by ids: another org's project is a NOT_FOUND, never its rows.
		"environments.overview": {
			kind: "gated",
			reason: "addresses a project by slug: the addressed org's project, NOT_FOUND in the personal scope",
			input: { project: PROJECT_SLUG },
			enterprise: { x: "ok", y: "ok" },
			markers: (out, s) => ({
				x: field(out, "projectId") === s.projectX,
				y: field(out, "projectId") === s.projectY,
			}),
		},
		// LST-3 (#7485): the Environments TABLE and the promotions history, each a keyset page, each
		// addressing the project by slug exactly as `overview` does. The table's rows name the ADDRESSED
		// org's seeded environment; no promotion is seeded, so the history answers an empty page.
		"environments.page": {
			kind: "gated",
			reason: "addresses a project by slug: the addressed org's project, NOT_FOUND in the personal scope",
			input: { project: PROJECT_SLUG },
			enterprise: { x: "ok", y: "ok" },
			markers: (out, s) => {
				const rows = field(out, "rows");
				const has = (id: string) => Array.isArray(rows) && rows.some((row: unknown) => field(row, "id") === id);
				return { x: has(s.envX), y: has(s.envY) };
			},
		},
		"environments.promotions": {
			kind: "gated",
			reason: "addresses a project by slug: the addressed org's project, NOT_FOUND in the personal scope",
			input: { project: PROJECT_SLUG },
			enterprise: { x: "ok", y: "ok" },
		},
		"environments.byoAdmissionReport": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org), environmentId: envOf(s, org) }),
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		"environments.protectionRules": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org), environmentId: envOf(s, org) }),
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		"environments.promotionPreview": {
			kind: "by-id",
			input: (s, org) => ({
				projectId: projectOf(s, org),
				sourceId: envOf(s, org),
				targetId: envOf(s, org),
				includeRemovals: false,
			}),
			reveals: (out, s, org) => field(out, "sourceId") === envOf(s, org),
		},
	},
};
