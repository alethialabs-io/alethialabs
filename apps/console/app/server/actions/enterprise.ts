"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise (#8079): the server actions the console's (separately designed) screens call. The logic
// is in lib/enterprise-plan/; these only establish who is asking.
//
//   sendContactSalesRequest   the one contact-sales form behind every Enterprise button. A signed-in
//                             person in a browser session sends it; a program holding their grant (a
//                             CLI session, an agent) may not, because it would write to Alethia's
//                             sales inbox in the person's name. Hosted only: a self-managed deployment
//                             has no Alethia sales queue to send to.

import { isInteractiveCredential } from "@/lib/authz/actor-credential";
import { currentActor } from "@/lib/authz/guard";
import { deploymentMode } from "@/lib/billing/config";
import { contactSalesInput, type CreateLeadResult, createLead } from "@/lib/enterprise-plan/leads";

/** Why the caller may not send the form at all. */
export type ContactSalesCallerRefusal = "not_hosted" | "not_signed_in_browser" | "invalid_input";

/** What sending the form answers. `issues` names the fields that failed validation, for the form. */
export type ContactSalesResult =
	| CreateLeadResult
	| { ok: false; reason: ContactSalesCallerRefusal; issues?: { field: string; message: string }[] };

/**
 * Sends the contact-sales form: `{ name, company, companySize, need }`. The reply goes to the
 * account's verified address, which the result names for the "Sent" screen.
 */
export async function sendContactSalesRequest(input: unknown): Promise<ContactSalesResult> {
	const actor = await currentActor();
	if (deploymentMode() !== "hosted") return { ok: false, reason: "not_hosted" };
	if (!isInteractiveCredential(actor.credential)) return { ok: false, reason: "not_signed_in_browser" };
	const parsed = contactSalesInput.safeParse(input);
	if (!parsed.success) {
		return {
			ok: false,
			reason: "invalid_input",
			issues: parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
		};
	}
	return createLead({ userId: actor.userId, orgId: actor.orgId === actor.userId ? null : actor.orgId }, parsed.data);
}
