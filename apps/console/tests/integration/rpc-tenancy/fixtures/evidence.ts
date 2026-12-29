// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `evidence.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, envOf, field, hasRow, listsEnvironment, numberField } from "../kit";

/** The `evidence.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "evidence",
	fixtures: {
		// The Evidence page's read (#6126): every environment of the ADDRESSED org's projects.
		"evidence.page": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: listsEnvironment(out, s.envX), y: listsEnvironment(out, s.envY) }),
		},
		// The Evidence page's recorded-waivers list (#7488): the ADDRESSED org's waivers, keyset-paged.
		// Each org's seeded job carries an org-level override (no project, no environment), so it is a
		// waiver every member of that org may see — and the marker of whose log answered.
		"evidence.waivers": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.jobX), y: hasRow(out, s.jobY) }),
		},
		// One environment's vulnerability findings (S11), addressed by the environment's id. A visible
		// environment with no scan answers `scanned: false` with its id, so the answer is the marker.
		"evidence.findings": {
			kind: "by-id",
			input: (s, org) => ({ environmentId: envOf(s, org) }),
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		// One environment's earlier applies (S8), addressed by the environment. No seeded environment has
		// a signed apply, so every answer is an empty walk and carries no marker of whose org it is; the
		// claim is the outcome — the address, not the session, decides it. The visibility rule itself is
		// driven with real applies in tests/integration/evidence-query.test.ts.
		"evidence.history": {
			kind: "gated",
			reason: "no seeded environment has a signed apply, so the walk carries no org marker",
			input: { environmentId: "00000000-0000-4000-8000-000000000000" },
			enterprise: { x: "ok", y: "ok" },
		},
		// One environment's drift checks (S7): the same address and the same reveal.
		"evidence.driftChecks": {
			kind: "by-id",
			input: (s, org) => ({ environmentId: envOf(s, org) }),
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		// The as-of read (S9): the ADDRESSED org's environments as they stood at a date. Now reads now,
		// so each org's seeded environment is listed — and is the marker of whose org answered.
		"evidence.asOf": {
			kind: "org-scoped",
			input: { at: "2999-01-01T00:00:00.000Z" },
			markers: (out, s) => ({ x: listsEnvironment(out, s.envX), y: listsEnvironment(out, s.envY) }),
		},
		// The Exception window's read (S4): the org's limit and the environment's waiting renewal,
		// addressed by the environment. It names the environment only when the reader may see it.
		"evidence.exceptionContext": {
			kind: "by-id",
			input: (s, org) => ({ environmentId: envOf(s, org) }),
			reveals: (out, s, org) => field(out, "environmentId") === envOf(s, org),
		},
		// The settings card's read of the org's exception limit (S4): X allows 48 hours, Y 720.
		"evidence.exceptionPolicy": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: numberField(out, "maxHours") === 48, y: numberField(out, "maxHours") === 720 }),
		},
	},
};
