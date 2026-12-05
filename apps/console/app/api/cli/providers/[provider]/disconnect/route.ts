// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as conn from "@/lib/cloud-providers/connections";
import { DeleteBlockedError } from "@/lib/deletion/blockers";
import { deleteBlockedBody } from "@/lib/deletion/describe";
import {
	enforceProviderPermission,
	errorResponse,
	resolveCliProvider,
} from "@/lib/cli/providers";
import { NextResponse } from "next/server";
import { withCliIdempotency } from "@/lib/cli/idempotency";

type DisconnectBody = { identity_id?: string };

/** Resets a provider identity to its pending state and orphans its projects; 409 while anything it hosts blocks that. */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ provider: string }> },
) {
	const { scope, provider, errorResponse: authError } =
		await resolveCliProvider(req, params);
	if (authError) return authError;

	const forbid = await enforceProviderPermission(scope, "manage_identities", {
		type: "cloud_identity",
	});
	if (forbid) return forbid;

	let body: DisconnectBody;
	try {
		body = await req.json();
	} catch {
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	if (!body.identity_id) {
		return NextResponse.json(
			{ error: "Missing identity_id" },
			{ status: 400 },
		);
	}

	try {
		const result = await conn.disconnectIdentity(
			scope,
			body.identity_id,
			provider,
		);
		return NextResponse.json(result);
	} catch (err) {
		// Something Alethia manages still lives in this account (#6927): a conflict, with the list a
		// script can follow, never the 400 a malformed request gets. The CLI exits 7 on its code.
		if (err instanceof DeleteBlockedError) {
			return NextResponse.json(deleteBlockedBody(err), { status: 409 });
		}
		return errorResponse(err, 400);
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
