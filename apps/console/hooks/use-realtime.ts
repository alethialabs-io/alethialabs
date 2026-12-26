// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import {
	type ConnectionSnapshot,
	type ConnectionState,
	type ConnectionStore,
	connectionStore,
} from "@/lib/realtime/client/connection-state";

/**
 * How long the stream may be down before the shell says so (SPEC §2 row 17, #10094): a reconnect is
 * usually quicker, and the fallback poll keeps the page current meanwhile, so a shorter wait only
 * puts a banner up and takes it down again.
 */
export const INDICATOR_DELAY_MS = 10_000;

/** What the shell shows about live updates. */
export interface RealtimeConnection {
	state: ConnectionState;
	/** Whether this org's stream has said hello at least once since the shell started it. */
	hasBeenLive: boolean;
	/** True once the stream has been non-live for longer than {@link INDICATOR_DELAY_MS}. */
	noticeable: boolean;
}

/** The server render and hydration always read "connecting since 0", so they agree. */
const SERVER_SNAPSHOT: ConnectionSnapshot = { state: "connecting", since: 0, hasBeenLive: false };

/**
 * The org stream's connection state for the shell's indicator (#6115, ADR 0005 §10 R7). A blip
 * shorter than ten seconds is not reported; a terminal state (signed out) is reported at once.
 */
export function useRealtimeConnection(store: ConnectionStore = connectionStore): RealtimeConnection {
	const snapshot = useSyncExternalStore(store.subscribe, store.get, () => SERVER_SNAPSHOT);
	const [elapsed, setElapsed] = useState<{ since: number; done: boolean }>({ since: -1, done: false });

	useEffect(() => {
		if (snapshot.state === "live") return;
		const remaining = Math.max(0, snapshot.since + INDICATOR_DELAY_MS - Date.now());
		const timer = setTimeout(() => setElapsed({ since: snapshot.since, done: true }), remaining);
		return () => clearTimeout(timer);
	}, [snapshot.state, snapshot.since]);

	const waited = elapsed.done && elapsed.since === snapshot.since;
	const noticeable =
		snapshot.state === "signed-out" || (snapshot.state !== "live" && snapshot.state !== "removed" && waited);
	return { state: snapshot.state, hasBeenLive: snapshot.hasBeenLive, noticeable };
}
