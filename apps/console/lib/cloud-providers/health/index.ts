// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Health dispatcher — maps a cloud identity to its server-side probe. Every managed provider verifies
// here (auth + provisioning-capability), instantly and without a runner. There is no non-server-side
// path anymore: connections are platform-managed (hosted = Alethia's account; OSS = the operator's).

import type { CloudIdentity, CloudProvider } from "@/lib/db/schema";
import { probeAlibabaHealth } from "./alibaba";
import { probeAwsHealth } from "./aws";
import { probeAzureHealth } from "./azure";
import { probeGcpHealth } from "./gcp";
import { probeTokenCloudHealth } from "./tokencloud";
import type { HealthResult } from "./types";

export type { HealthResult, HealthStatus } from "./types";

/** Providers with a server-side health probe. */
const SERVER_SIDE = new Set([
	"aws",
	"azure",
	"gcp",
	"alibaba",
	"digitalocean",
	"hetzner",
	"civo",
]);

/** Whether a provider has a server-side health probe. */
export function hasServerSideHealth(provider: CloudProvider): boolean {
	return SERVER_SIDE.has(provider);
}

/** Token clouds whose probe needs a token Alethia actually holds. */
const TOKEN_CLOUDS = new Set(["digitalocean", "hetzner", "civo"]);

/**
 * Whether THIS identity can be probed — provider-level support plus the credentials to do it.
 *
 * A *self-managed* token cloud stores no token in Alethia (the customer holds it), so there is
 * nothing to probe. The provider-level check alone said yes, so the sweep probed it anyway, got
 * "No API token is stored for this connection." back, and flipped a perfectly good connection to
 * `disconnected` on every 10-minute tick.
 */
export function canProbeHealth(
	identity: Pick<CloudIdentity, "provider" | "credentials">,
): boolean {
	if (!hasServerSideHealth(identity.provider)) return false;
	if (TOKEN_CLOUDS.has(identity.provider) && !identity.credentials.token) {
		return false;
	}
	return true;
}

/** The clouds that federate with the issuer's connector subject (keyless). */
const FEDERATED = new Set(["aws", "azure", "gcp", "alibaba"]);

/**
 * An upper bound on when a connection could still have been set up with the trust the setup commands
 * wrote before the connector subject named the organization (`alethia:connector:org:<id>`). That
 * trust does not accept the organization's subject, so such a connection reads as disconnected until
 * its setup is re-run once. There is deliberately no fallback to the earlier subject: the issuer no
 * longer mints it. The bound is generous on purpose — a newer connection that fails for another
 * reason also sees the hint, which costs a sentence; a missed older one would cost a support thread.
 */
export const ORGANIZATION_SUBJECT_REQUIRED_SINCE = new Date("2027-01-01T00:00:00Z");

/** What a disconnected connection from before that instant is told to do. */
export const RESETUP_HINT =
	"Connections set up before the organization-scoped connector trust must re-run the setup command once: open the connect sheet, run the command it shows (it pins the trust to this organization), then re-verify.";

/** The probe's identity input, plus when the connection was created (drives the re-setup hint). */
export type ProbeIdentity = Pick<CloudIdentity, "provider" | "credentials" | "org_id"> & {
	created_at?: Date | null;
};

/**
 * Probes a connection's health server-side, or null when there is nothing we can probe. A federated
 * connection from before `ORGANIZATION_SUBJECT_REQUIRED_SINCE` that fails is told how to upgrade.
 */
export async function probeHealth(identity: ProbeIdentity): Promise<HealthResult | null> {
	const result = await probeProvider(identity);
	if (
		result?.status === "disconnected" &&
		FEDERATED.has(identity.provider) &&
		identity.created_at &&
		identity.created_at.getTime() < ORGANIZATION_SUBJECT_REQUIRED_SINCE.getTime()
	) {
		return { ...result, error: result.error ? `${result.error} ${RESETUP_HINT}` : RESETUP_HINT };
	}
	return result;
}

/** Dispatches to the provider's probe. */
async function probeProvider(identity: ProbeIdentity): Promise<HealthResult | null> {
	if (!canProbeHealth(identity)) return null;
	switch (identity.provider) {
		case "aws":
			return probeAwsHealth(identity);
		case "azure":
			return probeAzureHealth(identity);
		case "gcp":
			return probeGcpHealth(identity);
		case "alibaba":
			return probeAlibabaHealth(identity);
		case "digitalocean":
		case "hetzner":
		case "civo":
			return probeTokenCloudHealth(identity);
		default:
			return null;
	}
}
