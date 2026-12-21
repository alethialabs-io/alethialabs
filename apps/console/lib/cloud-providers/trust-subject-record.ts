// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { type SQL, sql } from "drizzle-orm";
import { cloudIdentities } from "@/lib/db/schema";
import { cloudNeedsPublicIssuer } from "@/lib/oidc/keyless-readiness";
import { workloadSubjectFor } from "@/lib/oidc/assertion-source";

/**
 * The `credentials` update that records which workload subject a keyless connection's trust just
 * verified with (`credentials.trust_subject`, read by `needsTrustUpgrade`). Merged into the stored
 * JSONB in SQL, so it touches that one key and nothing a concurrent save wrote. Undefined for a cloud
 * that does not federate, or a connection with no organization — then nothing is recorded.
 */
export function recordTrustSubject(identity: { provider: string; org_id: string | null }): SQL | undefined {
	if (!cloudNeedsPublicIssuer(identity.provider)) return undefined;
	let subject: string;
	try {
		subject = workloadSubjectFor(identity.org_id);
	} catch {
		return undefined;
	}
	return sql`${cloudIdentities.credentials} || jsonb_build_object('trust_subject', ${subject}::text)`;
}
