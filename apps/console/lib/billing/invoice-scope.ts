// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one predicate every person-facing read of the Stripe-era `invoice` mirror is scoped by. Its own
// module, free of the mirror's side-effect imports (the фактура register), so the list builders in
// lib/queries can use it too.

import { and, eq, type SQL, sql } from "drizzle-orm";
import { invoice, organizationBilling } from "@/lib/db/schema";

/**
 * THE scope of an organization's Stripe-era invoices: mirrored for it AND billed to its own Stripe
 * customer (`organization_billing.stripe_customer_id`). The mirror attributes an invoice to an
 * organization from the subscription's `organization_id` metadata; a Stripe account shared by more than
 * one deployment (every branch environment on the test account) delivers other deployments' invoices
 * under the same metadata, and none of those is this organization's customer. An organization with no
 * Stripe customer has no Stripe-era invoice. Every read of the table for a person goes through this.
 */
export function ownInvoiceScope(orgId: string): SQL | undefined {
	// A subquery in SQL rather than a second `db.select()`: every column in it is organization_billing's
	// or, outside it, the invoice table's, so each resolves unambiguously however drizzle qualifies it.
	return and(
		eq(invoice.organizationId, orgId),
		sql`${invoice.stripeCustomerId} in (select ${organizationBilling.stripeCustomerId} from ${organizationBilling} where ${organizationBilling.organizationId} = ${orgId})`,
	);
}
