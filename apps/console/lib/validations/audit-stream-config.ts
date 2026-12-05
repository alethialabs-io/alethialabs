// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The destination input validators of audit-log streaming (EDN-E8; editions identity spec §3.7, §4,
// Q22, Q28) — the half of lib/validations/audit-stream.ts a BROWSER can load. The console's
// destination sheet (components/settings/audit-stream/) validates with these very schemas before it
// sends, and the server action validates again; the instance settings (which read the environment
// and `node:net`) stay in lib/validations/audit-stream.ts, which re-exports everything here.
//
// The config shapes are `AuditStreamConfig` (types/jsonb.types.ts); the secret (an HMAC signing key,
// a Splunk HEC token or a Datadog API key) arrives as plaintext here and is sealed by the action.
// It is write-only: nothing that reads a destination returns it. An S3 destination is keyless — it
// assumes `role_arn` through Alethia's OIDC issuer — so it takes no secret at all.

import { z } from "zod";
import type { AuditStreamConfig, AuditStreamDatadogSite } from "@/types/jsonb.types";

/** The refusal an organization without audit-log streaming is given. */
export const AUDIT_STREAM_UPSELL = "Audit-log streaming requires an Enterprise plan.";

/** At most this many destinations per organization (Q28). */
export const AUDIT_STREAM_MAX_DESTINATIONS = 3;

/** The one field of the sealed secret (ee/src/audit-stream/requests.ts `SECRET_FIELD`). */
export const AUDIT_STREAM_SECRET_FIELD = "value";

/**
 * The audience of the web-identity token an S3 destination presents to AWS STS
 * (ee/src/audit-stream/aws.ts `AWS_TOKEN_AUDIENCE`). A customer's IAM identity provider names it.
 */
export const AUDIT_STREAM_AWS_AUDIENCE = "sts.amazonaws.com";

/**
 * The `sub` of the token an organization's audit stream presents to AWS
 * (ee/src/audit-stream/aws.ts `auditStreamSubject`, which the worker signs with). A role's trust
 * policy that pins it can be assumed only by that organization's stream, never by another
 * organization that learned the role ARN. The two must agree: a trust policy copied from the
 * console with a different `sub` is one AWS refuses on the first delivery.
 */
export function auditStreamSubject(orgId: string): string {
	return `alethia:audit-stream:org:${orgId}`;
}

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
