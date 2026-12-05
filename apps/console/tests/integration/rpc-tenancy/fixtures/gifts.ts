// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `gifts.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.
//
// #6127's billing-and-usage world (the plans, periods, invoices and U's per-read `manage_billing`) is
// described once, above `billing.summary` in ./billing.ts.

import { type TenancyFeature, hostedOr } from "../kit";

/** The `gifts.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "gifts",
	fixtures: {
		"gifts.credits": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only), and hosted billing",
			input: undefined,
			enterprise: { x: hostedOr("ENTITLEMENT_REQUIRED"), y: "FORBIDDEN" },
		},
		"gifts.passAllowance": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only), and hosted billing",
			input: undefined,
			enterprise: { x: hostedOr("ENTITLEMENT_REQUIRED"), y: "FORBIDDEN" },
		},
		"gifts.passes": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only), and hosted billing",
			input: undefined,
			enterprise: { x: hostedOr("ENTITLEMENT_REQUIRED"), y: "FORBIDDEN" },
		},
	},
};
