// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { useSystemBanner } from "@repo/ui/system-banner";
import { useTranslations } from "next-intl";
import { useCallback, useState, useSyncExternalStore } from "react";
import { useVersionSkew } from "@/lib/actions/version-skew";

/** The session-storage key that hides the new-version banner for the rest of this tab's session. */
export const NEW_VERSION_DISMISSED_KEY = "alethia.banner.new-version.dismissed";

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
	try {
		return window.sessionStorage.getItem(NEW_VERSION_DISMISSED_KEY) === "1";
	} catch {
		return false;
	}
}

/**
 * The shell's system-wide conditions, raised into the one banner slot (SPEC §2 rows 16 and 19, §5.6):
 *
 * - **offline** while the browser reports no connection. It clears itself; nothing announces "back
 *   online". While it holds, a failed click says "nothing was sent" and offers no Retry, because the
 *   banner owns the condition.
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
		try {
			window.sessionStorage.setItem(NEW_VERSION_DISMISSED_KEY, "1");
		} catch {
			// No storage: it is still hidden for as long as this page lives.
		}
		setDismissed(true);
	}, []);

	useSystemBanner("offline", offline ? { message: t("offline") } : null);
	useSystemBanner(
		"new-version",
		skewed && !dismissed
			? { message: t("newVersion"), action: { label: t("reload"), onSelect: reload }, onDismiss: dismiss }
			: null,
	);
	return null;
}
