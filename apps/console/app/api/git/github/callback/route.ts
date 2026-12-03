// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `GET /api/git/github/callback` — where GitHub sends a person after they install the console's App
// and authorize it (the manifest's `callback_urls`, lib/git/github-app/manifest.ts). The path is part
// of every registered App, so it does not move.
//
// The route authenticates the person and requires `connector:manage_connectors` in the org they are
// acting in; `completeInstallCallback` (lib/git/github-app/install-callback.ts) then checks the
// state, verifies the installation against the person's own GitHub token, and binds it. The state
// cookie is cleared on every answer, so a state is used once whatever the outcome.

import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { UnauthorizedError } from "@/lib/auth/errors";
import { recordAllowed } from "@/lib/authz/activity";
import { authorizeDeferred } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { GitHubAppNotConfiguredError } from "@/lib/git/github-app/credentials";
import {
	completeInstallCallback,
	type InstallCallbackOutcome,
	installReturnLocation,
	readInstallCallbackQuery,
} from "@/lib/git/github-app/install-callback";
import {
	decodePendingInstall,
	INSTALL_STATE_COOKIE,
	INSTALL_STATE_COOKIE_PATH,
} from "@/lib/git/github-app/install-state";
import { log } from "@/lib/observability/log";

export const dynamic = "force-dynamic";

/** A redirect to a relative location that also clears the state cookie. */
function finish(location: string): NextResponse {
	const res = new NextResponse(null, { status: 303, headers: { Location: location } });
	res.cookies.set(INSTALL_STATE_COOKIE, "", { path: INSTALL_STATE_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: "lax" });
	return res;
}

/** Completes an install: authorizes, verifies, binds, redirects back to the console. */
export async function GET(req: Request): Promise<NextResponse> {
	// Read before authorizing, so even a refusal returns to where the install started. Its return path
	// is re-checked against the allowed shapes as it is decoded; nothing else in it is trusted until
	// completeInstallCallback has compared the state.
	const pending = decodePendingInstall((await cookies()).get(INSTALL_STATE_COOKIE)?.value);
	const returnTo = pending?.returnTo ?? null;
	let actor: Awaited<ReturnType<typeof authorizeDeferred>>;
	try {
		actor = await authorizeDeferred("manage_connectors", { type: "connector" });
	} catch (err) {
		if (err instanceof UnauthorizedError) return finish("/login");
		if (err instanceof ForbiddenError) return finish(installReturnLocation("forbidden", returnTo));
		throw err;
	}

	const query = readInstallCallbackQuery(new URL(req.url).searchParams);
	let outcome: InstallCallbackOutcome;
	let gitInstallationId: string | undefined;
	try {
		({ outcome, gitInstallationId } = await completeInstallCallback(query, pending, actor));
	} catch (err) {
		if (!(err instanceof GitHubAppNotConfiguredError)) throw err;
		log.error("[github-app] the App is misconfigured", { err });
		outcome = "not_configured";
	}

	if (outcome === "bound" && gitInstallationId) {
		recordAllowed(actor, "manage_connectors", { type: "connector", id: gitInstallationId }, {
			recordAs: "bind_github_installation",
		});
	} else if (outcome !== "bound" && outcome !== "pending_owner") {
		log.warn("[github-app] install callback refused", { outcome, orgId: actor.orgId });
	}
	return finish(installReturnLocation(outcome, returnTo));
}
