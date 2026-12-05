// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { setAuditStreamDestinationEnabled } from "@/app/server/actions/audit-stream";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import {
	auditStreamDestinationWireOf,
	auditStreamEnabledBody,
	cliAuditStreamDestinationResponse,
} from "@/lib/validations/cli-contract";
import { type DestinationRouteContext, destinationWrite, invalidBody } from "../../../audit-stream-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia audit-stream pause` and `resume`: switches a destination off or on, through the console's
 * own write (`setAuditStreamDestinationEnabled`): `member:manage_members`; resuming also needs the
 * `auditStream` entitlement, pausing never does. Resuming continues from where the destination
 * stopped, for as long as the activity log keeps the events.
 */
async function handlePut(req: Request, { params }: DestinationRouteContext) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	const parsed = auditStreamEnabledBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	const { enabled } = parsed.data;
	return destinationWrite(
		auth.actor,
		enabled ? "resume" : "pause",
		() => setAuditStreamDestinationEnabled({ id, enabled }),
		(d) => cliJson(cliAuditStreamDestinationResponse, { destination: auditStreamDestinationWireOf(d) }),
	);
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PUT = withCliIdempotency(handlePut);
