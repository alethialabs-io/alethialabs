// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `GET /api/cli/github-app/status` — this instance's GitHub App, read-only, for
// `alethia github app status` and agents (GIT-G8, #6882). Nothing here creates or changes the App,
// and nothing secret is returned: the App is created in the console by an instance admin, at the
// link this answers with.

import { eq } from "drizzle-orm";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { githubConnectorUrl, toCliStatus } from "@/lib/git/app-registration/cli-status";
import { configuredConsoleUrl } from "@/lib/git/app-registration/origin";
import { readGitHubAppSetupStatus } from "@/lib/git/app-registration/status";
import { githubAppStatusWire } from "@/lib/validations/cli-contract";

export const dynamic = "force-dynamic";

/** Reads the App's status for the CLI caller. */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "connector" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const [status, [org]] = await Promise.all([
		readGitHubAppSetupStatus(actor.userId),
		getServiceDb().select({ slug: organization.slug }).from(organization).where(eq(organization.id, actor.orgId)).limit(1),
	]);
	return cliJson(githubAppStatusWire, toCliStatus(status, githubConnectorUrl(configuredConsoleUrl(), org?.slug ?? null)));
}
