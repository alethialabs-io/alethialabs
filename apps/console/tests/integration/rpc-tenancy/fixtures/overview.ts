// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `overview.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, hasItem, hasRow, numberField } from "../kit";

/** The `overview.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "overview",
	fixtures: {
		// #6118. The seat count IS the org's marker: X has three members (U, V, W), Y has two (U, W).
		// The personal scope (community) has none, so it answers 0 — neither marker.
		"overview.usage": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: numberField(out, "memberCount") === 3, y: numberField(out, "memberCount") === 2 }),
		},
		"overview.alerts": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasItem(out, "deliveries", s.deliveryX), y: hasItem(out, "deliveries", s.deliveryY) }),
		},
		// #6817, LST-4 #7486. The project grid's first keyset page holds the ADDRESSED org's projects,
		// for the pristine address.
		"overview.projects.page": {
			kind: "org-scoped",
			input: { q: "", clouds: [], repos: [], sort: "activity" },
			markers: (out, s) => ({ x: hasRow(out, s.projectX), y: hasRow(out, s.projectY) }),
		},
		// Its summary carries no seeded row to mark — each org holds one project on the same cloud and U
		// has the same role in both — so the claim is the gated one: neither address refuses it.
		"overview.projects.summary": {
			kind: "gated",
			reason: "the addressed org's project count, connected clouds and U's create decision; both orgs seed the same shape",
			input: undefined,
			enterprise: { x: "ok", y: "ok" },
		},
	},
};
