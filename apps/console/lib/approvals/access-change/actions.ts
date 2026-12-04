"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A person approves or rejects an access change an agent asked for (EDN-P1, #8737). A server action,
// as the plan approvals' decision is (app/server/actions/approvals.ts): only a console browser
// session decides. Approving commits the decision, then runs the setting's own console write as this
// person (./decide.ts `applyAccessChange`) and records what it did; the answer is the request as it
// now stands, `applied` or `failed` with the write's refusal.

import { headers } from "next/headers";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { auth } from "@/lib/auth";
import { currentActor } from "@/lib/authz/guard";
import { withActorScope } from "@/lib/db";
import { DECISION_REASON_MAX } from "../decidable";
import { applyAccessChange, decideAccessChange } from "./decide";
import { registeredFamilies } from "./families";
import { type AccessChangeItem, readAccessChangeItem } from "./read";
import { AccessChangeError } from "./refusal";

const decisionInput = z.object({
	id: z.uuid(),
	decision: z.enum(["approve", "reject"]),
	/** For a reject: the person's optional reason, shown to the requester as data. */
	reason: z.string().trim().max(DECISION_REASON_MAX).nullish(),
});

/** The refusal an {@link AccessChangeError} is shown as: its sentence, and its code for the sheet. */
function refusalOf(err: AccessChangeError): ActionRefusal {
	return new ActionRefusal(err.code === "not_found" ? "not-found" : "conflict", err.message, undefined, err.code);
}

/** Records the signed-in person's decision and, on approve, makes the change as them. */
async function decide(input: z.output<typeof decisionInput>): Promise<AccessChangeItem> {
	const session = await auth.api.getSession({ headers: await headers() });
	const actor = await currentActor();
	if (!session?.user || actor.userId !== session.user.id || actor.credential !== "session") {
		throw refusalOf(new AccessChangeError("not_a_person", "An access change is decided by a person signed in to the console."));
	}
	try {
		const decided = await withActorScope(actor, (tx) =>
			decideAccessChange(
				tx,
				{ actor, sessionId: session.session.id, sessionCreatedAt: new Date(session.session.createdAt) },
				input.id,
				{ decision: input.decision, reason: input.reason },
			),
		);
		// An expired request is marked so in that transaction, which committed; the refusal follows it.
		if (!decided.ok) throw decided.error;
		const final =
			decided.request.status === "approved"
				? (await applyAccessChange(actor, decided.request, registeredFamilies, (fn) => withActorScope(actor, fn))).request
				: decided.request;
		const item = await withActorScope(actor, (tx) => readAccessChangeItem(tx, actor.orgId, final.id));
		if (!item) throw new AccessChangeError("not_found", "That access change was not found in this organization.");
		return item;
	} catch (err) {
		if (err instanceof AccessChangeError) throw refusalOf(err);
		throw err;
	}
}

/** {@link decide} through the mutation contract: refusals come back as values. */
export async function decideAccessChangeRequest(
	raw: z.input<typeof decisionInput>,
): Promise<ActionResult<AccessChangeItem>> {
	return defineAction({ input: decisionInput, run: ({ input }) => decide(input) })(raw);
}
