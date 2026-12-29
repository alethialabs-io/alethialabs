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
export function PairingNote({
	pairing,
	fills = "The values it prints fill in by themselves when it does.",
}: {
	pairing: ConnectorPairing;
	/** What arrives by itself, in the provider's words ("The ARN fills in by itself when it does."). */
	fills?: string;
}) {
	if (pairing.state === "off") return null;
	return (
		<div className="max-w-sm text-ui-xs" aria-live="polite">
			{pairing.state === "waiting" ? (
				// The watcher line of connectors redesign A (fidelity re-audit CON-11): a live dot and one
				// sentence. The code's 15-minute life is said when it runs out, by the expired state.
				<p role="status" className="flex items-center gap-2 text-text-secondary">
					<span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground motion-reduce:animate-none" />
					<span>Watching for the setup to finish. {fills}</span>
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
