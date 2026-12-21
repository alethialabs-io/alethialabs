// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as conn from "@/lib/cloud-providers/connections";
import { workloadSubjectFor } from "@/lib/oidc/assertion-source";
import {
	enforceProviderPermission,
	errorResponse,
	resolveCliProvider,
} from "@/lib/cli/providers";
import { NextResponse } from "next/server";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * Gets or creates the CLI user's identity for a provider (AWS also returns external_id). A cloud
 * this deployment does not offer is refused by `initIdentity`, answered with a 400.
 */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ provider: string }> },
) {
	const { scope, provider, errorResponse: authError } =
		await resolveCliProvider(req, params);
	if (authError) return authError;

	const forbid = await enforceProviderPermission(scope, "manage_identities", {
		type: "cloud_identity",
	});
	if (forbid) return forbid;

	try {
		const result = await conn.initIdentity(scope, provider);
		return NextResponse.json({
			identity_id: result.identityId,
			external_id: result.externalId ?? null,
			connector_subject: connectorSubjectOrNull(scope.orgId),
		});
	} catch (err) {
		return errorResponse(err, 500);
	}
}

/** The organization's connector subject, or null when the org id cannot name one. */
function connectorSubjectOrNull(orgId: string): string | null {
	try {
		return workloadSubjectFor(orgId);
	} catch {
		return null;
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
