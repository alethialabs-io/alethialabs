// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The agent scopes each of a person's OAuth consents still has a live grant for: what the
// authorization server may answer from without showing the consent screen again
// (lib/auth/agent-consent-alignment.ts). A consent with no live grant (never granted, or
// disconnected) is absent from the answer.
//
// Read on the service connection: it runs inside Better Auth's authorize step, before any actor
// exists, and the predicate is the consent ids Better Auth itself holds for the signed-in person.

import { and, inArray, isNull } from "drizzle-orm";
import type { AgentScope } from "@/lib/approvals/types";
import { getServiceDb } from "@/lib/db";
import { agentOauthGrants } from "@/lib/db/schema";

/** The live grant's agent scopes for each of `consentIds` that has one. */
export async function liveGrantScopesByConsent(consentIds: readonly string[]): Promise<Map<string, AgentScope[]>> {
	const out = new Map<string, AgentScope[]>();
	if (consentIds.length === 0) return out;
	const rows = await getServiceDb()
		.select({ consent_id: agentOauthGrants.consent_id, scopes: agentOauthGrants.scopes })
		.from(agentOauthGrants)
		.where(and(inArray(agentOauthGrants.consent_id, [...consentIds]), isNull(agentOauthGrants.revoked_at)));
	for (const row of rows) out.set(row.consent_id, row.scopes);
	return out;
}
