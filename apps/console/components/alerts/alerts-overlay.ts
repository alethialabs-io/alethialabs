"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's overlays live in the URL (alerts final design §4), so Back, Forward, Reload and a
// pasted link restore the exact dialog. Opening a layer PUSHES a history entry; closing the top layer
// removes only its own keys, so the layer under it stays. Drafts, typed values, a test result and a
// newly shown secret never enter the URL.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";

/** Every key an overlay may write, in the order the layers stack (§4). */
export const OVERLAY_KEYS = [
	"alert",
	"new",
	"with",
	"to",
	"rule",
	"recommended",
	"add",
	"type",
	"open",
	"edit",
	"delivery",
	"rotate",
	"confirm",
	"keys",
] as const;

/** One overlay key. */
export type OverlayKey = (typeof OVERLAY_KEYS)[number];

/** A change to the overlay keys: a value sets the key, `null` removes it. */
export type OverlayPatch = Partial<Record<OverlayKey, string | null>>;

/** Reads and writes the page's overlay keys. */
export function useAlertsOverlay() {
	const params = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	/** Applies `patch` to the URL: `push` opens a layer, `replace` changes the current one in place. */
	const go = useCallback(
		(patch: OverlayPatch, mode: "push" | "replace" = "push") => {
			const next = new URLSearchParams(params);
			for (const [key, value] of Object.entries(patch)) {
				if (value === null || value === undefined) next.delete(key);
				else next.set(key, value);
			}
			const qs = next.toString();
			const href = qs ? `${pathname}?${qs}` : pathname;
			if (mode === "push") router.push(href, { scroll: false });
			else router.replace(href, { scroll: false });
		},
		[params, pathname, router],
	);
	/**
	 * Opens a layer from the page itself (the routing map, the list): a new stack, so a key some
	 * earlier layer left behind (`?open=` beside `&rule=`, fidelity re-audit) does not ride along.
	 */
	const start = useCallback(
		(patch: OverlayPatch) => {
			const cleared: OverlayPatch = {};
			for (const key of OVERLAY_KEYS) cleared[key] = null;
			go({ ...cleared, ...patch });
		},
		[go],
	);
	return { get: (key: OverlayKey) => params.get(key), go, start };
}
