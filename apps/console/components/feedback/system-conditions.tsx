// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { useSystemBanner } from "@repo/ui/system-banner";
import { useTranslations } from "next-intl";
import { useCallback, useState, useSyncExternalStore } from "react";
import { formatDate, formatMinutes } from "@repo/format";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useVersionSkew } from "@/lib/actions/version-skew";
import { useMaintenanceNotice } from "@/lib/maintenance-store";

/** The session-storage key that hides the new-version banner for the rest of this tab's session. */
export const NEW_VERSION_DISMISSED_KEY = "alethia.banner.new-version.dismissed";

/** The session-storage key holding the start of the scheduled window this tab set aside. */
export const MAINTENANCE_DISMISSED_KEY = "alethia.banner.maintenance.dismissed";

/** Subscribes to the browser's online and offline events. */
function subscribeOnline(listener: () => void): () => void {
	window.addEventListener("online", listener);
	window.addEventListener("offline", listener);
	return () => {
		window.removeEventListener("online", listener);
		window.removeEventListener("offline", listener);
	};
}

/** True while the browser reports no connection. The server render, which cannot know, says online. */
export function useBrowserOffline(): boolean {
	return useSyncExternalStore(
		subscribeOnline,
		() => navigator.onLine === false,
		() => false,
	);
}

/** Whether this tab's session already set the new-version banner aside. Storage failures read as "no". */
function readDismissed(): boolean {
	return readSession(NEW_VERSION_DISMISSED_KEY) === "1";
}

/** Reads one session-storage value; a browser without storage reads as nothing stored. */
function readSession(key: string): string | null {
	try {
		return window.sessionStorage.getItem(key);
	} catch {
		return null;
	}
}

/** Writes one session-storage value; without storage the choice lasts as long as the page. */
function writeSession(key: string, value: string): void {
	try {
		window.sessionStorage.setItem(key, value);
	} catch {
		// No storage: the caller's own state still hides it for as long as this page lives.
	}
}

/**
 * The shell's system-wide conditions, raised into the one banner slot (SPEC §2 rows 16 and 19, §5.6):
 *
 * - **offline** while the browser reports no connection. It clears itself; nothing announces "back
 *   online". While it holds, a failed click says "nothing was sent" and offers no Retry, because the
 *   banner owns the condition.
 * - **maintenance** as the realtime handshake announces it (`lib/maintenance.ts`): a scheduled window
 *   (dismissible for the tab's session) or one in progress (not dismissible).
 * - **new version** once the realtime handshake has seen the server run a different build from this
 *   page (`lib/actions/version-skew.ts`). Reload is its action; it can be set aside for the rest of the
 *   tab's session, and what was typed stays on the page until the reload.
 *
 * "Live updates paused" is raised by `RealtimeMount`, which owns the stream. Mount this once, in the
 * shell. It renders nothing itself: `SystemBannerSlot` does.
 */
export function SystemConditions() {
	const t = useTranslations("shell.banner");
	const offline = useBrowserOffline();
	const skewed = useVersionSkew();
	const [dismissed, setDismissed] = useState(readDismissed);

	const reload = useCallback(() => window.location.reload(), []);
	const dismiss = useCallback(() => {
		writeSession(NEW_VERSION_DISMISSED_KEY, "1");
		setDismissed(true);
	}, []);

	const locale = useFormatLocale();
	const maintenance = useMaintenanceNotice();
	// A scheduled window set aside stays aside for this tab's session, until another window is announced.
	const [setAside, setSetAside] = useState(() => readSession(MAINTENANCE_DISMISSED_KEY));
	const scheduledAt = maintenance?.state === "scheduled" ? (maintenance.startsAt ?? null) : null;
	const dismissScheduled = useCallback(() => {
		if (!scheduledAt) return;
		writeSession(MAINTENANCE_DISMISSED_KEY, scheduledAt);
		setSetAside(scheduledAt);
	}, [scheduledAt]);

	useSystemBanner(
		"maintenance-active",
		maintenance?.state === "active" ? { message: t("maintenanceActive") } : null,
	);
	useSystemBanner(
		"maintenance-scheduled",
		scheduledAt && setAside !== scheduledAt
			? {
					message:
						maintenance?.minutes === undefined
							? t("maintenanceScheduled", { when: formatDate(scheduledAt, "datetime", undefined, locale) })
							: t("maintenanceScheduledFor", {
									when: formatDate(scheduledAt, "datetime", undefined, locale),
									duration: formatMinutes(maintenance.minutes, locale),
								}),
					onDismiss: dismissScheduled,
				}
			: null,
	);
	useSystemBanner("offline", offline ? { message: t("offline") } : null);
	useSystemBanner(
		"new-version",
		skewed && !dismissed
			? { message: t("newVersion"), action: { label: t("reload"), onSelect: reload }, onDismiss: dismiss }
			: null,
	);
	return null;
}
