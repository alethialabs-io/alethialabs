// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { log } from "@/lib/observability/log";

// The `billing` hint for a create-a-team PAYER (#7004): an app-layer producer beside the
// organization_billing / invoice triggers (lib/db/programmables.sql).
//
// WHY THE TRIGGERS DO NOT REACH THIS READER. A create-a-team purchase mints its subscription before
// the organization exists, and the sheet that waits for its first invoice to settle
// (components/org/pending-paid-setup.ts, `followSettlingPlanState`) is open on a page of ANOTHER org,
// or the personal scope. The triggers announce the new org's billing row on `o:<new org>`, which only
// a stream opened for the new org holds, so the sheet never heard them and re-read the server every
// 3 seconds instead.
//
// WHAT THIS SENDS. One `billing` notice with no org and the payer as its owner. lib/realtime/routing.ts
// routes a billing notice with no org to `own:<payer>`, which EVERY stream of that person holds,
// whatever org it is open for. The hint on the wire is `{t: "billing"}` and nothing else, as every
// billing hint is, so it tells the payer's other tabs no more than "a billing read may have moved".
//
// WHO IT IS SENT FOR. Only a subscription that has a create-a-team setup record
// (`pending_org_setups`, unique per subscription): the payer is the record's `user_id`, read in the
// same statement, so a subscription that never went through the sheet sends nothing and no caller
// passes a user id in. The record outlives the setup, so a later renewal of such a team also hints its
// payer; those events are rare (a few per subscription per year) and the hint costs a refetch of the
// billing reads on screen, nothing more.
//
// Fire-and-forget, like `emitUsageHint`: the sheet also reads again when its tab is shown again, so a
// failed NOTIFY is logged and dropped and never fails the webhook delivery that called it. Call it
// after the event's writes: the NOTIFY commits on its own, and the reader re-reads Stripe, not a row.

/**
 * Announces a `billing` change to the create-a-team payer of `subscriptionId`, when that subscription
 * has a setup record; otherwise does nothing. Never throws and never waits.
 */
export function emitSetupBillingHint(subscriptionId: string): void {
	try {
		getServiceDb()
			.execute(
				sql`select public.emit_change('billing', NULL, NULL, s.user_id, NULL)
				    from public.pending_org_setups s
				    where s.subscription_id = ${subscriptionId}`,
			)
			.catch((error: unknown) => {
				log.error("[realtime] setup billing hint failed; the sheet reads again when its tab is shown", {
					subscription_id: subscriptionId,
					err: error,
				});
			});
	} catch (error) {
		log.error("[realtime] setup billing hint failed; the sheet reads again when its tab is shown", {
			subscription_id: subscriptionId,
			err: error,
		});
	}
}
