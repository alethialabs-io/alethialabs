// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The scope of an organization's Stripe-era invoices (lib/billing/invoice-scope.ts): its own rows AND
// its own Stripe customer's. Page look 1 Jan showed three paid invoices on an organization that were
// billed to other customers — another deployment's, delivered by a Stripe account they share under the
// same `organization_id` metadata. Rendered to SQL, because the subquery's columns are the point.

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { ownInvoiceScope } from "@/lib/billing/invoice-scope";

// The column names as the console's db renders them (lib/db: `casing: "snake_case"`).
const dialect = new PgDialect({ casing: "snake_case" });

/** The predicate as Postgres receives it: its text and its parameters. */
function rendered(orgId: string): { sql: string; params: unknown[] } {
	const predicate = ownInvoiceScope(orgId);
	if (!predicate) throw new Error("the scope rendered nothing");
	return dialect.sqlToQuery(predicate);
}

describe("ownInvoiceScope", () => {
	it("keeps only the organization's rows billed to the organization's own Stripe customer", () => {
		const q = rendered("org-1");
		expect(q.sql).toMatch(/"invoice"\."organization_id" = \$1/);
		// The invoice's customer must be the one organization_billing holds for the SAME organization.
		expect(q.sql).toMatch(
			/"invoice"\."stripe_customer_id" in \(select "organization_billing"\."stripe_customer_id" from "organization_billing" where "organization_billing"\."organization_id" = \$2\)/,
		);
		expect(q.params).toEqual(["org-1", "org-1"]);
	});
});
