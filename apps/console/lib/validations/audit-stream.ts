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

import { isIP } from "node:net";
import { z } from "zod";
import { AUDIT_STREAM_KINDS } from "@/lib/db/schema/enterprise-identity";
import type { AuditStreamConfig, AuditStreamDatadogSite } from "@/types/jsonb.types";

/** At most this many destinations per organization (Q28). */
export const AUDIT_STREAM_MAX_DESTINATIONS = 3;

/** The one field of the sealed secret (ee/src/audit-stream/requests.ts `SECRET_FIELD`). */
export const AUDIT_STREAM_SECRET_FIELD = "value";

/** The Datadog sites a destination may send to. */
export const AUDIT_STREAM_DATADOG_SITES = [
	"datadoghq.com",
	"us3.datadoghq.com",
	"us5.datadoghq.com",
	"datadoghq.eu",
	"ap1.datadoghq.com",
] as const satisfies readonly AuditStreamDatadogSite[];

/** A region of the standard and GovCloud AWS partitions (ee/src/audit-stream/aws.ts `AWS_REGION`). */
const AWS_REGION = /^(?:us|eu|ap|ca|sa|me|af|il|mx)(?:-gov)?-[a-z]+-\d{1,2}$/;

/** An S3 general-purpose bucket name (ee/src/audit-stream/aws.ts `S3_BUCKET`). */
const S3_BUCKET = /^(?=.{3,63}$)[a-z0-9][a-z0-9.-]*[a-z0-9]$/;

/** An IAM role ARN (ee/src/audit-stream/aws.ts `IAM_ROLE_ARN`). */
const IAM_ROLE_ARN = /^arn:aws(?:-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;

/** An `https:` URL with a host, at most 2,048 characters, and no credentials in it. */
const httpsUrl = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
		try {
			const url = new URL(value);
			return url.protocol === "https:" && url.hostname.length > 0 && url.username === "" && url.password === "";
		} catch {
			return false;
		}
	}, "Enter an https:// URL, without a user name or password in it.");

/** A short label sent with each event (a Splunk index, source or sourcetype; a Datadog service). */
const label = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(/^[A-Za-z0-9_.:\-/]+$/, "Use letters, digits and _ . : - / only.");

/** A Datadog tag, `key:value` or a bare key. */
const datadogTag = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.regex(/^[A-Za-z][A-Za-z0-9_.:\-/]*$/, "A tag starts with a letter and uses letters, digits and _ . : - / only.");

/** An S3 key prefix: no leading slash, no `..` segment, ending in `/` when present. */
const s3Prefix = z
	.string()
	.trim()
	.max(512)
	.regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9!_.*'()/-]*\/$/, "Use a path that ends in “/”, with no leading “/” and no “..”.");

/** The non-secret settings of a destination, by kind (`AuditStreamConfig`). */
export const auditStreamConfigSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("webhook"), url: httpsUrl, format: z.enum(["json_array", "ndjson"]) }),
	z.object({
		kind: z.literal("splunk_hec"),
		url: httpsUrl,
		index: label.optional(),
		sourcetype: label.optional(),
		source: label.optional(),
	}),
	z.object({
		kind: z.literal("datadog"),
		site: z.enum(AUDIT_STREAM_DATADOG_SITES),
		service: label.optional(),
		tags: z.array(datadogTag).max(20).optional(),
	}),
	z.object({
		kind: z.literal("s3"),
		bucket: z.string().trim().regex(S3_BUCKET, "Enter an S3 bucket name."),
		region: z.string().trim().regex(AWS_REGION, "Enter an AWS region, such as eu-central-1."),
		prefix: s3Prefix.optional(),
		role_arn: z.string().trim().regex(IAM_ROLE_ARN, "Enter an IAM role ARN."),
	}),
]) satisfies z.ZodType<AuditStreamConfig>;

/** The secret a destination of a kind other than S3 needs. Never stored or logged as plaintext. */
const secretSchema = z.string().min(16, "Use at least 16 characters.").max(1024);

/** A destination's display name. */
const nameSchema = z.string().trim().min(1, "Enter a name.").max(100);

/** Whether the secret's presence matches the kind: required for every kind but S3, refused for S3. */
function secretMatchesKind(input: { config?: { kind: string }; secret?: string }, required: boolean): boolean {
	if (!input.config) return true;
	if (input.config.kind === "s3") return input.secret === undefined;
	return !required || input.secret !== undefined;
}

/** Creating a destination. Its kind is its config's kind. */
export const createAuditStreamInput = z
	.object({ name: nameSchema, config: auditStreamConfigSchema, secret: secretSchema.optional() })
	.refine((input) => secretMatchesKind(input, true), {
		path: ["secret"],
		message: "A webhook, Splunk or Datadog destination needs its secret; an S3 destination takes none.",
	});

/**
 * Editing a destination. Any field left out is kept; the secret is kept unless a new one is given.
 * The kind cannot change (a different kind is a different destination). An edit re-validates the
 * destination, so a `failing` or `invalid` one becomes `active` again (Q29).
 */
export const updateAuditStreamInput = z
	.object({
		id: z.uuid(),
		name: nameSchema.optional(),
		config: auditStreamConfigSchema.optional(),
		secret: secretSchema.optional(),
	})
	.refine((input) => secretMatchesKind(input, false), {
		path: ["secret"],
		message: "An S3 destination takes no secret.",
	});

/** Naming one destination. */
export const auditStreamIdInput = z.object({ id: z.uuid() });

/** Pausing or resuming one destination (the owner's switch). */
export const setAuditStreamEnabledInput = z.object({ id: z.uuid(), enabled: z.boolean() });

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
