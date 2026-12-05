// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `signInPolicy.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field } from "../kit";

/** The `signInPolicy.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "signInPolicy",
	fixtures: {
		// EDN-E9: the second-factor and session policy names the org it answers for, as the SSO bootstrap
		// does; a change the page makes targets THAT org.
		"signInPolicy.policy": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: field(out, "organizationId") === s.orgX, y: field(out, "organizationId") === s.orgY }),
		},
	},
};
