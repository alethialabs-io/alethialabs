// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/connections` routes share: the answers that are not the board's own read.

import "server-only";
import { NextResponse } from "next/server";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";

/** No connection with that id in the caller's view: the same answer for another org's id. */
export function connectionNotFound(): NextResponse {
	return NextResponse.json({ error: "Connection not found.", code: "not_found" }, { status: 404 });
}

/**
 * What a read threw, as an HTTP answer: a permission the PDP refused, or ours. Ours is logged by its
 * class only and never forwarded — a message from deep in a provider client could name a host, an
 * account or worse.
 */
export function connectionsFailure(err: unknown, where: string): NextResponse {
	if (err instanceof ForbiddenError) {
		return NextResponse.json({ error: "You don't have permission to do that.", code: "forbidden" }, { status: 403 });
	}
	log.error(`cli/connections/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}
