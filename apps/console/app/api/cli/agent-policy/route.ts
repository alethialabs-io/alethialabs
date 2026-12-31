// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { UnauthorizedError } from "@/lib/auth/errors";
import { authorizeCli } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { cliJson } from "@/lib/cli/respond";
import { log } from "@/lib/observability/log";
import { readAgentPolicyFor } from "@/lib/rpc/procedures/agents";
import { agentPolicyWireOf, cliAgentPolicyResponse } from "@/lib/validations/cli-contract";

export const dynamic = "force-dynamic";

/**
 * `alethia agent policy`: the organization's agent policy — whether agents may act, whether they are
 * kept off production, how long a request stays open — read by the Settings › Agents page's own
 * reader (`readAgentPolicyFor`) as the token's caller. Any member may read it (`org:view`), and a
 * service token may too, within its own scopes: the PDP holds the token's actor to its ceiling, for
 * this read and for the `manage_agents` and member-name questions the reader asks.
 *
 * READ-ONLY. There is no write route: changing the policy stays a person's job in the console.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	try {
		const read = await readAgentPolicyFor(auth.actor);
		return cliJson(cliAgentPolicyResponse, { policy: agentPolicyWireOf(read) });
	} catch (err: unknown) {
		if (err instanceof ForbiddenError) {
			return NextResponse.json({ error: "You don't have permission to do that.", code: "forbidden" }, { status: 403 });
		}
		if (err instanceof UnauthorizedError) {
			return NextResponse.json({ error: "Sign in again: run `alethia login`." }, { status: 401 });
		}
		log.error("cli/agent-policy: request failed", { err_name: err instanceof Error ? err.name : typeof err });
		return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}
