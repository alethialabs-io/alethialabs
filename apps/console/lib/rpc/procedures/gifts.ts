// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// The gift domain's read procedures (ADR 0005 D1, #8004): what Settings → Billing reads about
// gifted plan time and guest passes, over the GET read router rather than as server actions, so the
// billing page's reads do not queue behind each other as POSTs.
//
// Same gate as the server actions in app/server/actions/gifts.ts (`manage_billing`, read without an
// activity entry) and the same hosted-only answer the plan history gives, and the same lib/gifts
// reads underneath. The personal scope holds no gifts and no allowance, so it answers empty.

import { ActionRefusal } from "@/lib/actions/result";
import { authorizeRead } from "@/lib/authz/guard";
import { isBillingConfigured } from "@/lib/billing/config";
import {
	allowanceMonth,
	type GuestPassAllowance,
	listGuestPasses,
	listPassesInput,
	readGuestPassAllowance,
} from "@/lib/gifts/guest-passes";
import { listCreditsInput, listOrgCredits } from "@/lib/gifts/read";
import { query } from "@/lib/rpc/base";

/** Refuses on a deployment with no hosted billing, as a typed entitlement answer the page can show. */
function requireHostedRead(): void {
	if (!isBillingConfigured()) {
		throw new ActionRefusal("entitlement", "Billing is not enabled on this deployment.", "hosted-billing");
	}
}

/** The actor's org for a gift read, after the billing gate; null for the personal scope. */
async function giftReadOrg(): Promise<string | null> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	requireHostedRead();
	return actor.orgId === actor.userId ? null : actor.orgId;
}

/** The organization's gifted credits, newest first. */
async function readCredits(input: unknown) {
	const orgId = await giftReadOrg();
	if (!orgId) return { credits: [], nextBefore: null };
	return listOrgCredits(orgId, listCreditsInput.parse(input ?? {}));
}

/** The organization's guest-pass allowance this month. */
async function readAllowance(): Promise<GuestPassAllowance> {
	const orgId = await giftReadOrg();
	if (!orgId) {
		return { eligible: false, plan: "community", month: allowanceMonth(new Date()), allowance: 0, issued: 0, remaining: 0 };
	}
	return readGuestPassAllowance(orgId);
}

/** The organization's guest passes, newest first — state and dates only. */
async function readPasses(input: unknown) {
	const orgId = await giftReadOrg();
	if (!orgId) return { passes: [], nextBefore: null };
	return listGuestPasses(orgId, listPassesInput.parse(input ?? {}));
}

/** The gift domain's read procedures. */
export const giftsRouter = {
	credits: query.input(listCreditsInput.optional()).handler(({ input }) => readCredits(input)),
	passAllowance: query.handler(() => readAllowance()),
	passes: query.input(listPassesInput.optional()).handler(({ input }) => readPasses(input)),
};
