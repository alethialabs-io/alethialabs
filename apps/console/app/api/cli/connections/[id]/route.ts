// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { readCliConnections } from "@/lib/cli/connections";
import { cliJson } from "@/lib/cli/respond";
import { cliConnectionResponse } from "@/lib/validations/cli-contract";
import { connectionNotFound, connectionsFailure } from "../connections-wire";

export const dynamic = "force-dynamic";

/**
 * `alethia connector show <id>`: one connection of the caller's organization, found in the same read
 * the list answers (`readCliConnections`). An id the caller cannot see — another organization's, or
 * another member's personal one — is the same 404 as an id that does not exist.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "connector" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		const connection = (await readCliConnections(auth.actor)).find((c) => c.id === id);
		if (!connection) return connectionNotFound();
		return cliJson(cliConnectionResponse, { connection });
	} catch (err: unknown) {
		return connectionsFailure(err, "show");
	}
}
