// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `agents.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, connectedHas, policyTtl } from "../kit";

/** The `agents.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "agents",
	fixtures: {
		// The org's agent policy: X keeps requests open 15 minutes, Y 240.
		"agents.policy": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: policyTtl(out) === 15, y: policyTtl(out) === 240 }),
		},
		"agents.serviceTokens": {
			kind: "gated",
			reason: "org:manage_tokens, which U (a viewer in both orgs) does not hold",
			input: {},
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
		"agents.tokenEnvironments": {
			kind: "gated",
			reason: "org:manage_tokens, which U (a viewer in both orgs) does not hold",
			input: {},
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
		// The caller's own connected agents in the addressed org: U holds one grant in each.
		"agents.connected": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: connectedHas(out, s.grantX), y: connectedHas(out, s.grantY) }),
		},
	},
};
