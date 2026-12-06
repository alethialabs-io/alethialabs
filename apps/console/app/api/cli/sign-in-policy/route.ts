// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readSignInPolicy } from "@/lib/rpc/procedures/sign-in-policy";
import { updateSignInPolicyAs } from "@/lib/sign-in-policy/write";
import {
	cliSignInPolicyResponse,
	cliSignInPolicyUpdatedResponse,
	signInPolicyBody,
	signInPolicyWireOf,
} from "@/lib/validations/cli-contract";
import { changeOf, invalidBody, thrownResponse } from "./sign-in-policy-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sign-in-policy get`: the organization's second-factor and session-lifetime policy, what
 * its plan includes, and whether the caller may change it. The console settings' own read
 * (`readSignInPolicy`), gated on `member:view`. `?proposed_phishing_resistant_only=` counts the
 * step-up list under a proposed passkeys-only setting, as the console's confirmation does; `set`
 * passes it before a change that flips that setting.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	const proposed = new URL(req.url).searchParams.get("proposed_phishing_resistant_only");
	if (proposed !== null && proposed !== "true" && proposed !== "false") {
		return NextResponse.json(
			{ error: "proposed_phishing_resistant_only: Expected true or false", code: "invalid_input" },
			{ status: 400 },
		);
	}
	const input = proposed === null ? {} : { proposedPhishingResistantOnly: proposed === "true" };
	try {
		const policy = await runWithActor(auth.actor, () => readSignInPolicy(input));
		return cliJson(cliSignInPolicyResponse, { policy: signInPolicyWireOf(policy) });
	} catch (err: unknown) {
		return thrownResponse(err, "get");
	}
}

/**
 * `alethia sign-in-policy set`: changes the settings sent through the one write path
 * (`updateSignInPolicyAs`), as the token's actor, after `member:manage_members` and the console's own
 * input schema. Answers the policy as it now stands and whether this call changed it.
 */
async function handlePut(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const body = signInPolicyBody.safeParse(await req.json().catch(() => null));
	if (!body.success) return invalidBody(body.error);
	const change = changeOf(body.data);
	if (change instanceof NextResponse) return change;
	const actor = auth.actor;
	try {
		return await runWithActor(actor, async () => {
			const written = await updateSignInPolicyAs(actor, change);
			const policy = await readSignInPolicy();
			return cliJson(cliSignInPolicyUpdatedResponse, { policy: signInPolicyWireOf(policy), changed: written.changed });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "set");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PUT = withCliIdempotency(handlePut);
