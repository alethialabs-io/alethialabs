// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How the CLI role routes answer a refusal from the shared custom-role authoring path
// (lib/authz/custom-role-authoring.ts), in the CLI's HTTP shapes:
//
//   entitlement (no `customRoles`, or no ee/ loaded) → 402, the upsell this route always answered
//   the privilege ceiling (`ForbiddenError`)          → 403, with its reason
//   not-found                                         → 404
//   a target rule (a `conflict` with an access-guard code, lib/authz/access-guards.ts)
//                                                     → its status (403 or 409), sentence and reason
//
// Anything else is not a refusal and is answered as a 500 by the route.

import { NextResponse } from "next/server";
import { ActionRefusal } from "@/lib/actions/result";
import { accessGuardHttp, isAccessGuardCode } from "@/lib/authz/access-guards";
import {
	AUTHOR_CEILING_REASON,
	EDITOR_CEILING_REASON,
} from "@/lib/authz/custom-role-authoring";
import { ForbiddenError } from "@/lib/authz/types";

/** The sentence a ceiling refusal carries, by its reason. */
const CEILING_MESSAGE: Readonly<Record<string, string>> = {
	[AUTHOR_CEILING_REASON]: "A role may not include a permission you do not hold.",
	[EDITOR_CEILING_REASON]: "A role may not be given a permission you do not hold.",
};

/** The HTTP answer for a refusal from the authoring path, or null when `err` is not one. */
export function authoringRefusalResponse(err: unknown): NextResponse | null {
	if (err instanceof ActionRefusal) {
		if (err.kind === "entitlement") {
			return NextResponse.json({ error: err.message }, { status: 402 });
		}
		if (err.kind === "not-found") {
			return NextResponse.json({ error: err.message }, { status: 404 });
		}
		if (err.kind === "conflict" && isAccessGuardCode(err.code)) {
			const { status, body } = accessGuardHttp(err.code);
			return NextResponse.json(body, { status });
		}
		return null;
	}
	if (err instanceof ForbiddenError) {
		const reason = err.reason ?? "forbidden";
		return NextResponse.json(
			{ error: CEILING_MESSAGE[reason] ?? "Forbidden", reason },
			{ status: 403 },
		);
	}
	return null;
}
