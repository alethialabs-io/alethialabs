// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { PlatformCollectionMethod } from "./enums";

/** The typed shape of `platform_audit.input` — what the operator asked for, verbatim. */
export interface PlatformAuditInput {
	plan?: string;
	seats?: number | null;
	termMonths?: number | null;
	collectionMethod?: PlatformCollectionMethod;
	amountCents?: number | null;
	currency?: string;
	contractRef?: string | null;
	invoiceRef?: string | null;
	ownerEmail?: string | null;
	orgName?: string | null;
	slug?: string | null;
	stripeCustomerId?: string | null;
	stripeSubscriptionId?: string | null;
	/** The Paddle customer id an operator linked to the org (link_paddle_customer). */
	paddleCustomerId?: string | null;
	/** The value it replaced, when the operator confirmed replacing one. */
	replacedPaddleCustomerId?: string | null;
	/** The test-organization flag an operator set or cleared (set_test_org / clear_test_org). */
	isTestOrg?: boolean;
	/** The AI tier a test-organization switch set (switch_test_org). */
	aiTier?: string;
	/** The usage preset a test-organization switch applied: fresh | near | over. */
	usagePreset?: string;
	/** The Enterprise activation an act was on (the console's enterprise_activation id). */
	activationId?: string;
	/** contract | pilot. */
	activationKind?: string;
	/** The term an Enterprise act set or moved, ISO 8601. */
	termStart?: string | null;
	termEnd?: string | null;
	/** Days a pilot was extended by. */
	byDays?: number;
	/** The provider and subscription an Enterprise contract's start ended (the Pro handover). */
	provider?: string;
	subscriptionId?: string;
	/** The entitlements-ledger feature an act was on (entitlement_switch_off, entitlement_grant_revoke). */
	featureKey?: string;
	/** abuse | security: the incident a staff switch-off was made in. */
	incident?: string;
	/** The entitlements-ledger grant an act was on. */
	grantId?: string;
}
