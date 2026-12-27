// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// Whether the running server is a newer build than this page (feedback system, #10094; SPEC §5.2).
//
// A deploy mid-session turns the next server action call into a rejection the browser cannot tell
// from a network failure, and it used to read "We couldn't confirm that change", which blames the
// network for a deployment. The realtime connection's handshake carries the server's build id; when it
// differs from the build this page was rendered by, the realtime runtime marks the skew here. A failed
// call made while skewed is the `stale-client` kind, which says "Alethia was updated. Reload", and the
// system banner offers the reload. Nothing polls (`check:no-polling`): the comparison rides the
// connection that already exists.

import { useSyncExternalStore } from "react";

let skewed = false;
const listeners = new Set<() => void>();

/** Records whether the server's build differs from this page's. Idempotent. */
export function markVersionSkew(value: boolean): void {
	if (skewed === value) return;
	skewed = value;
	for (const listener of listeners) listener();
}

/** True once the server has been seen running a different build from this page's. */
export function isVersionSkewed(): boolean {
	return skewed;
}

/** {@link isVersionSkewed} as React state. */
export function useVersionSkew(): boolean {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => skewed,
		() => false,
	);
}
