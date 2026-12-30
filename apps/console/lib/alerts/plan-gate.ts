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
// Three choices worth stating:
//   · When the answer cannot be read (the resolver rejecting: a billing or entitlements-ledger read
//     failing), the LAST ANSWER this process read for the organization stands, however old. So an org
//     staff switched off stays off through a database blip, and a paying org keeps its pages. Only an
//     org this process has never read is delivered to on an error (fail open). Failing CLOSED there was
//     considered and refused: it would drop a paying org's production pages during a blip, which today's
//     code does not do, and it would email its owners "your plan no longer includes alerting", which is
//     false. An error never raises or resolves "Alerts paused by the plan".
//     The cost of that one fail-open case: a process that starts (a deploy, a restart) while the
//     resolver is failing has no last answer, so it delivers, a switched-off org included, until its
//     first good read. That is bounded by the outage itself.
//   · The answer is cached per organization for a minute, so an incident's burst of events reads the
//     plan once.
//   · A change is pushed, not waited for: every write to the billing record or the entitlements ledger
//     NOTIFYs the `billing` topic (programmables.sql), and {@link listenForPlanChanges}, started at
//     boot, drops that organization's answer in this process when it hears one. A staff switch-off
//     therefore reaches every console process within the LISTEN's delivery time. The minute is the
//     bound only when a notice is missed (a LISTEN reconnect drops every answer, as the change bus
//     resyncs every stream) and for a grant whose window opens or closes by the clock alone.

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

/**
 * Reads whether the organization's entitlements include alerting now. Null when they cannot be read
 * (the caller then keeps its last answer; see the header).
 */
async function readEntitled(orgId: string): Promise<boolean | null> {
	const resolve = getEnterprise()?.resolveEntitlements;
	if (!resolve) return COMMUNITY_ENTITLEMENTS.alerting;
	try {
		return (await resolve(orgId)).alerting;
	} catch (err) {
		log.error("[alerts] could not read the plan; keeping the last answer", { org_id: orgId, err });
		return null;
	}
}

let stopListening: (() => void) | null = null;

/**
 * Drops an organization's cached answer in this process whenever its billing record or its
 * entitlements-ledger grants change (the `billing` topic), and every answer when the LISTEN reconnects
 * (notices may have been missed). Started once per process at boot (instrumentation.ts); answers how
 * to stop it. The transport is imported here, so loading this file opens no connection.
 */
export function listenForPlanChanges(): () => void {
	if (stopListening) return stopListening;
	let stopped = false;
	let untap: (() => void) | null = null;
	let unreconnect: (() => void) | null = null;
	void import("@/lib/realtime")
		.then(({ getChangeTransport }) => {
			if (stopped) return;
			const transport = getChangeTransport();
			untap = transport.tap((value) => {
				if (value.kind === "change" && value.t === "billing" && value.o !== null) forgetFresh(value.o);
			});
			unreconnect = transport.onReconnect(() => forgetFresh());
		})
		.catch((err) => log.error("[alerts] could not listen for plan changes; answers live a minute", { err }));
	stopListening = () => {
		stopped = true;
		untap?.();
		unreconnect?.();
		stopListening = null;
	};
	return stopListening;
}

/**
 * Marks an organization's answer (or every answer) as due for a fresh read, KEEPING it as the answer
 * an unreadable read falls back to. Unlike {@link forgetPlanGate}, which drops it.
 */
function forgetFresh(orgId?: string): void {
	if (orgId) {
		const hit = cache.get(orgId);
		if (hit) cache.set(orgId, { entitled: hit.entitled, at: Number.NEGATIVE_INFINITY });
		return;
	}
	for (const [id, hit] of cache) cache.set(id, { entitled: hit.entitled, at: Number.NEGATIVE_INFINITY });
}

/**
 * Whether the organization may be sent alerts now. On a fresh read it also moves the built-in
 * "Alerts paused by the plan" condition: raised (owners and admins emailed once) when the plan does
 * not include alerting, resolved when it does again. Never throws.
 */
export async function alertingAllowed(orgId: string, now: number = Date.now()): Promise<boolean> {
	const hit = cache.get(orgId);
	if (hit && now - hit.at < PLAN_GATE_TTL_MS) return hit.entitled;
	const read = await readEntitled(orgId);
	// Unreadable: the last answer stands (and is asked again next time); none yet, deliver.
	if (read === null) return hit ? hit.entitled : true;
	const entitled = read;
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
