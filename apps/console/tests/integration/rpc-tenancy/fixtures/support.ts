// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `support.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, caseOf, hasRow, isCase } from "../kit";

/** The `support.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "support",
	fixtures: {
		// The support pages' reads (#6130). The list is the caller's cases IN the addressed org; the case
		// read is addressed by id, and only the addressed org's case is revealed.
		"support.cases": {
			kind: "org-scoped",
			input: { bucket: "all" },
			markers: (out, s) => ({ x: hasRow(out, s.caseX), y: hasRow(out, s.caseY) }),
		},
		"support.case": {
			kind: "by-id",
			input: (s, org) => ({ id: caseOf(s, org) }),
			reveals: (out, s, org) => isCase(out, caseOf(s, org)),
		},
	},
};
