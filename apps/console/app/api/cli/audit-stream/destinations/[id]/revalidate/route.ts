// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { revalidateAuditStreamDestination } from "@/app/server/actions/audit-stream";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { auditStreamDestinationWireOf, cliAuditStreamDestinationResponse } from "@/lib/validations/cli-contract";
import { type DestinationRouteContext, destinationWrite } from "../../../audit-stream-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia audit-stream revalidate`: checks a destination's settings again and tries it at once,
 * without changing it — what an owner does once the receiving end is fixed. Through the console's own
 * write (`revalidateAuditStreamDestination`): `member:manage_members` and the `auditStream`
 * entitlement. The destination becomes active, from where it stopped.
 */
async function handlePost(req: Request, { params }: DestinationRouteContext) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	return destinationWrite(
		auth.actor,
		"revalidate",
		() => revalidateAuditStreamDestination({ id }),
		(d) => cliJson(cliAuditStreamDestinationResponse, { destination: auditStreamDestinationWireOf(d) }),
	);
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
