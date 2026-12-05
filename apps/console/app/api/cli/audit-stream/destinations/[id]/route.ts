// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { deleteAuditStreamDestination, updateAuditStreamDestination } from "@/app/server/actions/audit-stream";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import {
	auditStreamDestinationWireOf,
	auditStreamUpdateBody,
	cliAuditStreamDestinationDeletedResponse,
	cliAuditStreamDestinationResponse,
} from "@/lib/validations/cli-contract";
import { type DestinationRouteContext, destinationWrite, invalidBody, refusalResponse, thrownResponse } from "../../audit-stream-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia audit-stream update`: changes a destination's name, settings or secret, through the
 * console's own write (`updateAuditStreamDestination`): `member:manage_members` and the
 * `auditStream` entitlement. A field left out is kept, and so is the secret unless a new one is
 * sent. The edit re-validates the destination, so a failing or invalid one becomes active.
 */
async function handlePatch(req: Request, { params }: DestinationRouteContext) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	const parsed = auditStreamUpdateBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	const { name, config, secret } = parsed.data;
	return destinationWrite(
		auth.actor,
		"update",
		() =>
			updateAuditStreamDestination({
				id,
				...(name === undefined ? {} : { name }),
				...(config === undefined ? {} : { config }),
				...(secret === undefined ? {} : { secret }),
			}),
		(d) => cliJson(cliAuditStreamDestinationResponse, { destination: auditStreamDestinationWireOf(d) }),
	);
}

/**
 * `alethia audit-stream delete`: removes a destination and its sealed secret, through the console's
 * own write (`deleteAuditStreamDestination`): `member:manage_members`, and NOT the entitlement, so an
 * organization whose plan lapsed can still stop a stream.
 */
async function handleDelete(req: Request, { params }: DestinationRouteContext) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await deleteAuditStreamDestination({ id });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliAuditStreamDestinationDeletedResponse, { deleted: true });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "delete");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PATCH = withCliIdempotency(handlePatch);
export const DELETE = withCliIdempotency(handleDelete);
