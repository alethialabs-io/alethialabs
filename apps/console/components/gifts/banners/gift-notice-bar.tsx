"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shell's gift notice (#8004, gift-design SPEC §4), under the topbar on every org page: Pro is
// running out, Pro ended, or this member is read-only. What to show is decided on the server
// (lib/gifts/banner.ts); this only draws it and remembers a dismissal.
//
// DISMISSAL IS A PER-VIEWER CONVENIENCE, kept in this browser: the quiet ending banner hides for
// 3 days, the ended banner for the rest of its 14. The last-day banner and the read-only strip
// cannot be dismissed. A browser that cannot store anything simply shows the banner again.

import { AlethiaMark } from "@repo/brand/lockup";
import { X } from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Button } from "@repo/ui/button";
import { cn } from "@repo/ui/utils";
import type { GiftNotice } from "@/lib/gifts/banner";
import { globalHref } from "@/lib/routing";
import { useNoticeCopy } from "./gift-notice-copy";

/** How long a dismissal lasts, by banner. */
const DISMISS_MS = { ending: 3 * 86_400_000, ended: 14 * 86_400_000 } as const;

/** The storage key a dismissal of `notice` is kept under: one per notice and end date. */
function dismissKey(notice: Extract<GiftNotice, { kind: "ending" | "ended" }>): string {
	return `alethia:gift-notice:${notice.kind}:${notice.kind === "ending" ? notice.endsAt : notice.endedAt}`;
}

/** Whether `key` was dismissed within `windowMs`. A storage that throws reads as never dismissed. */
function wasDismissed(key: string, windowMs: number): boolean {
	try {
		const at = Number(window.localStorage.getItem(key));
		return Number.isFinite(at) && at > 0 && Date.now() - at < windowMs;
	} catch {
		return false;
	}
}

/** Records a dismissal of `key` now; a storage that throws only means it shows again next time. */
function recordDismissal(key: string): void {
	try {
		window.localStorage.setItem(key, String(Date.now()));
	} catch {
		// Nothing to keep it in: the banner comes back on the next page load.
	}
}

/** Nothing to subscribe to: a dismissal elsewhere does not need to reach this tab. */
const subscribeNever = () => () => {};

/** The billing page that keeps or restores Pro, opened with the plan sheet. */
function keepHref(orgSlug: string): string {
	return `${globalHref(orgSlug, "settings/billing")}?keep=pro`;
}

/** One banner row: the mark, the sentence, and its actions. */
function Bar({ strong, label, children, actions }: { strong: boolean; label: string; children: ReactNode; actions?: ReactNode }) {
	return (
		<div
			role={strong ? "alert" : "status"}
			aria-label={label}
			data-slot="gift-notice"
			className={cn(
				"flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5 sm:px-6",
				strong ? "border-foreground bg-surface-sunken" : "border-border bg-surface",
			)}
		>
			<AlethiaMark size={18} aria-hidden className="shrink-0 text-text-primary" />
			<p className="min-w-0 flex-1 text-ui-md text-text-secondary">{children}</p>
			{actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
		</div>
	);
}

/** The dismiss button on a quiet banner. */
function Dismiss({ onDismiss }: { onDismiss: () => void }) {
	const words = useNoticeCopy();
	return (
		<Button type="button" variant="ghost" size="icon-sm" aria-label={words.dismiss} onClick={onDismiss}>
			<X aria-hidden />
		</Button>
	);
}

/** The gift notice for this org, or nothing. */
export function GiftNoticeBar({ notice, orgSlug }: { notice: GiftNotice | null; orgSlug: string }) {
	const words = useNoticeCopy();
	const [dismissedNow, setDismissedNow] = useState(false);
	const [showWhat, setShowWhat] = useState(false);
	const dismissible = notice !== null && notice.kind !== "read_only" && !(notice.kind === "ending" && notice.strong);
	const key = notice && notice.kind !== "read_only" ? dismissKey(notice) : null;
	const windowMs = notice && notice.kind !== "read_only" ? DISMISS_MS[notice.kind] : 0;
	// Read after hydration: the server cannot see this browser's storage, so both render the banner.
	const dismissedBefore = useSyncExternalStore(
		subscribeNever,
		() => (dismissible && key ? wasDismissed(key, windowMs) : false),
		() => false,
	);
	if (!notice || dismissedNow || dismissedBefore) return null;

	/** Hides the banner and remembers it. */
	const dismiss = () => {
		if (key) recordDismissal(key);
		setDismissedNow(true);
	};

	if (notice.kind === "read_only") {
		return (
			<Bar strong={false} label={words.readOnlyTitle}>
				<b className="font-medium text-text-primary">{words.readOnlyTitle}</b> · {words.readOnlyMember(notice.orgName)}
			</Bar>
		);
	}

	if (notice.kind === "ending") {
		// Keep Pro (#8019) opens Billing with the Keep Pro dialog (`?keep=pro`).
		const keep = notice.canKeep ? (
			<Button size="sm" nativeButton={false} render={<a href={keepHref(orgSlug)} />}>
				{words.keepPro}
			</Button>
		) : (
			<span className="text-ui-sm text-text-tertiary">{words.askOwner}</span>
		);
		return notice.strong ? (
			<Bar strong label={words.endsTomorrow} actions={keep}>
				<b className="font-medium text-text-primary">{words.endsTomorrow}</b> · {words.endsTomorrowBody(notice.orgName)}
			</Bar>
		) : (
			<Bar
				strong={false}
				label={words.endsOn(words.day(notice.endsAt))}
				actions={
					<>
						{keep}
						<Dismiss onDismiss={dismiss} />
					</>
				}
			>
				<b className="font-medium text-text-primary">{words.endsOn(words.day(notice.endsAt))}</b> · {words.endsOnBody(notice.orgName)}
			</Bar>
		);
	}

	return (
		<div>
			<Bar
				strong={false}
				label={words.endedTitle(notice.orgName)}
				actions={
					<>
						{notice.canRestore ? (
							<Button size="sm" nativeButton={false} render={<a href={keepHref(orgSlug)} />}>
								{words.restorePro}
							</Button>
						) : null}
						<Button size="sm" variant="ghost" aria-expanded={showWhat} onClick={() => setShowWhat((v) => !v)}>
							{words.whatsReadOnly}
						</Button>
						<Dismiss onDismiss={dismiss} />
					</>
				}
			>
				<b className="font-medium text-text-primary">{words.endedTitle(notice.orgName)}</b> {words.endedBody}
			</Bar>
			{showWhat ? (
				<ul className="space-y-1 border-b border-border bg-surface px-4 py-3 text-ui-sm text-text-secondary sm:px-6">
					{words.readOnlyItems.map((item) => (
						<li key={item}>{item}</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
