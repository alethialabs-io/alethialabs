// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readAuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import { auditStreamStatusWireOf, cliAuditStreamStatusResponse } from "@/lib/validations/cli-contract";
import { thrownResponse } from "./audit-stream-wire";

/**
 * `alethia audit-stream status`: whether the organization's plan includes audit-log streaming,
 * whether the caller may change destinations, the destination limit, whether this instance allows
 * private addresses, and the published egress addresses (`published: false` until a set is
 * published). The console page's own read (`readAuditStreamBootstrap`), `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const status = await runWithActor(auth.actor, () => readAuditStreamBootstrap());
		return cliJson(cliAuditStreamStatusResponse, { audit_stream: auditStreamStatusWireOf(status) });
	} catch (err: unknown) {
		return thrownResponse(err, "status");
	}
}
