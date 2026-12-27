// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan gate at emit time (alerts SPEC D5). An organization whose plan no longer includes alerting
// (a Pro plan that lapsed, a gift that ended, a downgrade) keeps its rules but stops sending: the
// console already renders the page read-only for it, and this is the half that makes the read-only
// page true. The decision is made where an event is delivered, not where a rule is read, so a rule
// kept from a paid month cannot keep paging after it.
//
// The owners and admins are told once, through the built-in rule: the first event that would have
// been sent raises "Alerts paused by the plan", which emails them and shows in Open now and the bell.
// Further events only bump that alert. When the plan includes alerting again, the next event resolves
// it and sending resumes.
//
// Two choices worth stating:
//   · It FAILS OPEN. When the plan cannot be read (a billing read failing), the event is delivered: a
//     production page lost to a billing hiccup costs more than one message an unpaid org received.
//   · The answer is cached per organization for a minute, so an incident's burst of events reads the
//     plan once. A plan change therefore takes up to a minute to reach sending, in either direction.

import { getEnterprise } from "@/lib/enterprise";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { log } from "@/lib/observability/log";
import { resolveAlert } from "./lifecycle";
import { ALERTING_PAUSED_KEY } from "./signals";

/** How long one organization's answer is reused, in milliseconds. */
export const PLAN_GATE_TTL_MS = 60_000;

/** The condition's subject: one per organization. */
export const PLAN_SUBJECT = "org:plan";

const cache = new Map<string, { entitled: boolean; at: number }>();

/** Forgets every cached answer. For tests, and for a plan change made in this process. */
export function forgetPlanGate(orgId?: string): void {
	if (orgId) cache.delete(orgId);
	else cache.clear();
}

/** Reads whether the organization's plan includes alerting now; true when it cannot be read. */
async function readEntitled(orgId: string): Promise<boolean> {
	const resolve = getEnterprise()?.resolveEntitlements;
	if (!resolve) return COMMUNITY_ENTITLEMENTS.alerting;
	try {
		return (await resolve(orgId)).alerting;
	} catch (err) {
		log.error("[alerts] could not read the plan; delivering anyway", { org_id: orgId, err });
		return true;
	}
}

/**
 * Whether the organization may be sent alerts now. On a fresh read it also moves the built-in
 * "Alerts paused by the plan" condition: raised (owners and admins emailed once) when the plan does
 * not include alerting, resolved when it does again. Never throws.
 */
export async function alertingAllowed(orgId: string, now: number = Date.now()): Promise<boolean> {
	const hit = cache.get(orgId);
	if (hit && now - hit.at < PLAN_GATE_TTL_MS) return hit.entitled;
	const entitled = await readEntitled(orgId);
	cache.set(orgId, { entitled, at: now });
	if (entitled) {
		// At most once a minute per organization: an update that matches no open alert is cheap.
		await resolveAlert(orgId, ALERTING_PAUSED_KEY, PLAN_SUBJECT);
	} else {
		// Imported at call time: the built-in rule's email path is heavy, and only a gated org needs it.
		const { raiseBuiltinProblem } = await import("./builtin");
		await raiseBuiltinProblem({
			orgId,
			signal: ALERTING_PAUSED_KEY,
			subjectKey: PLAN_SUBJECT,
			severity: "warning",
			context: {
				title: "Alerts paused: your plan no longer includes alerting",
				summary:
					"Alethia stopped sending alerts to your destinations because the organization's plan changed. Your rules and destinations are kept, and sending starts again as soon as the plan includes alerting.",
				resource_type: "organization",
				resource_id: orgId,
			},
		});
	}
	return entitled;
}
