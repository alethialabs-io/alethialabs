// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `GET /api/git/github/install` — starts installing the console's GitHub App for the org the person
// is acting in (spec git-app-pr-loop.md §4.5). It checks the person may manage the org's connectors,
// keeps a single-use `state` in a cookie (lib/git/github-app/install-state.ts), and sends them to
// GitHub's install page for the App with that state. GitHub returns them to
// `/api/git/github/callback`, which is where anything is bound.

import { NextResponse } from "next/server";
import { UnauthorizedError } from "@/lib/auth/errors";
import { authorizeQuiet } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { GitHubAppNotConfiguredError, loadAppCredentials } from "@/lib/git/github-app/credentials";
import { installReturnLocation } from "@/lib/git/github-app/install-callback";
import {
	encodePendingInstall,
	INSTALL_STATE_COOKIE,
	INSTALL_STATE_COOKIE_PATH,
	INSTALL_STATE_TTL_SECONDS,
	newPendingInstall,
} from "@/lib/git/github-app/install-state";
import { log } from "@/lib/observability/log";

export const dynamic = "force-dynamic";

/** A redirect to a relative location. */
function redirectTo(location: string): NextResponse {
	return new NextResponse(null, { status: 303, headers: { Location: location } });
}

/** Starts the install: authorizes, sets the state cookie, redirects to GitHub. */
export async function GET(): Promise<NextResponse> {
	let actor: { userId: string; orgId: string };
	try {
		actor = await authorizeQuiet("manage_connectors", { type: "connector" });
	} catch (err) {
		if (err instanceof UnauthorizedError) return redirectTo("/login");
		if (err instanceof ForbiddenError) return redirectTo(installReturnLocation("forbidden"));
		throw err;
	}

	let app: Awaited<ReturnType<typeof loadAppCredentials>>;
	try {
		app = await loadAppCredentials();
	} catch (err) {
		if (!(err instanceof GitHubAppNotConfiguredError)) throw err;
		log.error("[github-app] the App is misconfigured", { err });
		app = null;
	}
	if (!app) return redirectTo(installReturnLocation("not_configured"));

	const pending = newPendingInstall(actor);
	const target = new URL(`https://${app.webHost}/apps/${encodeURIComponent(app.slug)}/installations/new`);
	target.searchParams.set("state", pending.state);
	const res = NextResponse.redirect(target, 303);
	res.cookies.set(INSTALL_STATE_COOKIE, encodePendingInstall(pending), {
		httpOnly: true,
		sameSite: "lax",
		secure: process.env.NODE_ENV === "production",
		path: INSTALL_STATE_COOKIE_PATH,
		maxAge: INSTALL_STATE_TTL_SECONDS,
	});
	return res;
}
