// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { recordActivity } from "@/lib/authz/activity";
import { authorizeCliDeferred } from "@/lib/authz/guard";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import { getServiceDb } from "@/lib/db";
import {
	RUNNER_TOKEN_ROTATE_ACTIVITY,
	rotateRegisteredRunnerToken,
} from "@/lib/runners/rotate-token";
import { cliRunnerRegistrationResponse } from "@/lib/validations/cli-contract";
import { NextResponse } from "next/server";

/**
 * Rotates a registered runner's token: the old token stops working at once, and the new one is
 * returned this once. The answer is the registration's own shape — the runner and its token — so
 * the CLI prints it exactly as `runner register` does.
 *
 * Authorized as `destroy` on the runner, the permission that removes it: cutting a runner's
 * credential off is the same authority as deleting the runner. The allow is recorded here, after
 * the write, as a rotation (`authorizeCliDeferred`); a denial is recorded by the guard.
 *
 * The lookup is scoped to the caller's org (this route has no row-level security under it), so a
 * runner of another org is answered 404 and its existence is not confirmed.
 */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id: runnerId } = await params;

	const auth = await authorizeCliDeferred(req, "destroy", { type: "runner", id: runnerId });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const rotation = await rotateRegisteredRunnerToken(getServiceDb(), runnerId, {
			orgId: actor.orgId,
		});
		if (rotation.kind === "not-found") {
			return NextResponse.json({ error: "Runner not found" }, { status: 404 });
		}
		if (rotation.kind === "not-registered") {
			return NextResponse.json(
				{
					error: `Runner ${rotation.name} was not registered with \`alethia runner register\`, so its token cannot be rotated. A deployed runner is given a new token each time it is updated.`,
				},
				{ status: 409 },
			);
		}

		recordActivity(actor, RUNNER_TOKEN_ROTATE_ACTIVITY, { type: "runner", id: runnerId }, {
			resourceName: rotation.runner.name,
		});
		return cliJson(cliRunnerRegistrationResponse, {
			runner: rotation.runner,
			runner_token: rotation.token,
		});
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
