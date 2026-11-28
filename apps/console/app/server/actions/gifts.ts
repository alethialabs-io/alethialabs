"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Gifted plan time (#7984): the server actions the console's (separately designed) screens call. The
// logic is in lib/gifts/; these only establish who is asking and which organization it is for.
//
// Every action acts on the actor's ACTIVE organization (the address decides it, lib/authz/guard.ts
// `currentActor`), never an id from the client, and every one is hosted-only.
//
//   redeemPlanCode        an owner or admin of the active organization, signed in in a browser,
//                         redeems a staff gift or a guest pass for it. Not a billing permission:
//                         the ruling is "an org they own or admin", and an admin holds no billing
//                         verb. A program holding the person's grant (a CLI session, an agent) may
//                         not redeem — spending a code is the person's own act.
//   listPlanCredits       what the organization has received (billing readers).
//   guest-pass actions    the sender's allowance, issuing, revoking and listing (billing managers).
//   discardChooserOrganization
//                         removes the organization the redeem chooser has just created, when the
//                         redemption it was made for was refused — only while it is still empty and
//                         the caller is its sole owner (lib/gifts/discard-new-org.ts, #8080).

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { recordActivity } from "@/lib/authz/activity";
import { authorize, authorizeRead, currentActor } from "@/lib/authz/guard";
import { isInteractiveCredential } from "@/lib/authz/actor-credential";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { deploymentMode } from "@/lib/billing/config";
import { getServiceDb } from "@/lib/db";
import { member, user } from "@/lib/db/schema";
import {
	type GuestPassAllowance,
	type IssuePassResult,
	issueGuestPass,
	listGuestPasses,
	listPassesInput,
	readGuestPassAllowance,
	type RevokePassResult,
	revokeGuestPass,
	revokePassInput,
	type SenderPassView,
} from "@/lib/gifts/guest-passes";
import { type DiscardBlock, discardBlock, readOrgEmptiness } from "@/lib/gifts/discard-new-org";
import { listCreditsInput, listOrgCredits, type OrgCreditView } from "@/lib/gifts/read";
import { type RedeemResult, redeemCode } from "@/lib/gifts/redeem";

/** Refuses on a self-managed deployment, where there are no hosted plans to gift. */
function requireHosted(): void {
	if (deploymentMode() !== "hosted") {
		throw new Error("Gifted plans exist only on the hosted service.");
	}
}

/** The redeem request. */
const redeemInput = z.object({ code: z.string().trim().min(1).max(64) });

/** Why the caller may not redeem for the active organization. */
export type RedeemCallerRefusal = "not_signed_in_browser" | "personal_scope" | "not_owner_or_admin";

/** Redeems a gift or guest pass code for the active organization. */
export async function redeemPlanCode(
	input: unknown,
): Promise<RedeemResult | { ok: false; reason: RedeemCallerRefusal | "invalid_input" }> {
	const actor = await currentActor();
	requireHosted();
	if (!isInteractiveCredential(actor.credential)) return { ok: false, reason: "not_signed_in_browser" };
	if (actor.orgId === actor.userId) return { ok: false, reason: "personal_scope" };
	const parsed = redeemInput.safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input" };

	const db = getServiceDb();
	const [membership] = await db
		.select({ role: member.role, status: member.status })
		.from(member)
		.where(and(eq(member.organizationId, actor.orgId), eq(member.userId, actor.userId)))
		.limit(1);
	const role = membership && membership.status === "active" ? toPdpRole(membership.role) : null;
	if (role !== "owner" && role !== "admin") return { ok: false, reason: "not_owner_or_admin" };

	const [person] = await db
		.select({ email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, actor.userId))
		.limit(1);
	if (!person) return { ok: false, reason: "not_signed_in_browser" };
	return redeemCode(
		{ userId: actor.userId, email: person.email, emailVerified: person.emailVerified, orgId: actor.orgId },
		parsed.data.code,
	);
}

/** The active organization's gifted credits, newest first. Input: `{ before?, limit? }`. */
export async function listPlanCredits(
	input: unknown,
): Promise<{ credits: OrgCreditView[]; nextBefore: string | null }> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	requireHosted();
	return listOrgCredits(actor.orgId, listCreditsInput.parse(input ?? {}));
}

/** The active organization's guest-pass allowance this month. */
export async function getGuestPassAllowance(): Promise<GuestPassAllowance> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	requireHosted();
	return readGuestPassAllowance(actor.orgId);
}

/** Issues one guest pass from this month's allowance. The code is in the result, this once. */
export async function issueGuestPassCode(): Promise<IssuePassResult> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHosted();
	return issueGuestPass({ orgId: actor.orgId, userId: actor.userId });
}

/** Revokes one of the active organization's unredeemed passes. Input: `{ passId }`. */
export async function revokeGuestPassCode(input: unknown): Promise<RevokePassResult> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHosted();
	const parsed = revokePassInput.parse(input);
	return revokeGuestPass({ orgId: actor.orgId, userId: actor.userId, passId: parsed.passId });
}

/** The active organization's passes — state and dates only. Input: `{ before?, limit? }`. */
export async function listGuestPassCodes(
	input: unknown,
): Promise<{ passes: SenderPassView[]; nextBefore: string | null }> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	requireHosted();
	return listGuestPasses(actor.orgId, listPassesInput.parse(input ?? {}));
}

/** The discard request: the organization the chooser created. */
const discardInput = z.object({ orgId: z.uuid() });

/** What {@link discardChooserOrganization} did. */
export type DiscardChooserOrgResult =
	| { removed: true }
	| {
			removed: false;
			reason: DiscardBlock | "not_signed_in_browser" | "invalid_input" | "not_active_org" | "delete_refused";
	  };

/**
 * Deletes organization `orgId` through better-auth's `/organization/delete`, as the signed-in caller
 * (their cookies forwarded), so the plugin's own ownership check and the ee/ organization hooks run.
 * True when it answered with a success.
 */
async function deleteOrganizationAsCaller(orgId: string): Promise<boolean> {
	const base = auth.options.baseURL;
	if (typeof base !== "string") return false;
	const forwarded = new Headers(await headers());
	forwarded.set("content-type", "application/json");
	forwarded.delete("content-length");
	const res = await auth.handler(
		new Request(new URL("/api/auth/organization/delete", base), {
			method: "POST",
			headers: forwarded,
			body: JSON.stringify({ organizationId: orgId }),
		}),
	);
	return res.ok;
}

/**
 * Removes the organization the redeem chooser has just created, after the redemption it was created
 * for was refused. Input: `{ orgId }`, which must be the active organization — the chooser makes the
 * new organization active before redeeming. Removed only while it is still empty and the caller is
 * its sole active owner (`discardBlock`); otherwise it is left alone and the reason is returned.
 */
export async function discardChooserOrganization(input: unknown): Promise<DiscardChooserOrgResult> {
	const actor = await currentActor();
	requireHosted();
	if (!isInteractiveCredential(actor.credential)) return { removed: false, reason: "not_signed_in_browser" };
	const parsed = discardInput.safeParse(input);
	if (!parsed.success) return { removed: false, reason: "invalid_input" };
	if (actor.orgId === actor.userId || parsed.data.orgId !== actor.orgId) return { removed: false, reason: "not_active_org" };
	const block = discardBlock(await readOrgEmptiness(actor.orgId), actor.userId, new Date());
	if (block !== null) return { removed: false, reason: block };
	if (!(await deleteOrganizationAsCaller(actor.orgId))) return { removed: false, reason: "delete_refused" };
	recordActivity(actor, "destroy", { type: "org", id: actor.orgId });
	return { removed: true };
}
