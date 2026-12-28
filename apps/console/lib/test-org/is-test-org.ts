// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one cheap question about the test-organization flag (#7985): is this organization flagged?
// A row in `test_organization` IS the flag (lib/db/schema/test-org.ts). The table is unreadable to
// the app role, so it is read on the service connection, by primary key, and nothing else is read.

import "server-only";
import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { testOrganization } from "@/lib/db/schema";

/** True when staff have flagged the organization as a test organization. */
export async function isTestOrganization(orgId: string): Promise<boolean> {
	const rows = await getServiceDb()
		.select({ id: testOrganization.organizationId })
		.from(testOrganization)
		.where(eq(testOrganization.organizationId, orgId))
		.limit(1);
	return rows.length > 0;
}
