// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `usage.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.
//
// #6127's billing-and-usage world (the plans, periods, invoices and U's per-read `manage_billing`) is
// described once, above `billing.summary` in ./billing.ts.

import { type TenancyFeature, field, USAGE_PROJECT_X, X_PERIOD, Y_PERIOD } from "../kit";

/** The `usage.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "usage",
	fixtures: {
		"usage.org": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({
				x: field(out, "periodStart") === X_PERIOD.start.toISOString(),
				y: field(out, "periodStart") === Y_PERIOD.start.toISOString(),
			}),
		},
		"usage.resources": {
			kind: "gated",
			reason: "refuses the personal scope, which is community's answer for every org address",
			input: undefined,
			enterprise: { x: "ok", y: "ok" },
			markers: (out) => ({ x: field(out, "projects") === 2, y: field(out, "projects") === 1 }),
		},
		"usage.overTime": {
			kind: "gated",
			reason: "refuses the personal scope, which is community's answer for every org address",
			input: { range: { preset: "12mo" } },
			enterprise: { x: "ok", y: "ok" },
		},
		"usage.ai": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({
				x: field(out, "orgWeeklyCapCredits") === 1111,
				y: field(out, "orgWeeklyCapCredits") === 2222,
			}),
		},
		"usage.project": {
			kind: "gated",
			reason: "addresses X's project: answered at X, NOT_FOUND at Y and in the personal scope",
			input: { projectId: USAGE_PROJECT_X },
			enterprise: { x: "ok", y: "NOT_FOUND" },
			// Answered at X with X's PAID period — the project meter's window is its org's.
			markers: (out) => ({ x: field(out, "periodStart") === X_PERIOD.start.toISOString(), y: false }),
		},
		"usage.projectResources": {
			kind: "gated",
			reason: "addresses X's project: answered at X, NOT_FOUND at Y and in the personal scope",
			input: { projectId: USAGE_PROJECT_X },
			enterprise: { x: "ok", y: "NOT_FOUND" },
		},
		"usage.projectAi": {
			kind: "gated",
			reason: "addresses X's project: answered at X, NOT_FOUND at Y and in the personal scope",
			input: { projectId: USAGE_PROJECT_X },
			enterprise: { x: "ok", y: "NOT_FOUND" },
			markers: (out) => ({ x: field(out, "periodStart") === X_PERIOD.start.toISOString(), y: false }),
		},
		"usage.projectOverTime": {
			kind: "gated",
			reason: "addresses X's project: answered at X, NOT_FOUND at Y and in the personal scope",
			input: { projectId: USAGE_PROJECT_X, range: { preset: "12mo" } },
			enterprise: { x: "ok", y: "NOT_FOUND" },
		},
	},
};
