// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `runners.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, hasElement, hasItem, hasRow } from "../kit";

/** The `runners.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "runners",
	fixtures: {
		// #6123. Runner reads take no runner id — each is the actor's whole visible set — so the markers
		// are each org's seeded runner in that set: another org's runner is not there to be asked for.
		"runners.list": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasItem(out, "runners", s.runnerX), y: hasItem(out, "runners", s.runnerY) }),
		},
		"runners.page": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.runnerX), y: hasRow(out, s.runnerY) }),
		},
		"runners.fleet": {
			kind: "not-org-scoped",
			reason: "warm pools are platform rows with no org (self-managed only); the answer is the deployment's fleet",
			input: undefined,
		},
		"runners.fleetEconomics": {
			// The pools' month-to-date cost: pools and their usage sessions are platform rows with no org,
			// so a manager on any org of a self-managed deployment reads the same figures, and everyone else
			// (and every caller on hosted) reads null. With the clock frozen, both answers are deterministic.
			kind: "not-org-scoped",
			reason: "warm-pool economics are computed over platform rows with no org; the answer is the deployment's, or null for a non-manager",
			input: undefined,
		},
		"runners.releaseNotes": {
			kind: "not-org-scoped",
			reason: "runner releases are global; every org reads the same changelog",
			input: { version: "0.0.0-it-6123-none" },
		},
		// #7110: the Add-runner sheet's cloud accounts — the ADDRESSED org's verified AWS accounts. Each
		// org's seeded (verified, org-scoped, W-authored) identity is the marker.
		"runners.deployableAccounts": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasElement(out, "id", s.identityX), y: hasElement(out, "id", s.identityY) }),
		},
	},
};
