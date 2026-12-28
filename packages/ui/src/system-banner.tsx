"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one place a SYSTEM-WIDE condition is stated (SPEC §5.6; #10094): offline, a new version, a
// maintenance window, live updates paused. One slot, one banner at a time, by priority; a lower one
// waits rather than stacking. It sits in the document flow above the top bar and pushes the content
// down, so it covers nothing and needs no z-index.
//
// The slot's `role="status"` region exists from the first render, so the banner's sentence is
// announced politely when it appears. Nothing announces a condition clearing ("back online"): the
// banner simply goes.

import { XIcon } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import { Button } from "./button";
import { useUiWords } from "./ui-words";
import { cn } from "./utils";

/** The conditions the slot knows, highest priority first (SPEC §5.6). */
export const BANNER_PRIORITY = [
	"maintenance-active",
	"offline",
	"new-version",
	"maintenance-scheduled",
	"live-paused",
] as const;

/** One of the conditions the slot can show. */
export type BannerKind = (typeof BANNER_PRIORITY)[number];

/** What a condition shows while it holds. */
export interface BannerCondition {
	/** One sentence stating the fact, one on its effect or the next step. */
	message: string;
	/** At most one action, e.g. Reload. */
	action?: { label: string; onSelect: () => void };
	/** Makes it dismissible (new version, a scheduled window). Omit for one that must stay. */
	onDismiss?: () => void;
}

const conditions = new Map<BannerKind, BannerCondition>();
const listeners = new Set<() => void>();
let snapshot: { kind: BannerKind; condition: BannerCondition } | null = null;

/** Recomputes the winning condition and tells every subscriber. */
function publish(): void {
	snapshot = null;
	for (const kind of BANNER_PRIORITY) {
		const condition = conditions.get(kind);
		if (condition) {
			snapshot = { kind, condition };
			break;
		}
	}
	for (const listener of listeners) listener();
}

/** Raises a condition, or clears it with `null`. The slot shows the highest-priority one raised. */
export function setSystemBanner(kind: BannerKind, condition: BannerCondition | null): void {
	if (condition) conditions.set(kind, condition);
	else conditions.delete(kind);
	publish();
}

/** The condition the slot shows now, or null. */
export function useCurrentSystemBanner(): { kind: BannerKind; condition: BannerCondition } | null {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => snapshot,
		() => null,
	);
}

/**
 * Registers a condition for as long as the calling component passes one; `null`, or unmounting, clears
 * it. The component that detects a condition owns it.
 */
export function useSystemBanner(kind: BannerKind, condition: BannerCondition | null): void {
	const message = condition?.message ?? null;
	const action = condition?.action;
	const onDismiss = condition?.onDismiss;
	useEffect(() => {
		if (message === null) {
			setSystemBanner(kind, null);
			return;
		}
		setSystemBanner(kind, { message, action, onDismiss });
		return () => setSystemBanner(kind, null);
	}, [kind, message, action, onDismiss]);
}

/** The slot: mount once, in the shell, above the top bar. Height 36 px, the main column's full width. */
export function SystemBannerSlot({ className }: { className?: string }) {
	const words = useUiWords();
	const current = useCurrentSystemBanner();
	return (
		<div role="status" data-slot="system-banner" data-kind={current?.kind} className={className}>
			{current ? (
				<div
					className={cn(
						"flex min-h-9 items-center gap-3 border-b border-border bg-card px-4 text-ui-md text-text-primary",
					)}
				>
					<span aria-hidden="true" className="vx-status vx-status--caution">
						<span className="vx-status__dot" />
					</span>
					<span className="min-w-0 flex-1">{current.condition.message}</span>
					{current.condition.action ? (
						<Button type="button" variant="outline" size="xs" onClick={current.condition.action.onSelect}>
							{current.condition.action.label}
						</Button>
					) : null}
					{current.condition.onDismiss ? (
						<button
							type="button"
							data-slot="system-banner-dismiss"
							aria-label={words.dismiss}
							onClick={current.condition.onDismiss}
							className="flex size-6 shrink-0 items-center justify-center rounded-md text-text-tertiary hover:bg-accent hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
						>
							<XIcon aria-hidden="true" className="size-3.5" />
						</button>
					) : null}
				</div>
			) : null}
		</div>
	);
}
