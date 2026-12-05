// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `sso.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, hasElement } from "../kit";

/** The `sso.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "sso",
	fixtures: {
		// #6129 part 2: SSO, classification and the Activity log. U (a viewer) holds `member:view`,
		// `org:view` and `activity:view_activity` in both orgs, and neither `member:manage_members` nor
		// `org:edit` nor `activity:export_activity`.
		"sso.bootstrap": {
			// The bootstrap names the org it answers for: registration targets THAT org, never the session's.
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: field(out, "orgId") === s.orgX, y: field(out, "orgId") === s.orgY }),
		},
		"sso.providers": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasElement(out, "id", s.ssoX), y: hasElement(out, "id", s.ssoY) }),
		},
	},
};
