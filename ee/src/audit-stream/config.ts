// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Narrows a destination's stored jsonb (`config`, `secret`) to its type. The console validates both
// when a destination is saved (lib/validations/audit-stream.ts); this re-checks what the worker reads,
// because a row that does not parse is a bad config, which stops the destination as `invalid` (Q29)
// rather than sending anything built from it.

import type { AuditStreamDatadogSite, AuditStreamConfig, EncryptedSecret } from "@/types/jsonb.types";
import { AWS_REGION, IAM_ROLE_ARN, S3_BUCKET } from "./aws";

/** The value of `key` in an object, or undefined. */
function get(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** An optional string field: undefined when absent, null when present and not a string. */
function optionalString(value: unknown, key: string): string | undefined | null {
  const v = get(value, key);
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : null;
}

/** Whether a string is an `https:` URL. */
function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const DATADOG_SITES: readonly AuditStreamDatadogSite[] = [
  "datadoghq.com",
  "us3.datadoghq.com",
  "us5.datadoghq.com",
  "datadoghq.eu",
  "ap1.datadoghq.com",
];

/** Whether a value is one of the Datadog sites. */
function isDatadogSite(value: unknown): value is AuditStreamDatadogSite {
  return DATADOG_SITES.some((site) => site === value);
}

/** The stored config of a destination of `kind`, or null when it does not parse. */
export function parseConfig(kind: string, raw: unknown): AuditStreamConfig | null {
  if (get(raw, "kind") !== kind) return null;
  switch (kind) {
    case "webhook": {
      const url = get(raw, "url");
      const format = get(raw, "format");
      if (!isHttpsUrl(url) || (format !== "json_array" && format !== "ndjson")) return null;
      return { kind, url, format };
    }
    case "splunk_hec": {
      const url = get(raw, "url");
      const index = optionalString(raw, "index");
      const sourcetype = optionalString(raw, "sourcetype");
      const source = optionalString(raw, "source");
      if (!isHttpsUrl(url) || index === null || sourcetype === null || source === null) return null;
      return { kind, url, index, sourcetype, source };
    }
    case "datadog": {
      const site = get(raw, "site");
      const service = optionalString(raw, "service");
      const tagsRaw = get(raw, "tags");
      if (!isDatadogSite(site) || service === null) return null;
      if (tagsRaw === undefined || tagsRaw === null) return { kind, site, service };
      if (!Array.isArray(tagsRaw)) return null;
      const tags: string[] = [];
      for (const tag of tagsRaw) {
        if (typeof tag !== "string") return null;
        tags.push(tag);
      }
      return { kind, site, service, tags };
    }
    case "s3": {
      const bucket = get(raw, "bucket");
      const region = get(raw, "region");
      const roleArn = get(raw, "role_arn");
      const prefix = optionalString(raw, "prefix");
      if (typeof bucket !== "string" || !S3_BUCKET.test(bucket)) return null;
      if (typeof region !== "string" || !AWS_REGION.test(region)) return null;
      if (typeof roleArn !== "string" || !IAM_ROLE_ARN.test(roleArn) || prefix === null) return null;
      return { kind, bucket, region, prefix, role_arn: roleArn };
    }
    default:
      return null;
  }
}

/** The stored sealed secret, or null when the column is NULL or not an envelope. */
export function parseSecret(raw: unknown): EncryptedSecret | null {
  const v = get(raw, "v");
  const iv = get(raw, "iv");
  const tag = get(raw, "tag");
  const data = get(raw, "data");
  const kid = get(raw, "kid");
  if (typeof v !== "number" || typeof iv !== "string" || typeof tag !== "string" || typeof data !== "string") {
    return null;
  }
  if (kid !== undefined && typeof kid !== "string") return null;
  return kid === undefined ? { v, iv, tag, data } : { v, kid, iv, tag, data };
}
