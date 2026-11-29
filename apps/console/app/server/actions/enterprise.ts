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
//
//   activation actions (#8081)  the admin contact's side of an Enterprise activation link: read it,
//                             list the organizations they own, bind one (final), acknowledge the order
//                             form, give the billing details and activate a contract, or start a pilot.
//                             The person is the browser session's; whether they are the activation's
//                             one named, verified contact is decided in lib/enterprise-plan/activate.ts.
//                             Reading works signed out too (the landing says whom to sign in as); every
//                             act needs a person in a browser session, never a program's grant.

import { z } from "zod";
import { getOwner } from "@/lib/auth/owner";
import { isInteractiveCredential } from "@/lib/authz/actor-credential";
import { currentActor } from "@/lib/authz/guard";
import { deploymentMode } from "@/lib/billing/config";
import {
	type ActivateResult,
	type ActivationOrgView,
	type ActivationRefusal,
	type ActivationView,
	type ActivationViewer,
	acknowledgeOrderForm,
	activationViewer,
	activateContract,
	billingDetailsInput,
	bindActivationOrg,
	ownedOrgsForActivation,
	type StartPilotResult,
	startPilot,
	viewActivation,
} from "@/lib/enterprise-plan/activate";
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

/** The token every activation action takes. */
const tokenInput = z.object({ token: z.string().min(1).max(200) });

/** Why the caller may not act on an activation at all, before the activation is read. */
export type ActivationCallerRefusal = "not_hosted" | "not_signed_in_browser" | "invalid_input";

/** An act's answer, with the caller refusals added. */
type WithCaller<T> = T | { ok: false; reason: ActivationCallerRefusal; issues?: { field: string; message: string }[] };

/** The person in a browser session, for an act; or the refusal. */
async function actingPerson(): Promise<{ who: ActivationViewer } | { refused: { ok: false; reason: ActivationCallerRefusal } }> {
	const actor = await currentActor();
	if (deploymentMode() !== "hosted") return { refused: { ok: false, reason: "not_hosted" } };
	if (!isInteractiveCredential(actor.credential)) return { refused: { ok: false, reason: "not_signed_in_browser" } };
	const who = await activationViewer(actor.userId);
	if (!who) return { refused: { ok: false, reason: "not_signed_in_browser" } };
	return { who };
}

/** The validation issues of a failed parse, for the form. */
function issuesOf(error: z.ZodError): { field: string; message: string }[] {
	return error.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
}

/**
 * What an activation link opens: `{ token }`. Works signed out (the browser session's person, if any,
 * decides `viewer`). Null when the link opens nothing.
 */
export async function getEnterpriseActivation(input: unknown): Promise<ActivationView | null> {
	if (deploymentMode() !== "hosted") return null;
	const parsed = tokenInput.safeParse(input);
	if (!parsed.success) return null;
	const userId = await getOwner();
	return viewActivation(parsed.data.token, userId ? await activationViewer(userId) : null);
}

/** The organizations the contact owns, to choose from when staff bound none: `{ token }`. */
export async function listEnterpriseActivationOrgs(
	input: unknown,
): Promise<WithCaller<{ ok: true; organizations: ActivationOrgView[] } | { ok: false; reason: ActivationRefusal }>> {
	const caller = await actingPerson();
	if ("refused" in caller) return caller.refused;
	const parsed = tokenInput.safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input" };
	return ownedOrgsForActivation(parsed.data.token, caller.who);
}

/** Ties the activation to an organization the contact owns, for good: `{ token, orgId, confirm: true }`. */
export async function bindEnterpriseActivationOrg(
	input: unknown,
): Promise<WithCaller<{ ok: true } | { ok: false; reason: ActivationRefusal }>> {
	const caller = await actingPerson();
	if ("refused" in caller) return caller.refused;
	const parsed = tokenInput.extend({ orgId: z.uuid(), confirm: z.literal(true) }).safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input", issues: issuesOf(parsed.error) };
	return bindActivationOrg(parsed.data.token, caller.who, parsed.data.orgId);
}

/** Step 1: "This matches what we signed" — `{ token }`. */
export async function acknowledgeEnterpriseOrderForm(
	input: unknown,
): Promise<WithCaller<{ ok: true } | { ok: false; reason: ActivationRefusal }>> {
	const caller = await actingPerson();
	if ("refused" in caller) return caller.refused;
	const parsed = tokenInput.safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input" };
	return acknowledgeOrderForm(parsed.data.token, caller.who);
}

/**
 * Step 2 and activation of a contract: `{ token, billing: { contactName, email, legalEntity, country,
 * vatNumber?, poNumber? } }`. Answers whether Enterprise is on now or scheduled for the start date.
 */
export async function activateEnterpriseContract(input: unknown): Promise<WithCaller<ActivateResult>> {
	const caller = await actingPerson();
	if ("refused" in caller) return caller.refused;
	const parsed = tokenInput.extend({ billing: billingDetailsInput }).safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input", issues: issuesOf(parsed.error) };
	return activateContract(parsed.data.token, caller.who, parsed.data.billing);
}

/** Starts a pilot on its organization: `{ token }`. */
export async function startEnterprisePilot(input: unknown): Promise<WithCaller<StartPilotResult>> {
	const caller = await actingPerson();
	if ("refused" in caller) return caller.refused;
	const parsed = tokenInput.safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input" };
	return startPilot(parsed.data.token, caller.who);
}
