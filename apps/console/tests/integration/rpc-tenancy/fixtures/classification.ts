// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `classification.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, dimensionOf, field, hasElement, hasRow, nonEmpty, projectOf, valueOf } from "../kit";

/** The `classification.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "classification",
	fixtures: {
		"classification.dimensions": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasElement(out, "id", s.dimensionX), y: hasElement(out, "id", s.dimensionY) }),
		},
		"classification.dimensionsPage": {
			kind: "org-scoped",
			input: {},
			// Settings · Classification's rail, a keyset page: the seeded dimensions are among its `rows`.
			markers: (out, s) => ({ x: hasRow(out, s.dimensionX), y: hasRow(out, s.dimensionY) }),
		},
		"classification.canEdit": {
			kind: "not-org-scoped",
			reason: "U is a viewer in both orgs, so `org:edit` is refused at either address",
			input: undefined,
		},
		"classification.assignments": {
			// Addressed by a resource: the chips on each org's project. The #6281 project check still runs.
			kind: "by-id",
			input: (s, org) => ({ kind: "project", resourceId: projectOf(s, org) }),
			reveals: (out, s, org) => hasElement(out, "value_id", valueOf(s, org)),
		},
		"classification.assignmentsForKind": {
			kind: "by-id",
			input: (s, org) => ({ kind: "project", resourceIds: [projectOf(s, org)] }),
			reveals: (out, s, org) => nonEmpty(field(out, projectOf(s, org))),
		},
		"classification.valueBreakdown": {
			kind: "by-id",
			input: (s, org) => ({ valueId: valueOf(s, org) }),
			reveals: (out) => nonEmpty(out),
		},
		"classification.dimensionBreakdown": {
			kind: "by-id",
			input: (s, org) => ({ dimensionId: dimensionOf(s, org) }),
			reveals: (out) => nonEmpty(out),
		},
	},
};
