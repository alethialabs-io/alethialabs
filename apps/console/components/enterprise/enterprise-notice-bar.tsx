"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shell's Enterprise notice (#8255, artboard d of the 2026-11-30 sign-off): one thin bar above every
// org page for a pilot, a contract's end and its grace, and a view-only member after it. What to show is
// decided on the server (lib/enterprise-plan/notice.ts); this only draws it and remembers a dismissal.
//
// TWO WEIGHTS. Calm (the raised surface) while there is time; solid ink in the last 7 days and through a
// grace. Only a calm bar can be dismissed, and a dismissal is a per-viewer convenience kept in this
// browser for 7 days: a browser that cannot store anything simply shows the bar again.
//
// It sits in the same slot as the gift notice (components/gifts/banners/gift-notice-bar.tsx) and draws
// the same way, so the shell never shows two bars: the `[org]` layout passes one or the other.

import { X } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import type { EnterpriseNotice } from "@/lib/enterprise-plan/notice";
import { globalHref } from "@/lib/routing";
import { Button } from "@repo/ui/button";
import { cn } from "@repo/ui/utils";
import { dayCount, ENTERPRISE, enterpriseDay, planName } from "./enterprise-copy";

/** How long a dismissal of a calm bar lasts. */
const DISMISS_MS = 7 * 86_400_000;

/** The storage key a dismissal is kept under: one per notice kind and end date. */
function dismissKey(notice: EnterpriseNotice): string | null {
	if (notice.kind === "pilot" || notice.kind === "contract_ending") return `alethia:enterprise-notice:${notice.kind}:${notice.endsAt}`;
	return null;
}

/** Whether `key` was dismissed within the window. A storage that throws reads as never dismissed. */
export function wasDismissed(key: string): boolean {
	try {
		const at = Number(window.localStorage.getItem(key));
		return Number.isFinite(at) && at > 0 && Date.now() - at < DISMISS_MS;
	} catch {
		return false;
	}
}

/** Records a dismissal of `key` now; a storage that throws only means the bar shows again. */
export function recordDismissal(key: string): void {
	try {
		window.localStorage.setItem(key, String(Date.now()));
	} catch {
		// Nothing to keep it in: the bar comes back on the next page load.
	}
}

/** Nothing to subscribe to: a dismissal elsewhere does not need to reach this tab. */
export const subscribeNever = () => () => {};

/**
 * One bar: the sentence, then its actions. `ink` is the strong weight. Exported for the license notice
 * bar (components/settings/license/license-notice-bar.tsx), which draws in the same slot and weights.
 */
export function Bar({ ink, title, children, actions }: { ink: boolean; title: string; children: ReactNode; actions?: ReactNode }) {
	return (
		<div
			role="status"
			data-slot="enterprise-notice"
			data-weight={ink ? "strong" : "calm"}
			className={cn(
				"flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2.5 text-ui-md sm:px-6",
				ink ? "border-ink bg-ink text-ink-foreground" : "border-border-strong bg-surface-raised text-text-secondary",
			)}
		>
			<p className="min-w-0 flex-1">
				<strong className={cn("font-semibold", ink ? "text-ink-foreground" : "text-text-primary")}>{title}</strong> {children}
			</p>
			{actions ? <div className="flex shrink-0 flex-wrap items-center gap-3">{actions}</div> : null}
		</div>
	);
}

/** A text link in the bar, in the bar's own ink. */
export function BarLink({ href, ink, children }: { href: string; ink: boolean; children: ReactNode }) {
	const className = cn("font-medium underline underline-offset-[3px]", ink ? "text-ink-foreground" : "text-text-primary");
	return href.startsWith("mailto:") ? (
		<a href={href} className={className}>
			{children}
		</a>
	) : (
		<Link href={href} className={className}>
			{children}
		</Link>
	);
}

/** The Enterprise notice for this org, or nothing. */
export function EnterpriseNoticeBar({ notice, orgSlug }: { notice: EnterpriseNotice | null; orgSlug: string }) {
	const [dismissedNow, setDismissedNow] = useState(false);
	const dismissible = notice !== null && (notice.kind === "pilot" || notice.kind === "contract_ending") && !notice.strong;
	const key = notice && dismissible ? dismissKey(notice) : null;
	// Read after hydration: the server cannot see this browser's storage, so both render the bar.
	const dismissedBefore = useSyncExternalStore(subscribeNever, () => (key ? wasDismissed(key) : false), () => false);
	if (!notice || dismissedNow || dismissedBefore) return null;

	/** Hides the bar and remembers it. */
	const dismiss = () => {
		if (key) recordDismissal(key);
		setDismissedNow(true);
	};
	const dismissButton = dismissible ? (
		<Button type="button" variant="ghost" size="icon-sm" aria-label={ENTERPRISE.dismiss} onClick={dismiss}>
			<X aria-hidden />
		</Button>
	) : null;

	switch (notice.kind) {
		case "pilot": {
			const lead = (
				<BarLink href={`mailto:${notice.accountLead}`} ink={notice.strong}>
					{ENTERPRISE.contactLead}
				</BarLink>
			);
			if (notice.strong) {
				return (
					<Bar ink title={ENTERPRISE.pilotEndsIn(dayCount(notice.daysLeft))} actions={lead}>
						{ENTERPRISE.pilotEndsInBody(enterpriseDay(notice.endsAt))}
					</Bar>
				);
			}
			const paid = notice.returnsTo === "community" ? null : planName(notice.returnsTo);
			return (
				<Bar
					ink={false}
					title={ENTERPRISE.pilotNotice(dayCount(notice.daysLeft))}
					actions={
						<>
							{lead}
							{dismissButton}
						</>
					}
				>
					{ENTERPRISE.pilotNoticeBody(enterpriseDay(notice.endsAt), paid)}
				</Bar>
			);
		}
		case "pilot_grace":
			return (
				<Bar
					ink
					title={ENTERPRISE.pilotEndedNotice(enterpriseDay(notice.endedAt))}
					actions={
						<BarLink href={`mailto:${notice.accountLead}`} ink>
							{ENTERPRISE.contactLead}
						</BarLink>
					}
				>
					{ENTERPRISE.pilotEndedNoticeBody(enterpriseDay(notice.featuresUntil), planName(notice.returnsTo))}
				</Bar>
			);
		case "contract_ending": {
			const lead = (
				<BarLink href={`mailto:${notice.accountLead}`} ink={notice.strong}>
					{ENTERPRISE.contactLead}
				</BarLink>
			);
			if (notice.strong) {
				return (
					<Bar ink title={ENTERPRISE.contractEndsIn(dayCount(notice.daysLeft), enterpriseDay(notice.endsAt))} actions={lead}>
						{ENTERPRISE.contractEndsInBody}
					</Bar>
				);
			}
			return (
				<Bar
					ink={false}
					title={ENTERPRISE.contractEndsOn(enterpriseDay(notice.endsAt))}
					actions={
						<>
							{lead}
							{dismissButton}
						</>
					}
				>
					{ENTERPRISE.contractEndsOnBody(dayCount(notice.daysLeft))}
				</Bar>
			);
		}
		case "contract_grace":
			return (
				<Bar
					ink
					title={ENTERPRISE.contractGrace}
					actions={
						notice.canRenew ? (
							<BarLink href={globalHref(orgSlug, "settings/billing")} ink>
								{ENTERPRISE.renew}
							</BarLink>
						) : (
							<span>{ENTERPRISE.askOwner}</span>
						)
					}
				>
					{ENTERPRISE.contractGraceBody(enterpriseDay(notice.hobbyAt))}
				</Bar>
			);
		case "read_only":
			return (
				<Bar ink={false} title={ENTERPRISE.readOnlyNotice}>
					{ENTERPRISE.readOnlyNoticeBody(enterpriseDay(notice.hobbyAt))}
				</Bar>
			);
	}
}
