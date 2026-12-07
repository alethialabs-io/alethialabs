// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/license` routes share (#8937): the answers they give that are not the License
// page's own read or Check a license's own result.
//
// The routes are thin. They authenticate the CLI token (`authorizeCli`), then run the SAME functions
// the console's License page and Check a license run — `readLicensePage` (lib/license/read.ts),
// `licenseManagementFor` (lib/license/manage.ts) and `checkPastedLicense` (lib/license/check.ts) — as
// the token's actor. Nothing here decides who may do what.

import "server-only";
import { NextResponse } from "next/server";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";

/** The hosted service has no instance license, so the routes do not exist there (design Q5). */
export function notOnHosted(): NextResponse {
	return NextResponse.json({ error: "Not found.", code: "not_found" }, { status: 404 });
}

/** The check's refusal for a caller who does not manage the license: the console route's sentence. */
export function cannotManage(): NextResponse {
	return NextResponse.json({ error: "Only someone who runs this instance can check a license.", code: "forbidden" }, { status: 403 });
}

/** What a read threw, as an HTTP answer: a permission the PDP refused, or ours (logged, never forwarded). */
export function thrownResponse(err: unknown, where: string): NextResponse {
	if (err instanceof ForbiddenError) {
		return NextResponse.json({ error: "You don't have permission to do that.", code: "forbidden" }, { status: 403 });
	}
	log.error(`license/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}
