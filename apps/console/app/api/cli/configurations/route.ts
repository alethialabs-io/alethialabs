// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { cliConfigurationSummaries } from "@/lib/cli/project-reads";
import { NextResponse } from "next/server";

/**
 * Lists the CLI user's projects as ConfigurationSummary rows. Wire-locked: emits
 * the frozen summary keys (e.g. `cloud_provider` ← identity provider) that the CLI
 * `configurations list` command parses.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		// Only the projects the caller may view: a project-scoped deny hides it here too.
		const viewable = await cliViewableProjectIds(actor);
		if (viewable.length === 0) return NextResponse.json({ configurations: [] });
		const configurations = await cliConfigurationSummaries(actor.orgId, viewable);

		return NextResponse.json({ configurations });
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
