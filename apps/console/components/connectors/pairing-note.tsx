"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button } from "@repo/ui/button";
import type { ConnectorPairing } from "@/components/connectors/use-connector-pairing";

/**
 * The line under a setup command that says what auto-pairing is doing (use-connector-pairing.ts).
 * Nothing when pairing is off. While waiting: that the values will appear by themselves. Once they
 * have: WHICH account they belong to, because that is what the person must recognise before pressing
 * Connect — a code that reached someone else could only offer that someone's account, and this is
 * where the owner sees it. When the code has expired: a way to get a fresh command.
 */
export function PairingNote({ pairing }: { pairing: ConnectorPairing }) {
	if (pairing.state === "off") return null;
	return (
		<div className="max-w-sm text-ui-xs" aria-live="polite">
			{pairing.state === "waiting" ? (
				<p className="text-muted-foreground">
					This command carries a one-time code. When the setup finishes, the values it prints fill the
					fields below by themselves. The code works for 15 minutes.
				</p>
			) : pairing.state === "mismatch" ? (
				<div className="flex flex-wrap items-center gap-2">
					<p className="text-destructive">
						The setup sent values for <b>{pairing.account}</b>, which is not the account this command
						names. Nothing was filled in. If you did not run the setup yourself, do not connect.
					</p>
					<Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={pairing.renew}>
						Get a new command
					</Button>
				</div>
			) : pairing.state === "received" ? (
				<p className="text-foreground">
					Received from the setup: <b>{pairing.account}</b>. Check that this is your account, then press
					Connect.
				</p>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					<p className="text-muted-foreground">
						The one-time code has expired. Paste the values the setup prints, or get a new command.
					</p>
					<Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={pairing.renew}>
						Get a new command
					</Button>
				</div>
			)}
		</div>
	);
}
