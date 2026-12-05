// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Input validators for audit-log streaming destinations (EDN-E8; editions identity spec §3.7, §4,
// §7.1, Q22, Q27, Q28), and the instance settings the destination page and the egress endpoint read.
//
// The config shapes are `AuditStreamConfig` (types/jsonb.types.ts); the secret (an HMAC signing key,
// a Splunk HEC token or a Datadog API key) arrives as plaintext here and is sealed by the action.
// It is write-only: nothing that reads a destination returns it. An S3 destination is keyless — it
// assumes `role_arn` through Alethia's OIDC issuer — so it takes no secret at all.
//
// The enterprise worker (ee/src/audit-stream/) reads the same stored shapes and re-checks them; the
// few constants both sides must agree on are named where each is defined.
//
// The destination validators themselves are lib/validations/audit-stream-config.ts (browser-safe),
// re-exported here.

import { isIP } from "node:net";
import { z } from "zod";
import { AUDIT_STREAM_KINDS } from "@/lib/db/schema/enterprise-identity";

// The destination validators live in a module a browser can load; re-exported so every server
// caller keeps one import path.
export {
	AUDIT_STREAM_UPSELL,
	AUDIT_STREAM_MAX_DESTINATIONS,
	AUDIT_STREAM_SECRET_FIELD,
	AUDIT_STREAM_AWS_AUDIENCE,
	auditStreamSubject,
	AUDIT_STREAM_DATADOG_SITES,
	auditStreamConfigSchema,
	createAuditStreamInput,
	updateAuditStreamInput,
	auditStreamIdInput,
	setAuditStreamEnabledInput,
} from "@/lib/validations/audit-stream-config";

/** One of the destination kinds. */
export const auditStreamKindSchema = z.enum(AUDIT_STREAM_KINDS);

/** The environment variables a setting reads (a plain map, so a test passes only the ones it sets). */
export type EnvReader = Readonly<Record<string, string | undefined>>;

/** The environment switch that allows private destinations (ee/src/audit-stream/policy.ts). */
export const ALLOW_PRIVATE_DESTINATIONS_ENV = "ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS";

/**
 * Whether destinations on private addresses are allowed (Q27): only on a self-managed instance whose
 * operator set {@link ALLOW_PRIVATE_DESTINATIONS_ENV} to `1`. Never on the hosted service. The
 * enterprise worker reads the same rule (ee/src/audit-stream/policy.ts `privateDestinationsAllowed`).
 */
export function privateDestinationsAllowed(env: EnvReader = process.env): boolean {
	return env[ALLOW_PRIVATE_DESTINATIONS_ENV] === "1" && env.ALETHIA_DEPLOYMENT_MODE !== "hosted";
}

/** The environment variable that holds the published egress addresses of audit-stream delivery. */
export const EGRESS_IPS_ENV = "ALETHIA_EGRESS_IPS";

/** The published egress addresses of audit-stream delivery (spec §7.1), as `GET /api/meta/egress-ips` serves them. */
export interface EgressIps {
	schema_version: 1;
	/** Whether this instance publishes a fixed set. False on self-managed instances and until one is published. */
	published: boolean;
	/** The addresses and CIDR ranges, IPv4 and IPv6; empty when not published. */
	addresses: string[];
}

/** Whether `value` is an IP address or a CIDR range of one. */
function isAddressOrRange(value: string): boolean {
	const [address, bits, extra] = value.split("/");
	if (extra !== undefined || address === undefined) return false;
	const family = isIP(address);
	if (family === 0) return false;
	if (bits === undefined) return true;
	if (!/^\d{1,3}$/.test(bits)) return false;
	return Number(bits) <= (family === 4 ? 32 : 128);
}

/**
 * The egress set this instance publishes. Only the hosted service publishes one, read from
 * {@link EGRESS_IPS_ENV} (comma- or space-separated addresses or CIDR ranges). A self-managed
 * instance delivers from its own network, so it publishes none. An unset value, or one with any
 * entry that is not an address, publishes nothing — a wrong list is worse than none, because
 * customers write firewall rules from it.
 */
export function readEgressIps(env: EnvReader = process.env): EgressIps {
	const none: EgressIps = { schema_version: 1, published: false, addresses: [] };
	if (env.ALETHIA_DEPLOYMENT_MODE !== "hosted") return none;
	const entries = (env[EGRESS_IPS_ENV] ?? "")
		.split(/[\s,]+/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (entries.length === 0 || !entries.every(isAddressOrRange)) return none;
	return { schema_version: 1, published: true, addresses: [...new Set(entries)].sort() };
}
