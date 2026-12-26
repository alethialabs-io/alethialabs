// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { useSyncExternalStore } from "react";
import type { MaintenanceNotice } from "@/lib/maintenance";

let current: MaintenanceNotice | null = null;
const listeners = new Set<() => void>();

/** Records the maintenance window the realtime handshake carried; null clears it. */
export function setMaintenanceNotice(next: MaintenanceNotice | null): void {
	if (JSON.stringify(next) === JSON.stringify(current)) return;
	current = next;
	for (const listener of listeners) listener();
}

/** Subscribes to changes of the announced window. */
function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The announced maintenance window, as this tab last heard it. The server render has none. */
export function useMaintenanceNotice(): MaintenanceNotice | null {
	return useSyncExternalStore(
		subscribe,
		() => current,
		() => null,
	);
}
