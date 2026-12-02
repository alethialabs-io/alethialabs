// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How the CLI routes of management mode and the sync retry (#8485) answer a refusal: the action
// contract's refusal kinds as HTTP statuses, with the sentence verbatim and the machine `code`, so the
// CLI prints what the console would show and a script can branch on the code.

import { NextResponse } from "next/server";
import { ActionRefusal } from "@/lib/actions/result";
import { ForbiddenError } from "@/lib/authz/types";

/**
 * The response for `err` when it is a refusal (`not-found` → 404, `conflict` → 409, a PDP denial →
 * 403), or null for anything else, which the route answers as its own failure.
 */
export function managementRefusalResponse(err: unknown): NextResponse | null {
	if (err instanceof ForbiddenError) {
		return NextResponse.json({ error: err.reason ? `Forbidden: ${err.reason}` : "Forbidden" }, { status: 403 });
	}
	if (!(err instanceof ActionRefusal)) return null;
	const status = err.kind === "not-found" ? 404 : err.kind === "conflict" ? 409 : 403;
	return NextResponse.json(err.code === undefined ? { error: err.message } : { error: err.message, code: err.code }, { status });
}
