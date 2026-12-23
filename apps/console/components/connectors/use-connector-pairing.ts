"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector auto-pairing, the sheet's half (lib/connectors/pairing.ts has the design).
//
// When a connect sheet shows its setup command, this mints a one-time pairing code and hands back
// the `--pair <code>` arguments to put in it. The setup script sends the ids it created back with that
// code; the redeem fires a `connectors` hint to this person's streams in this org, which invalidates
// `connectors.pairing` (lib/query/topics.ts lists `orpc.connectors.key()`), and the query re-reads
// the pairing. When it reads `received`, `onValues` fills the form — once per pairing. No poll: the
// only timer here is the one deadline at which the code stops working, and it reads no data.
//
// Pairing is a convenience. When the deployment has it off, the person may not mint, or anything
// fails, `args` is empty and the command is exactly the one the sheet showed before; "Paste all"
// and the per-field paste are untouched.

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { startConnectorPairing } from "@/app/server/actions/connector-pairing";
import {
	type MintedPairing,
	type PairingCloud,
	type PairingValues,
	pairArgs,
	pairingAccountLabel,
} from "@/lib/connectors/pairing";
import { orpc } from "@/lib/rpc/client";

/** Where the sheet's pairing stands. `off` shows nothing and leaves the command as it was. */
type ConnectorPairingState = "off" | "waiting" | "received" | "mismatch" | "expired";

/** What a connect sheet needs from its pairing. */
export interface ConnectorPairing {
	/** The `--pair <code>` arguments for the setup command; empty when there is no live code. */
	readonly args: string[];
	readonly state: ConnectorPairingState;
	/** The account the received ids belong to, as a person reads it; null until received. */
	readonly account: string | null;
	/** Mints a fresh code (after the last one expired). */
	renew(): void;
}

/**
 * Pairs one connect sheet with its setup script. `active` is whether the sheet is showing the
 * scripted method: a code is minted the first time it is, and kept when the person switches tabs.
 * `onValues` receives the delivered ids once, when they arrive, and returns `false` to refuse them —
 * when they name a different account from the one the command was built for (the subscription or
 * project the person typed). Refused ids fill nothing, and the sheet says so.
 */
export function useConnectorPairing(
	cloud: PairingCloud,
	active: boolean,
	onValues: (values: PairingValues) => boolean,
): ConnectorPairing {
	const [minted, setMinted] = useState<MintedPairing | null>(null);
	const [lapsed, setLapsed] = useState(false);
	// One mint per code: a re-render, or Strict Mode's double effect, must not mint twice.
	const requested = useRef(false);
	// The pairing whose values were already applied, so a later refetch never overwrites an edit.
	const applied = useRef<string | null>(null);
	const [refused, setRefused] = useState<string | null>(null);
	const latestOnValues = useRef(onValues);
	useEffect(() => {
		latestOnValues.current = onValues;
	});

	useEffect(() => {
		if (!active || requested.current) return;
		requested.current = true;
		let cancelled = false;
		startConnectorPairing({ cloud })
			.then((result) => {
				if (!cancelled && result.ok && result.data) {
					setLapsed(false);
					setMinted(result.data);
				}
			})
			.catch(() => {
				// Pairing is a convenience: the command without `--pair` and "Paste all" still work.
			});
		return () => {
			cancelled = true;
			// An unmounted effect (Strict Mode) may mint again on the remount.
			requested.current = false;
		};
	}, [active, cloud]);

	// The one deadline: when the code stops working, the command must stop offering it. A timer that
	// reads no data — the pairing's own read is the query below, refetched by the change stream.
	useEffect(() => {
		if (!minted) return;
		const ms = Math.max(0, new Date(minted.expiresAt).getTime() - Date.now());
		const timer = setTimeout(() => setLapsed(true), ms);
		return () => clearTimeout(timer);
	}, [minted]);

	const read = useQuery({
		...orpc.connectors.pairing.queryOptions({ input: { pairingId: minted?.pairingId ?? "" } }),
		enabled: minted !== null,
	});
	const data = read.data && minted && read.data.pairingId === minted.pairingId ? read.data : null;
	const values = data?.status === "received" && data.values?.cloud === cloud ? data.values : null;

	useEffect(() => {
		if (!values || !data || applied.current === data.pairingId) return;
		applied.current = data.pairingId;
		const pairingId = data.pairingId;
		// Deferred so no state is set synchronously in the effect body.
		queueMicrotask(() => {
			if (!latestOnValues.current(values)) setRefused(pairingId);
		});
	}, [values, data]);

	const renew = useCallback(() => {
		requested.current = true;
		setMinted(null);
		startConnectorPairing({ cloud })
			.then((result) => {
				if (result.ok && result.data) {
					setLapsed(false);
					setMinted(result.data);
				}
			})
			.catch(() => undefined);
	}, [cloud]);

	if (!minted) return { args: [], state: "off", account: null, renew };
	if (values && refused === minted.pairingId) {
		return { args: [], state: "mismatch", account: pairingAccountLabel(values), renew };
	}
	if (values) return { args: pairArgs(minted.code), state: "received", account: pairingAccountLabel(values), renew };
	if (lapsed || data?.status === "expired") return { args: [], state: "expired", account: null, renew };
	return { args: pairArgs(minted.code), state: "waiting", account: null, renew };
}
