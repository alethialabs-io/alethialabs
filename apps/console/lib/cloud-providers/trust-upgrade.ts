// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connections whose trust predates the per-organization connector subject (#9659).
//
// A keyless connection (AWS, GCP, Azure, Alibaba Cloud) set up before the connector subject named
// its organization has a trust that names the earlier shared subject, which the issuer no longer
// mints. It cannot verify until its setup is re-run once. This module decides, from structure and
// not from an error string, which connections are in that state:
//
//   * a federated cloud;
//   * created before the per-organization subject reached production;
//   * and never verified since under its organization's subject — a successful verify records the
//     subject it used in `credentials.trust_subject` (connections.ts and the health sweep).
//
// Such a connection that fails is told one plain sentence and offered "Re-run setup". Any other
// failure keeps the cloud's own message.

import type { CloudCredentials } from "@/types/jsonb.types";
import { cloudNeedsPublicIssuer } from "@/lib/oidc/keyless-readiness";

/**
 * When the per-organization connector subject reached production (the deploy of promotion #9729,
 * which carried #9659). A connection created after it was set up with the organization's subject.
 */
export const ORGANIZATION_SUBJECT_IN_PRODUCTION_SINCE = new Date("2026-12-21T19:00:00Z");

/** What a connection still on the earlier shared subject says when it fails. */
export const LEGACY_TRUST_ERROR =
	"This connection uses the old shared identity. Re-run setup to bind it to this organization.";

/** The fields the decision reads. */
export interface TrustUpgradeInput {
	provider: string;
	credentials: CloudCredentials | null | undefined;
	created_at?: Date | null;
}

/**
 * Whether this connection's trust still names the earlier shared subject: a federated cloud,
 * created before the per-organization subject, never verified under it since.
 */
export function needsTrustUpgrade(identity: TrustUpgradeInput): boolean {
	if (!cloudNeedsPublicIssuer(identity.provider)) return false;
	if (identity.credentials?.trust_subject) return false;
	if (!identity.created_at) return false;
	return identity.created_at.getTime() < ORGANIZATION_SUBJECT_IN_PRODUCTION_SINCE.getTime();
}
