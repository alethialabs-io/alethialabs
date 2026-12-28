"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import { authorizeQuiet } from "@/lib/authz/guard";
import { CloudNotOfferedError, isCloudOffered } from "@/lib/cloud-providers/availability";
import { assertCloudListedFor } from "@/lib/cloud-providers/connections";
import { type MintedPairing, PAIRING_CLOUDS } from "@/lib/connectors/pairing";
import { recordPairingMinted } from "@/lib/connectors/pairing-audit";
import { isConnectorPairingEnabled, mintPairing } from "@/lib/connectors/pairing-server";
import { log } from "@/lib/observability/log";
import { checkRateLimit } from "@/lib/rate-limit";

const plog = log.child({ component: "connector-pairing" });

/**
 * How many pairings one person may mint per hour. A connect sheet mints one when its command is
 * shown, so this is far above any honest use (a sheet opened 60 times in an hour) and bounds the rows
 * one session can make.
 */
const MINT_LIMIT = { limit: 60, windowMs: 60 * 60_000 } as const;

const startConnectorPairingInput = z.object({ cloud: z.enum(PAIRING_CLOUDS) }).strict();

/**
 * Mints a one-time pairing code for the connect sheet of `cloud` (lib/connectors/pairing.ts). The
 * sheet puts the code in the setup command it shows, and the script hands the ids it created back
 * with it. Needs the same permission as starting a connect (`manage_identities`).
 *
 * Returns `null` — and the sheet shows the command without `--pair` — when pairing is off on this
 * deployment, the cloud is not offered (to this organization), or the person has minted too many: pairing is a convenience,
 * and "Paste all" still works, so none of these is an error to show.
 */
export async function startConnectorPairing(
	raw: z.input<typeof startConnectorPairingInput>,
): Promise<ActionResult<MintedPairing | null>> {
	return defineAction({ input: startConnectorPairingInput, run: ({ input }) => runStartConnectorPairing(input) })(raw);
}

/** The body of {@link startConnectorPairing}, on already-validated input. */
async function runStartConnectorPairing(input: z.output<typeof startConnectorPairingInput>): Promise<MintedPairing | null> {
	const actor = await authorizeQuiet("manage_identities", { type: "cloud_identity" });
	if (!isConnectorPairingEnabled() || !isCloudOffered(input.cloud)) return null;
	// A cloud the connectors catalog does not list (Alibaba while parked) pairs only for an
	// organization a new account on it is offered to — the rule `initIdentity` applies.
	try {
		await assertCloudListedFor(actor, input.cloud);
	} catch (err) {
		if (err instanceof CloudNotOfferedError) return null;
		throw err;
	}
	const limited = await checkRateLimit(`connector-pair:mint:${actor.userId}`, MINT_LIMIT.limit, MINT_LIMIT.windowMs);
	if (!limited.ok) {
		plog.warn("pairing mint refused by the rate limit; the sheet falls back to paste", { cloud: input.cloud });
		return null;
	}
	const minted = await mintPairing(actor, input.cloud);
	recordPairingMinted(actor, minted.pairingId, input.cloud);
	return minted;
}
