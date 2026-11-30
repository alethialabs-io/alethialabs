// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { cliCloudIdentities } from "@/lib/cli/project-reads";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliCloudIdentitiesResponse } from "@/lib/validations/cli-contract";

/**
 * Lists the verified cloud identities the CLI caller may use: the active org's shared (`org`)
 * identities, plus — for a signed-in person — their own `personal` ones. The same rule the console's
 * identity reads apply through RLS, so a member never sees another member's personal identity and a
 * service token sees only the org's.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "cloud_identity" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const result = await cliCloudIdentities(actor);

		return cliJson(cliCloudIdentitiesResponse, { cloud_identities: result });
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

