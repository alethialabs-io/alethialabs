// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The pure halves of audit-log streaming: the delivery policy (Q26, Q29), the webhook signature
// (§7.1), each kind's request, the stored-config parser and the AWS signing.

import { describe, expect, it } from "vitest";
import {
  assumeRoleWithWebIdentity,
  auditStreamSubject,
  encodeS3Path,
  signedPutObject,
  signV4,
  type TextFetch,
} from "./aws";
import { parseConfig, parseSecret } from "./config";
import { eventId, toEvent, type ActivityRow } from "./envelope";
import type { AuditStreamConfig } from "@/types/jsonb.types";
import {
  type AttemptOutcome,
  type AttemptResult,
  afterAttempt,
  backoffMs,
  classifyStatus,
  FAILING_AFTER_FAILURES,
  MAX_BACKOFF_MS,
  privateDestinationsAllowed,
  redactError,
} from "./policy";
import {
  datadogIntakeUrl,
  datadogRequest,
  s3ObjectKey,
  splunkRequest,
  webhookBody,
  webhookRequest,
} from "./requests";
import { SIGNATURE_HEADER, signWebhookBody, verifyWebhookSignature } from "./signature";

const ORG = "11111111-1111-4111-8111-111111111111";

/** One activity row. */
function row(id: number, overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    id: String(id),
    xactId: String(1000 + id),
    orgId: ORG,
    actorId: "22222222-2222-4222-8222-222222222222",
    action: "project:deploy",
    resourceType: "project",
    resourceId: "33333333-3333-4333-8333-333333333333",
    resourceName: "web",
    decision: true,
    reason: null,
    ts: "2026-12-04T10:00:00.000000Z",
    tooOldForDatadog: false,
    ...overrides,
  };
}

describe("classifyStatus", () => {
  it("delivers on 2xx, stops on 400/401/403, and retries everything else", () => {
    expect(classifyStatus(200, "x").kind).toBe("delivered");
    expect(classifyStatus(202, "x").kind).toBe("delivered");
    for (const status of [400, 401, 403]) expect(classifyStatus(status, "x").kind).toBe("invalid");
    for (const status of [301, 404, 408, 413, 429, 500, 502, 503]) expect(classifyStatus(status, "x").kind).toBe("retry");
  });
});

describe("backoffMs", () => {
  it("starts at 15 seconds, doubles, and never exceeds 15 minutes", () => {
    expect(backoffMs(1)).toBe(15_000);
    expect(backoffMs(2)).toBe(30_000);
    expect(backoffMs(6)).toBe(480_000);
    expect(backoffMs(7)).toBe(MAX_BACKOFF_MS);
    expect(backoffMs(500)).toBe(MAX_BACKOFF_MS);
  });

  it("puts the tenth failure more than an hour of waiting after the first", () => {
    let waited = 0;
    for (let failure = 1; failure < FAILING_AFTER_FAILURES; failure++) waited += backoffMs(failure);
    expect(waited).toBeGreaterThanOrEqual(60 * 60_000);
  });
});

describe("afterAttempt", () => {
  const retry: AttemptOutcome = { kind: "retry", error: "HTTP 503" };

  it("stays active through nine failures and becomes failing at the tenth", () => {
    let state: AttemptResult = { state: "active", consecutiveFailures: 0, lastError: null, retryInMs: null };
    for (let i = 1; i < FAILING_AFTER_FAILURES; i++) {
      const next = afterAttempt(state, retry);
      expect(next.state).toBe("active");
      expect(next.retryInMs).toBe(backoffMs(i));
      state = next;
    }
    const tenth = afterAttempt(state, retry);
    expect(tenth.state).toBe("failing");
    expect(tenth.consecutiveFailures).toBe(FAILING_AFTER_FAILURES);
    expect(afterAttempt(tenth, retry).state).toBe("failing");
  });

  it("returns to active with the counter cleared on a delivery", () => {
    expect(afterAttempt({ state: "failing", consecutiveFailures: 14 }, { kind: "delivered" })).toEqual({
      state: "active",
      consecutiveFailures: 0,
      lastError: null,
      retryInMs: null,
    });
  });

  it("stops as invalid with nothing scheduled", () => {
    const next = afterAttempt({ state: "active", consecutiveFailures: 0 }, { kind: "invalid", error: "HTTP 401" });
    expect(next).toMatchObject({ state: "invalid", retryInMs: null, lastError: "HTTP 401" });
  });
});

describe("redactError", () => {
  it("drops query strings, credentials and long tokens, and caps the length", () => {
    const out = redactError(
      "POST https://hooks.example.com/a?key=s3cret failed: Authorization Splunk abcd-1234 AKIAIOSFODNN7EXAMPLE " +
        "x".repeat(10) + " " + "Z".repeat(60),
    );
    expect(out).not.toContain("s3cret");
    expect(out).not.toContain("abcd-1234");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out).not.toContain("Z".repeat(60));
    expect(redactError("e".repeat(900).replace(/e/g, "e "))).toHaveLength(500);
  });
});

describe("privateDestinationsAllowed", () => {
  it("is on only for a self-managed operator who opted in", () => {
    expect(privateDestinationsAllowed({})).toBe(false);
    expect(privateDestinationsAllowed({ ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS: "1" })).toBe(true);
    expect(
      privateDestinationsAllowed({
        ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS: "1",
        ALETHIA_DEPLOYMENT_MODE: "hosted",
      }),
    ).toBe(false);
    expect(privateDestinationsAllowed({ ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS: "true" })).toBe(false);
  });
});

describe("the webhook signature", () => {
  const secret = "whsec_0123456789abcdef";
  const body = '[{"id":"a"}]';

  it("verifies what it signed, within the tolerance", () => {
    const header = signWebhookBody(secret, 1_800_000_000, body);
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(secret, header, body, 1_800_000_100)).toBe(true);
  });

  it("refuses a changed body, another secret, an old timestamp and a malformed header", () => {
    const header = signWebhookBody(secret, 1_800_000_000, body);
    expect(verifyWebhookSignature(secret, header, `${body} `, 1_800_000_000)).toBe(false);
    expect(verifyWebhookSignature("another-secret-value", header, body, 1_800_000_000)).toBe(false);
    expect(verifyWebhookSignature(secret, header, body, 1_800_000_000 + 301)).toBe(false);
    expect(verifyWebhookSignature(secret, "v1=abc", body, 1_800_000_000)).toBe(false);
  });

  it("accepts any v1 value, so a secret can be replaced without a gap", () => {
    const good = signWebhookBody(secret, 1_800_000_000, body).split(",")[1];
    const header = `t=1800000000,v1=${"0".repeat(64)},${good}`;
    expect(verifyWebhookSignature(secret, header, body, 1_800_000_000)).toBe(true);
  });
});

describe("the envelope", () => {
  it("carries a stable id and the row's facts", () => {
    const event = toEvent(row(7, { decision: false, reason: "no grant" }));
    expect(event).toEqual({
      id: `${ORG}:7`,
      org_id: ORG,
      ts: "2026-12-04T10:00:00.000000Z",
      actor_id: "22222222-2222-4222-8222-222222222222",
      action: "project:deploy",
      resource: { type: "project", id: "33333333-3333-4333-8333-333333333333", name: "web" },
      decision: "deny",
      reason: "no grant",
      schema_version: 1,
    });
    expect(eventId({ orgId: ORG, id: "7" })).toBe(event.id);
  });
});

describe("requests", () => {
  const events = [toEvent(row(1)), toEvent(row(2))];

  it("signs a webhook body the receiver can verify", () => {
    const req = webhookRequest({ kind: "webhook", url: "https://h.example/x", format: "json_array" }, "k".repeat(20), events, 1_800_000_000);
    expect(req.init.body).toBe(JSON.stringify(events));
    const header = req.init.headers[SIGNATURE_HEADER];
    expect(header).toBeDefined();
    expect(verifyWebhookSignature("k".repeat(20), header ?? "", req.init.body, 1_800_000_000)).toBe(true);
    expect(webhookBody("ndjson", events).split("\n")).toHaveLength(3);
  });

  it("sends Splunk one event object per line with its token", () => {
    const req = splunkRequest({ kind: "splunk_hec", url: "https://splunk.example:8088/services/collector/event", index: "audit" }, "tok", events);
    expect(req.init.headers.authorization).toBe("Splunk tok");
    const lines = req.init.body.split("\n").map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ index: "audit", sourcetype: "alethia:audit", source: "alethia", event: events[0] });
  });

  it("sends Datadog its intake with the key and the event under `alethia`", () => {
    const req = datadogRequest({ kind: "datadog", site: "datadoghq.eu", tags: ["env:prod"] }, "ddkey", events);
    expect(req.url).toBe(datadogIntakeUrl("datadoghq.eu"));
    expect(req.url).toBe("https://http-intake.logs.datadoghq.eu/api/v2/logs");
    expect(req.init.headers["dd-api-key"]).toBe("ddkey");
    const entries = JSON.parse(req.init.body);
    expect(entries[1]).toMatchObject({ ddsource: "alethia", ddtags: "source:alethia,env:prod", alethia: events[1] });
  });

  it("names an S3 object by its batch, so a retry overwrites it", () => {
    const config: Extract<AuditStreamConfig, { kind: "s3" }> = { kind: "s3", bucket: "b", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/x", prefix: "audit/" };
    expect(s3ObjectKey(config, ORG, { id: "5", ts: "2026-12-04T10:00:00.000000Z" }, "9")).toBe(`audit/${ORG}/2026/12/04/5-9.ndjson`);
  });
});

describe("parseConfig / parseSecret", () => {
  it("accepts each valid kind and refuses a mismatched or malformed one", () => {
    expect(parseConfig("webhook", { kind: "webhook", url: "https://a.example/", format: "ndjson" })).not.toBeNull();
    expect(parseConfig("webhook", { kind: "webhook", url: "http://a.example/", format: "ndjson" })).toBeNull();
    expect(parseConfig("webhook", { kind: "splunk_hec", url: "https://a.example/" })).toBeNull();
    expect(parseConfig("splunk_hec", { kind: "splunk_hec", url: "https://a.example/", index: 3 })).toBeNull();
    expect(parseConfig("datadog", { kind: "datadog", site: "datadoghq.com", tags: ["a:b"] })).toEqual({
      kind: "datadog",
      site: "datadoghq.com",
      service: undefined,
      tags: ["a:b"],
    });
    expect(parseConfig("datadog", { kind: "datadog", site: "evil.example" })).toBeNull();
    expect(parseConfig("datadog", { kind: "datadog", site: "datadoghq.com", tags: [1] })).toBeNull();
    expect(
      parseConfig("s3", { kind: "s3", bucket: "my-bucket", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/audit" }),
    ).not.toBeNull();
    expect(parseConfig("s3", { kind: "s3", bucket: "B", region: "eu-central-1", role_arn: "arn:aws:iam::1:role/a" })).toBeNull();
    expect(parseConfig("syslog", { kind: "syslog" })).toBeNull();
  });

  it("reads a sealed envelope, with or without a key id", () => {
    expect(parseSecret({ v: 1, iv: "a", tag: "b", data: "c" })).toEqual({ v: 1, iv: "a", tag: "b", data: "c" });
    expect(parseSecret({ v: 1, kid: "k1", iv: "a", tag: "b", data: "c" })).toMatchObject({ kid: "k1" });
    expect(parseSecret(null)).toBeNull();
    expect(parseSecret({ v: 1, kid: 3, iv: "a", tag: "b", data: "c" })).toBeNull();
  });
});

describe("Signature Version 4", () => {
  it("matches AWS's published GET Object example", () => {
    // docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html, "Example: GET Object".
    const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const { authorization } = signV4({
      method: "GET",
      path: "/test.txt",
      query: "",
      headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": emptyHash },
      payloadHash: emptyHash,
      region: "us-east-1",
      service: "s3",
      credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
      now: Date.UTC(2013, 4, 24, 0, 0, 0),
    });
    expect(authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("addresses a dotted bucket path style and signs the session token", () => {
    const put = signedPutObject({
      bucket: "audit.example.com",
      region: "eu-central-1",
      key: `${ORG}/2026/12/04/1-2.ndjson`,
      body: "{}\n",
      contentType: "application/x-ndjson",
      credentials: { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "secret", sessionToken: "tok", expiresAt: 0 },
      now: Date.UTC(2026, 11, 4),
    });
    expect(put.url).toBe(`https://s3.eu-central-1.amazonaws.com/audit.example.com/${ORG}/2026/12/04/1-2.ndjson`);
    expect(put.headers["x-amz-security-token"]).toBe("tok");
    expect(put.headers.authorization).toContain("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token");
    expect(put.headers.host).toBeUndefined();
    expect(encodeS3Path("/a b/c*(d)")).toBe("/a%20b/c%2A%28d%29");
  });
});

describe("assumeRoleWithWebIdentity", () => {
  const input = { region: "eu-central-1", roleArn: "arn:aws:iam::123456789012:role/audit", token: "jwt", sessionName: "s", now: 0 };

  it("reads the temporary credentials", async () => {
    const calls: string[] = [];
    const fetchText: TextFetch = async (url, init) => {
      calls.push(`${url} ${init.body}`);
      return {
        status: 200,
        text: "<Credentials><AccessKeyId>ASIA1</AccessKeyId><SecretAccessKey>sk</SecretAccessKey><SessionToken>st</SessionToken><Expiration>2026-12-04T11:00:00Z</Expiration></Credentials>",
      };
    };
    const result = await assumeRoleWithWebIdentity(fetchText, input);
    expect(result).toEqual({
      ok: true,
      credentials: { accessKeyId: "ASIA1", secretAccessKey: "sk", sessionToken: "st", expiresAt: Date.parse("2026-12-04T11:00:00Z") },
    });
    expect(calls[0]).toContain("https://sts.eu-central-1.amazonaws.com/");
    expect(calls[0]).toContain("Action=AssumeRoleWithWebIdentity");
  });

  it("calls a refused trust a rejection, and an outage not", async () => {
    const refused: TextFetch = async () => ({ status: 403, text: "<Error><Code>AccessDenied</Code></Error>" });
    expect(await assumeRoleWithWebIdentity(refused, input)).toMatchObject({ ok: false, rejected: true });
    const down: TextFetch = async () => ({ status: 503, text: "" });
    expect(await assumeRoleWithWebIdentity(down, input)).toMatchObject({ ok: false, rejected: false });
    const unreachable: TextFetch = async () => {
      throw new Error("ECONNRESET");
    };
    expect(await assumeRoleWithWebIdentity(unreachable, input)).toMatchObject({ ok: false, rejected: false });
    expect(await assumeRoleWithWebIdentity(down, { ...input, region: "cn-north-1" })).toMatchObject({ rejected: true });
  });

  it("names the organization in the assertion's subject", () => {
    expect(auditStreamSubject(ORG)).toBe(`alethia:audit-stream:org:${ORG}`);
  });
});
