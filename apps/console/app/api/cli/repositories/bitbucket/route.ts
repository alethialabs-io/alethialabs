// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { verifyCliToken } from "@/lib/cli/auth";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliRepositoriesResponse } from "@/lib/validations/cli-contract";
import { log } from "@/lib/observability/log";
import { listBitbucketRepositories } from "@/lib/git/bitbucket-repositories";

export async function GET(req: Request) {
	const { error: authError } = await verifyCliToken(req);
	if (authError) {
		return authError;
	}

	const providerToken = req.headers.get("X-Provider-Token");

	if (!providerToken) {
		return NextResponse.json(
			{
				error: "Bitbucket token missing. Please log in again via the CLI to capture your token.",
			},
			{ status: 400 }
		);
	}

	try {
		// Per workspace: the cross-workspace listing is gone (lib/git/bitbucket-repositories.ts).
		const listed = await listBitbucketRepositories(providerToken);
		if (!listed.ok) {
			return NextResponse.json({ error: listed.message }, { status: listed.status !== null && listed.status >= 400 ? listed.status : 502 });
		}
		return cliJson(cliRepositoriesResponse, { repositories: listed.repositories });
	} catch (error) {
		log.error("[CLI] Error fetching Bitbucket repositories", { err: error });
		return NextResponse.json(
			{ error: "Failed to fetch repositories" },
			{ status: 500 }
		);
	}
}
