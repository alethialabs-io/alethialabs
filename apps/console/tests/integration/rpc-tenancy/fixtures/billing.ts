// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `billing.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, hasElement, hostedOr } from "../kit";

/** The `billing.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "billing",
	fixtures: {
		// ── #6127: billing and usage. The seeded world (see `beforeAll`):
		//   · both orgs are on Team (#6118's seed); X has AI cap 1111 credits and a paid period from
		//     2020-01-15, Y cap 2222 and one from 2020-06-07 — DISTINCT starts, both still running, so a
		//     period read from the wrong org (or from the clock) shows in the output;
		//   · for the billing-admin reads ONLY, U holds `manage_billing` in X (owner there, for those
		//     calls; viewer in Y), so they ANSWER at X and refuse at Y — not refused in every cell;
		//   · one invoice per org (IT-6127-X / IT-6127-Y); X has two projects (#6114's and #6127's), Y one.
		// `enterprise` pins each gated read's outcome per address in the enterprise edition (the
		// multi-tenant one), so a gated fixture cannot pass by refusing everywhere. The hosted-only reads
		// answer ENTITLEMENT_REQUIRED where Stripe is not configured (CI) — past the permission check,
		// which is the point — and FORBIDDEN at Y. ─────────────────────────────────────────────────────
		"billing.summary": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: field(out, "memberCount") === 3, y: field(out, "memberCount") === 2 }),
		},
		"billing.paymentMethods": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only), and hosted billing",
			input: undefined,
			enterprise: { x: hostedOr("ENTITLEMENT_REQUIRED"), y: "FORBIDDEN" },
		},
		"billing.invoices": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only)",
			input: {},
			enterprise: { x: "ok", y: "FORBIDDEN" },
			// A keyset page since #7493: the seeded invoices are among its `rows`.
			markers: (out) => ({
				x: hasElement(field(out, "rows"), "number", "IT-6127-X"),
				y: hasElement(field(out, "rows"), "number", "IT-6127-Y"),
			}),
		},
		"billing.transactions": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only), and hosted billing",
			input: undefined,
			enterprise: { x: hostedOr("ENTITLEMENT_REQUIRED"), y: "FORBIDDEN" },
		},
		"billing.planHistory": {
			kind: "gated",
			billingAdminInX: true,
			reason: "manage_billing (U holds it in X only), and hosted billing",
			input: undefined,
			enterprise: { x: hostedOr("ENTITLEMENT_REQUIRED"), y: "FORBIDDEN" },
		},
		"billing.liveAiPrices": {
			kind: "not-org-scoped",
			reason: "the AI tiers' price list is the same for every org",
			input: undefined,
		},
		"billing.salesOpen": {
			kind: "not-org-scoped",
			reason: "whether Pro is on sale anywhere is a property of the product, the same for every org",
			input: undefined,
		},
		"billing.enterprise": {
			kind: "org-scoped",
			input: undefined,
			// The organization the contact-sales form is for: the address's, by name (the seeded name is its slug).
			markers: (out, s) => ({
				x: field(out, "orgName") === `it-6113-${s.orgX.slice(0, 8)}`,
				y: field(out, "orgName") === `it-6113-${s.orgY.slice(0, 8)}`,
			}),
		},
	},
};
