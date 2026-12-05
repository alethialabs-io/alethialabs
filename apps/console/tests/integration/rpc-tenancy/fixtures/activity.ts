// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `activity.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, logsResource } from "../kit";

/** The `activity.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "activity",
	fixtures: {
		"activity.page": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: logsResource(out, s.activityX), y: logsResource(out, s.activityY) }),
		},
		"activity.permissions": {
			kind: "not-org-scoped",
			reason: "U is a viewer in both orgs and both are on the same live plan, so the decisions and the export entitlement are identical",
			input: undefined,
		},
	},
};
