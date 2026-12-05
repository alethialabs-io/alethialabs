// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createAuditStreamDestination } from "@/app/server/actions/audit-stream";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readAuditStreamDestinations } from "@/lib/rpc/procedures/audit-stream";
import {
	auditStreamCreateBody,
	auditStreamDestinationWireOf,
	cliAuditStreamDestinationResponse,
	cliAuditStreamDestinationsResponse,
} from "@/lib/validations/cli-contract";
import { destinationWrite, invalidBody, thrownResponse } from "../audit-stream-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia audit-stream list`: the organization's destinations, oldest first, with their delivery
 * state. Never a secret: a destination says only whether one is stored. The console page's own read
 * (`readAuditStreamDestinations`), `member:manage_members` — a destination's URL can carry a token,
 * so only the people who may change destinations see them.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const destinations = await runWithActor(auth.actor, () => readAuditStreamDestinations());
		return cliJson(cliAuditStreamDestinationsResponse, { destinations: destinations.map(auditStreamDestinationWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "destinations");
	}
}

/**
 * `alethia audit-stream create`: a new destination, through the console's own write
 * (`createAuditStreamDestination`): `member:manage_members`, the `auditStream` entitlement, the
 * three-destination limit and the address check. Its secret is sealed and never answered. 201 with
 * the destination.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = auditStreamCreateBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	const { name, config, secret } = parsed.data;
	return destinationWrite(
		auth.actor,
		"create",
		() => createAuditStreamDestination({ name, config, ...(secret === undefined ? {} : { secret }) }),
		(d) => cliJson(cliAuditStreamDestinationResponse, { destination: auditStreamDestinationWireOf(d) }, { status: 201 }),
	);
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
