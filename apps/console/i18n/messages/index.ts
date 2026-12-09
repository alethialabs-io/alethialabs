// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "../locales";
import bgAlerts from "./bg/alerts.json";
import bgApprovals from "./bg/approvals.json";
import bgAuth from "./bg/auth.json";
import bgBilling from "./bg/billing.json";
import bgBillingSettings from "./bg/billing-settings.json";
import bgCheckout from "./bg/checkout.json";
import bgCommon from "./bg/common.json";
import bgEvidence from "./bg/evidence.json";
import bgOnboarding from "./bg/onboarding.json";
import bgOverview from "./bg/overview.json";
import bgPlans from "./bg/plans.json";
import enAlerts from "./en/alerts.json";
import enApprovals from "./en/approvals.json";
import enAuth from "./en/auth.json";
import enBilling from "./en/billing.json";
import enBillingSettings from "./en/billing-settings.json";
import enCheckout from "./en/checkout.json";
import enCommon from "./en/common.json";
import enEvidence from "./en/evidence.json";
import enOnboarding from "./en/onboarding.json";
import enOverview from "./en/overview.json";
import enPlans from "./en/plans.json";

/**
 * The English catalogue, one namespace per file. It is the SOURCE: the message types
 * (`i18n/next-intl.d.ts`) are derived from it, so a key used in code that English lacks fails
 * type-checking, and `tests/i18n/catalogue-parity.test.ts` fails when another language lacks a key
 * English has, or carries a key English does not, or drops or invents a `{placeholder}`.
 *
 * One file per namespace rather than one file per language, so two changes to different screens
 * never edit the same JSON object.
 */
export const EN_MESSAGES = {
	common: enCommon,
	alerts: enAlerts,
	approvals: enApprovals,
	evidence: enEvidence,
	overview: enOverview,
	auth: enAuth,
	onboarding: enOnboarding,
	checkout: enCheckout,
	plans: enPlans,
	billing: enBilling,
	billingSettings: enBillingSettings,
};

export type Messages = typeof EN_MESSAGES;

/** Every language's catalogue. Bulgarian has the same shape; the parity test proves it. */
export const MESSAGES: Readonly<Record<Locale, Messages>> = {
	en: EN_MESSAGES,
	bg: {
		common: bgCommon,
		alerts: bgAlerts,
		approvals: bgApprovals,
		evidence: bgEvidence,
		overview: bgOverview,
		auth: bgAuth,
		onboarding: bgOnboarding,
		checkout: bgCheckout,
		plans: bgPlans,
		billing: bgBilling,
		billingSettings: bgBillingSettings,
	},
};
