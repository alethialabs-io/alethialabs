// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "../locales";
import bgAuth from "./bg/auth.json";
import bgBilling from "./bg/billing.json";
import bgBillingSettings from "./bg/billing-settings.json";
import bgCheckout from "./bg/checkout.json";
import bgCommon from "./bg/common.json";
import bgConnectors from "./bg/connectors.json";
import bgEnvironments from "./bg/environments.json";
import bgJobs from "./bg/jobs.json";
import bgOnboarding from "./bg/onboarding.json";
import bgPlans from "./bg/plans.json";
import bgRunners from "./bg/runners.json";
import enAuth from "./en/auth.json";
import enBilling from "./en/billing.json";
import enBillingSettings from "./en/billing-settings.json";
import enCheckout from "./en/checkout.json";
import enCommon from "./en/common.json";
import enConnectors from "./en/connectors.json";
import enEnvironments from "./en/environments.json";
import enJobs from "./en/jobs.json";
import enOnboarding from "./en/onboarding.json";
import enPlans from "./en/plans.json";
import enRunners from "./en/runners.json";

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
	auth: enAuth,
	onboarding: enOnboarding,
	checkout: enCheckout,
	plans: enPlans,
	billing: enBilling,
	billingSettings: enBillingSettings,
	connectors: enConnectors,
	environments: enEnvironments,
	jobs: enJobs,
	runners: enRunners,
};

export type Messages = typeof EN_MESSAGES;

/** Every language's catalogue. Bulgarian has the same shape; the parity test proves it. */
export const MESSAGES: Readonly<Record<Locale, Messages>> = {
	en: EN_MESSAGES,
	bg: {
		common: bgCommon,
		auth: bgAuth,
		onboarding: bgOnboarding,
		checkout: bgCheckout,
		plans: bgPlans,
		billing: bgBilling,
		billingSettings: bgBillingSettings,
		connectors: bgConnectors,
		environments: bgEnvironments,
		jobs: bgJobs,
		runners: bgRunners,
	},
};
