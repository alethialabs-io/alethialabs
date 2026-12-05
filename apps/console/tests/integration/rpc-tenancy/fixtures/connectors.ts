// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `connectors.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, boardListsIdentity } from "../kit";

/** The `connectors.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "connectors",
	fixtures: {
		// #6124: the connectors board lists the cloud accounts homed in the address's org — the ones it
		// shares, and the caller's own personal ones created there (never one homed in another org).
		// Each org's seeded identity is the marker.
		"connectors.board": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: boardListsIdentity(out, s.identityX), y: boardListsIdentity(out, s.identityY) }),
		},
	},
};
