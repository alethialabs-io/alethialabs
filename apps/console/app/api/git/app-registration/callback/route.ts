// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `GET /api/git/app-registration/callback` — where GitHub returns an instance admin after they create
// this console's App from the manifest (`GITHUB_APP_PATHS.manifestRedirect`, already in every
// manifest, so the path does not move). GitHub adds `?code=…&state=…`.
//
// The route authenticates the person; `completeRegistrationCallback`
// (lib/git/app-registration/callback.ts) checks the state and the instance-admin list BEFORE it
// exchanges the code, stores the App, and says how it ended. Every outcome redirects to the GitHub
// connector's sheet on the org the setup started from. Nothing GitHub sent is echoed back, and the
// code is never logged by this route (it is in the URL, so keep it out of request logs at the edge).

import { NextResponse } from "next/server";
import { UnauthorizedError } from "@/lib/auth/errors";
import { recordAllowed } from "@/lib/authz/activity";
import { currentActor } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { completeRegistrationCallback, registrationReturnLocation } from "@/lib/git/app-registration/callback";
import { log } from "@/lib/observability/log";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** A redirect to a relative location. */
function redirectTo(location: string): NextResponse {
	return new NextResponse(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}

/** Completes a setup: checks, exchanges, stores, redirects back to the sheet. */
export async function GET(req: Request): Promise<NextResponse> {
	let actor: Actor;
	try {
		actor = await currentActor();
	} catch (err) {
		if (err instanceof UnauthorizedError) return redirectTo("/login");
		if (err instanceof ForbiddenError) return redirectTo(registrationReturnLocation({ outcome: "not_admin", returnSlug: null }));
		throw err;
	}
	// A person at the console only: the same rule the start route applies (start.ts `gate`).
	if (actor.credential !== "session") {
		return redirectTo(registrationReturnLocation({ outcome: "not_admin", returnSlug: null }));
	}
	const params = new URL(req.url).searchParams;
	const result = await completeRegistrationCallback({ code: params.get("code"), state: params.get("state") }, actor.userId);

	if (result.outcome === "created" && result.registration) {
		recordAllowed(actor, "manage_connectors", { type: "connector", id: result.registration.id }, {
			recordAs: "create_github_app",
			resourceName: result.registration.name,
		});
		log.info("[github-app] self-hosted App registered", {
			registrationId: result.registration.id,
			appId: result.registration.app_id,
			userId: actor.userId,
		});
	} else {
		log.warn("[github-app] registration callback refused", { outcome: result.outcome, userId: actor.userId });
	}
	return redirectTo(registrationReturnLocation(result));
}
