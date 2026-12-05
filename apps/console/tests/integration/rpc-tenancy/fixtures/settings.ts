// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `settings.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, PROJECT_SLUG, projectOf, stringField } from "../kit";

/** The `settings.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "settings",
	fixtures: {
		// Settings › General "Where the design lives" (#6937): names the project it answered for.
		"settings.designSource": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org) }),
			reveals: (out, s, org) => field(field(out, "management"), "project_id") === projectOf(s, org),
		},
		// General settings (#6128).
		"settings.org": {
			// The org's own row: its slug is the marker (seeded as `it-6113-<first 8 of its id>`). The
			// personal scope — community's answer for every org address — is `{ scope: "personal" }`.
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => {
				const settings: unknown =
					typeof out === "object" && out !== null && "settings" in out ? out.settings : undefined;
				const slug = stringField(settings, "slug");
				return { x: slug === `it-6113-${s.orgX.slice(0, 8)}`, y: slug === `it-6113-${s.orgY.slice(0, 8)}` };
			},
		},
		"settings.preview": {
			// Same slug in each org; the answer names the ADDRESSED org's project. `null` in community.
			kind: "org-scoped",
			input: { project: PROJECT_SLUG },
			markers: (out, s) => ({
				x: stringField(out, "projectId") === s.projectX,
				y: stringField(out, "projectId") === s.projectY,
			}),
		},
		"settings.project": {
			// The same slug names a project in each org; the answer must be the ADDRESSED org's project.
			// `null` (no such project here) is community's answer: the personal scope holds neither.
			kind: "org-scoped",
			input: { project: PROJECT_SLUG },
			markers: (out, s) => ({
				x: stringField(out, "id") === s.projectX,
				y: stringField(out, "id") === s.projectY,
			}),
		},
	},
};
