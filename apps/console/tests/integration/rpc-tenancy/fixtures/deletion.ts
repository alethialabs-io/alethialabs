// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `deletion.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, projectOf } from "../kit";

/** The `deletion.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "deletion",
	fixtures: {
		"deletion.blockers": {
			// What blocks deleting a project (#6927): bound to the addressed org before the PDP, so a foreign
			// project is refused; the answer names the project it is about.
			kind: "by-id",
			input: (s, org) => ({ kind: "project", projectId: projectOf(s, org) }),
			reveals: (out, s, org) => field(out, "subjectId") === projectOf(s, org),
		},
	},
};
