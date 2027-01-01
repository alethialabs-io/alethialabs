// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether an organization governs who enters it with SSO or SCIM: the question the MCP route asks
// before it lists the twenty access tools by default (A-20, Z-11; lib/ai/mcp/surface.ts
// `inDefaultList`). An organization with neither has nothing for them to read, and listing them would
// push its default list past thirty tools, the size past which clients start to pick worse.
//
// It decides what is LISTED, never what is allowed: each access tool still checks the caller's scope
// and the organization's permissions when called, and `?features=access` lists them for any
// organization.
//
// Both tables are read with the service role, as the console's own SCIM page does
// (lib/rpc/procedures/scim.ts): `scim_managed_connection` is service-role only. Only existence is
// read, and only for the caller's own organization.

import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { scimManagedConnection, ssoProvider } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/**
 * True when organization `orgId` has an SSO provider, or a SCIM connection that is not decommissioned.
 * A read that fails answers false, the shorter list: what is listed grants nothing, and a request is
 * not refused because a listing hint could not be read.
 */
export async function governsIdentity(orgId: string): Promise<boolean> {
	try {
		return await readGovernance(orgId);
	} catch (err) {
		log.warn("mcp: could not read whether the organization uses SSO or SCIM; listing the default tools", {
			error: err instanceof Error ? err.name : "unknown",
		});
		return false;
	}
}

/** {@link governsIdentity}'s two reads. */
async function readGovernance(orgId: string): Promise<boolean> {
	const db = getServiceDb();
	const [sso] = await db.select({ id: ssoProvider.id }).from(ssoProvider).where(eq(ssoProvider.organizationId, orgId)).limit(1);
	if (sso) return true;
	const [scim] = await db
		.select({ id: scimManagedConnection.id })
		.from(scimManagedConnection)
		.where(and(eq(scimManagedConnection.provisioningDomainId, orgId), ne(scimManagedConnection.status, "decommissioned")))
		.limit(1);
	return scim !== undefined;
}
