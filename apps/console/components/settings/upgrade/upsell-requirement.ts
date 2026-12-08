// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a gated feature's upsell says it requires, decided once from the instance edition the shell
// was given (EDN-E4, #6939; artboards C1–C6 and decision Q6 of the 2026-12-06 sign-off).
//
//   hosted service      "Available on the {plan} plan." — unchanged: Pro buys in place, Enterprise
//   (sells plans)       talks to sales. Any instance with a billing provider is treated the same
//                       (`offersPlanPurchase`), which is how the e2e legs exercise the purchase.
//   self-managed        "Requires an Enterprise license." A self-managed instance has no Pro plan and
//                       no Stripe: every gated feature, Pro or Enterprise, is unlocked by the instance
//                       license, so nothing offers a hosted upgrade there.
//   self-managed, licensed, and the feature still locked
//                       "Not included in this instance's license." (C3): the license names its
//                       entitlements and this is not one. Never "upgrade".
//
// An edition that is not known (`null`, outside the shell) is treated as self-managed: a hosted
// purchase is never offered on a guess.
//
// The exported type names the two modes by who they are for; the decision is `offersPlanPurchase`.

import { planMeta } from "@repo/plan-catalog";
import { offersPlanPurchase, type ShellEdition } from "@/components/shell/shell-edition";
import { LICENSE } from "@/components/settings/license/license-copy";
import type { FeatureUpsellMeta } from "./feature-catalog";

/** How an upsell reads and what it offers on this instance. */
export type UpsellMode =
	/** The hosted service: buy Pro in place, or talk to sales about Enterprise. */
	| { kind: "hosted"; requirement: string }
	/** A self-managed instance: point at the License page, never at a hosted purchase. */
	| { kind: "self-managed"; requirement: string };

/** The upsell's mode for a feature on this instance. */
export function upsellModeOf(meta: FeatureUpsellMeta, edition: ShellEdition | null): UpsellMode {
	if (offersPlanPurchase(edition)) {
		return { kind: "hosted", requirement: `Available on the ${planMeta(meta.requiredPlan).name} plan.` };
	}
	// `enterprise` is a self-managed instance under a license that grants: the feature is locked
	// because that license does not name it.
	const licensed = edition?.offering === "enterprise";
	return { kind: "self-managed", requirement: licensed ? LICENSE.notInLicense : LICENSE.requiresLicense };
}
