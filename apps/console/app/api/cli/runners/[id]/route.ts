// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { runners } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Deletes a runner record owned by the CLI user (no cloud teardown). */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id: runnerId } = await params;

	const auth = await authorizeCli(req, "destroy", { type: "runner", id: runnerId });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const db = getServiceDb();

		const [runner] = await db
			.select({ id: runners.id, org_id: runners.org_id })
			.from(runners)
			.where(eq(runners.id, runnerId))
			.limit(1);

		if (!runner) {
			return NextResponse.json({ error: "Runner not found" }, { status: 404 });
		}

		if (runner.org_id !== actor.orgId) {
			return NextResponse.json(
				{ error: "Unauthorized: you do not own this runner" },
				{ status: 403 },
			);
		}

		await db.delete(runners).where(eq(runners.id, runnerId));

		return NextResponse.json({ success: true });
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
