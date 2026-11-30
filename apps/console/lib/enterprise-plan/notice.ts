// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shell's Enterprise notice (#8255, artboard d of the 2026-11-30 sign-off): one thin bar above every
// org page while a pilot runs, before a contract ends, through its grace, and for a view-only member
// after it. Decided here from the org's standing (./standing.ts) and who is looking; drawn by
// components/enterprise/enterprise-notice-bar.tsx. Read by the `[org]` layout, once per request.
//
// WHO SEES WHAT (the artboard's captions).
//   pilot running        everyone; quiet and dismissible while more than 7 days are left, strong after
//   pilot grace          everyone; strong
//   contract ending      owners and billing admins (the billing permission) from 60 days out; quiet
//                        and dismissible until the last 7 days, strong in them
//   contract grace       everyone; strong. Billing admins get the Renew link, everyone else who to ask
//   after grace          a view-only member: they can look, not change (the scope's own `readOnly`)

import { DAY_MS } from "./constants";
import type { EnterpriseStanding } from "./standing";
import type { BillingPlan } from "@/lib/db/schema/enums";

/** How many days before an end the notice turns strong and cannot be dismissed. */
const STRONG_NOTICE_DAYS = 7;

/** How many days before a contract's end its admins are told. */
const CONTRACT_NOTICE_DAYS = 60;

/** The notice the shell shows, or none. Every instant is an ISO string. */
export type EnterpriseNotice =
	| { kind: "pilot"; strong: boolean; endsAt: string; daysLeft: number; returnsTo: BillingPlan; accountLead: string }
	| { kind: "pilot_grace"; endedAt: string; featuresUntil: string; returnsTo: BillingPlan; accountLead: string }
	| { kind: "contract_ending"; strong: boolean; endsAt: string; daysLeft: number; accountLead: string }
	| { kind: "contract_grace"; hobbyAt: string; canRenew: boolean }
	| { kind: "read_only"; hobbyAt: string };

/** Who is looking: whether they hold the billing permission, and whether the scope made them view-only. */
export interface NoticeViewer {
	canManageBilling: boolean;
	readOnly: boolean;
}

/** Whole days from `now` to `at`, rounded up; never below 0. */
function daysUntil(at: string, now: Date): number {
	return Math.max(0, Math.ceil((new Date(at).getTime() - now.getTime()) / DAY_MS));
}

/** Which notice `standing` calls for, for `viewer`, at `now`. */
export function enterpriseNoticeFor(standing: EnterpriseStanding, viewer: NoticeViewer, now: Date): EnterpriseNotice | null {
	switch (standing.kind) {
		case "pilot": {
			if (standing.phase === "grace") {
				return {
					kind: "pilot_grace",
					endedAt: standing.endsAt,
					featuresUntil: standing.graceEndsAt,
					returnsTo: standing.returnsTo,
					accountLead: standing.accountLead,
				};
			}
			const daysLeft = daysUntil(standing.endsAt, now);
			return {
				kind: "pilot",
				strong: daysLeft <= STRONG_NOTICE_DAYS,
				endsAt: standing.endsAt,
				daysLeft,
				returnsTo: standing.returnsTo,
				accountLead: standing.accountLead,
			};
		}
		case "active": {
			if (!viewer.canManageBilling) return null;
			const daysLeft = daysUntil(standing.endsAt, now);
			if (daysLeft > CONTRACT_NOTICE_DAYS) return null;
			return {
				kind: "contract_ending",
				strong: daysLeft <= STRONG_NOTICE_DAYS,
				endsAt: standing.endsAt,
				daysLeft,
				accountLead: standing.accountLead,
			};
		}
		case "grace":
			return { kind: "contract_grace", hobbyAt: standing.hobbyAt, canRenew: viewer.canManageBilling };
		case "ended":
			return viewer.readOnly ? { kind: "read_only", hobbyAt: standing.hobbyAt } : null;
		default:
			return null;
	}
}
