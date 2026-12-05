// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The request each destination kind receives for one batch of events (editions identity spec §4,
// §7.1). Pure: the worker supplies the opened secret and the clock, and sends what this builds.

import type { AuditStreamConfig, AuditStreamEvent } from "@/types/jsonb.types";
import { SIGNATURE_HEADER, signWebhookBody } from "./signature";

/**
 * The one field of a destination's sealed secret (`audit_stream_destination.secret`). The console
 * seals `{ value: <secret> }` (lib/validations/audit-stream.ts `AUDIT_STREAM_SECRET_FIELD`); the two
 * must agree.
 */
export const SECRET_FIELD = "value";

/** What every request says it is. */
const USER_AGENT = "Alethia-Audit-Stream/1";

/** One HTTP request to a destination. */
export interface PreparedRequest {
  url: string;
  init: { method: "POST" | "PUT"; headers: Record<string, string>; body: string };
  /** How the destination is named in an error ("the webhook", "Splunk"). */
  what: string;
}

/** The webhook body: a JSON array, or one event per line. */
export function webhookBody(format: "json_array" | "ndjson", events: readonly AuditStreamEvent[]): string {
  if (format === "json_array") return JSON.stringify(events);
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}

/** A signed webhook delivery (`X-Alethia-Signature`). */
export function webhookRequest(
  config: Extract<AuditStreamConfig, { kind: "webhook" }>,
  secret: string,
  events: readonly AuditStreamEvent[],
  nowSeconds: number,
): PreparedRequest {
  const body = webhookBody(config.format, events);
  return {
    url: config.url,
    what: "The webhook",
    init: {
      method: "POST",
      headers: {
        "content-type": config.format === "json_array" ? "application/json" : "application/x-ndjson",
        "user-agent": USER_AGENT,
        [SIGNATURE_HEADER]: signWebhookBody(secret, nowSeconds, body),
      },
      body,
    },
  };
}

/** Seconds since the epoch, with milliseconds, of an RFC 3339 instant (Splunk's `time`). */
function epochSeconds(ts: string): number {
  return Date.parse(ts) / 1000;
}

/** A Splunk HTTP Event Collector delivery: one event object per event, concatenated. */
export function splunkRequest(
  config: Extract<AuditStreamConfig, { kind: "splunk_hec" }>,
  token: string,
  events: readonly AuditStreamEvent[],
): PreparedRequest {
  const body = events
    .map((event) =>
      JSON.stringify({
        time: epochSeconds(event.ts),
        source: config.source ?? "alethia",
        sourcetype: config.sourcetype ?? "alethia:audit",
        ...(config.index ? { index: config.index } : {}),
        event,
      }),
    )
    .join("\n");
  return {
    url: config.url,
    what: "Splunk",
    init: {
      method: "POST",
      headers: { authorization: `Splunk ${token}`, "content-type": "application/json", "user-agent": USER_AGENT },
      body,
    },
  };
}

/** The Datadog logs intake of a site. */
export function datadogIntakeUrl(site: Extract<AuditStreamConfig, { kind: "datadog" }>["site"]): string {
  return `https://http-intake.logs.${site}/api/v2/logs`;
}

/** A Datadog Logs delivery: one log entry per event, the envelope under `alethia`. */
export function datadogRequest(
  config: Extract<AuditStreamConfig, { kind: "datadog" }>,
  apiKey: string,
  events: readonly AuditStreamEvent[],
): PreparedRequest {
  const tags = ["source:alethia", ...(config.tags ?? [])].join(",");
  const body = JSON.stringify(
    events.map((event) => ({
      ddsource: "alethia",
      service: config.service ?? "alethia",
      ddtags: tags,
      // Datadog takes the entry's date from this attribute; without it, the intake time is used.
      timestamp: Date.parse(event.ts),
      message: `${event.action} ${event.decision} ${event.resource.type}`,
      alethia: event,
    })),
  );
  return {
    url: datadogIntakeUrl(config.site),
    what: "Datadog",
    init: {
      method: "POST",
      headers: { "dd-api-key": apiKey, "content-type": "application/json", "user-agent": USER_AGENT },
      body,
    },
  };
}

/**
 * The S3 object a batch is written to:
 * `<prefix><org_id>/<yyyy>/<mm>/<dd>/<first activity id>-<last activity id>.ndjson`, dated by the
 * batch's first event. The name is a function of the batch's rows, so a retry of the same batch
 * overwrites its own object rather than adding a copy.
 */
export function s3ObjectKey(
  config: Extract<AuditStreamConfig, { kind: "s3" }>,
  orgId: string,
  first: { id: string; ts: string },
  lastId: string,
): string {
  const day = first.ts.slice(0, 10).split("-").join("/");
  return `${config.prefix ?? ""}${orgId}/${day}/${first.id}-${lastId}.ndjson`;
}
