// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "../locales";
import bgAccess from "./bg/access.json";
import bgAccount from "./bg/account.json";
import bgAgent from "./bg/agent.json";
import bgAlerts from "./bg/alerts.json";
import bgApprovals from "./bg/approvals.json";
import bgAuditStreamCopy from "./bg/audit-stream-copy.json";
import bgAuth from "./bg/auth.json";
import bgBillingSettings from "./bg/billing-settings.json";
import bgBilling from "./bg/billing.json";
import bgCheckout from "./bg/checkout.json";
import bgClassification from "./bg/classification.json";
import bgCli from "./bg/cli.json";
import bgCommon from "./bg/common.json";
import bgConnectors from "./bg/connectors.json";
import bgDesign from "./bg/design.json";
import bgEnvironments from "./bg/environments.json";
import bgEvidence from "./bg/evidence.json";
import bgGifts from "./bg/gifts.json";
import bgGroupMappingCopy from "./bg/group-mapping-copy.json";
import bgInvites from "./bg/invites.json";
import bgJobs from "./bg/jobs.json";
import bgOnboarding from "./bg/onboarding.json";
import bgOverview from "./bg/overview.json";
import bgPlans from "./bg/plans.json";
import bgProjects from "./bg/projects.json";
import bgRouteError from "./bg/route-error.json";
import bgRunners from "./bg/runners.json";
import bgScimCopy from "./bg/scim-copy.json";
import bgSettings from "./bg/settings.json";
import bgShell from "./bg/shell.json";
import bgSignInCopy from "./bg/sign-in-copy.json";
import bgSsoPolicyCopy from "./bg/sso-policy-copy.json";
import bgSupport from "./bg/support.json";
import enAccess from "./en/access.json";
import enAccount from "./en/account.json";
import enAgent from "./en/agent.json";
import enAlerts from "./en/alerts.json";
import enApprovals from "./en/approvals.json";
import enAuditStreamCopy from "./en/audit-stream-copy.json";
import enAuth from "./en/auth.json";
import enBillingSettings from "./en/billing-settings.json";
import enBilling from "./en/billing.json";
import enCheckout from "./en/checkout.json";
import enClassification from "./en/classification.json";
import enCli from "./en/cli.json";
import enCommon from "./en/common.json";
import enConnectors from "./en/connectors.json";
import enDesign from "./en/design.json";
import enEnvironments from "./en/environments.json";
import enEvidence from "./en/evidence.json";
import enGifts from "./en/gifts.json";
import enGroupMappingCopy from "./en/group-mapping-copy.json";
import enInvites from "./en/invites.json";
import enJobs from "./en/jobs.json";
import enOnboarding from "./en/onboarding.json";
import enOverview from "./en/overview.json";
import enPlans from "./en/plans.json";
import enProjects from "./en/projects.json";
import enRouteError from "./en/route-error.json";
import enRunners from "./en/runners.json";
import enScimCopy from "./en/scim-copy.json";
import enSettings from "./en/settings.json";
import enShell from "./en/shell.json";
import enSignInCopy from "./en/sign-in-copy.json";
import enSsoPolicyCopy from "./en/sso-policy-copy.json";
import enSupport from "./en/support.json";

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
	agent: enAgent,
	common: enCommon,
	design: enDesign,
	alerts: enAlerts,
	approvals: enApprovals,
	evidence: enEvidence,
	overview: enOverview,
	access: enAccess,
	auditStreamCopy: enAuditStreamCopy,
	groupMappingCopy: enGroupMappingCopy,
	scimCopy: enScimCopy,
	signInCopy: enSignInCopy,
	ssoPolicyCopy: enSsoPolicyCopy,
	account: enAccount,
	auth: enAuth,
	onboarding: enOnboarding,
	checkout: enCheckout,
	classification: enClassification,
	plans: enPlans,
	projects: enProjects,
	billing: enBilling,
	billingSettings: enBillingSettings,
	support: enSupport,
	cli: enCli,
	invites: enInvites,
	routeError: enRouteError,
	shell: enShell,
	settings: enSettings,
	gifts: enGifts,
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
		agent: bgAgent,
		common: bgCommon,
		design: bgDesign,
		alerts: bgAlerts,
		approvals: bgApprovals,
		evidence: bgEvidence,
		overview: bgOverview,
		access: bgAccess,
		auditStreamCopy: bgAuditStreamCopy,
		groupMappingCopy: bgGroupMappingCopy,
		scimCopy: bgScimCopy,
		signInCopy: bgSignInCopy,
		ssoPolicyCopy: bgSsoPolicyCopy,
		account: bgAccount,
		auth: bgAuth,
		onboarding: bgOnboarding,
		checkout: bgCheckout,
		classification: bgClassification,
		plans: bgPlans,
		projects: bgProjects,
		billing: bgBilling,
		billingSettings: bgBillingSettings,
		support: bgSupport,
		cli: bgCli,
		invites: bgInvites,
		routeError: bgRouteError,
		shell: bgShell,
		settings: bgSettings,
		gifts: bgGifts,
		connectors: bgConnectors,
		environments: bgEnvironments,
		jobs: bgJobs,
		runners: bgRunners,
	},
};
