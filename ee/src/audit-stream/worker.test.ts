// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The delivery worker's decisions, against an in-memory model of the two tables. The model answers
// each statement of ./store the way Postgres would for the cases here — including the transaction
// horizon, so a row whose transaction is still open is held, not skipped. The real-Postgres half of
// these claims is apps/console/tests/integration/audit-stream-delivery.test.ts.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { CoreContext, OwnerNotice } from "@/lib/enterprise";
import { LEASE_MS } from "./policy";
import type { ClaimScope } from "./store";
import { SIGNATURE_HEADER, verifyWebhookSignature } from "./signature";
import { type AuditStreamDeps, type DeliverInit, runPass, startAuditStreamWorker } from "./worker";

const ORG = "11111111-1111-4111-8111-111111111111";
const DEST = "44444444-4444-4444-8444-444444444444";
const SECRET = "whsec_0123456789abcdef";
const T0 = Date.UTC(2026, 11, 4, 10, 0, 0);

/** An RFC 3339 instant with microseconds, as the store formats one. */
function rfc(ms: number): string {
  return new Date(ms).toISOString().replace("Z", "000Z");
}

interface LogRow {
  id: number;
  xact: number;
  org: string;
  action: string;
  ts: number;
  committed: boolean;
  resourceId: string | null;
  reason: string | null;
}

interface DestRow {
  id: string;
  org: string;
  name: string;
  kind: string;
  config: unknown;
  secret: unknown;
  enabled: boolean;
  state: "active" | "failing" | "invalid";
  failures: number;
  lastError: string | null;
  cursor: { xact: number; id: number } | null;
  startsAt: number;
  lastSuccessAt: number | null;
  nextAttemptAt: number | null;
  lastAttemptAt: string | null;
  updatedAt: string;
}

/** The two tables, and a `StreamDb` that answers ./store's statements over them. */
class Model {
  rows: LogRow[] = [];
  dests: DestRow[] = [];
  now = T0;
  private nextId = 1;
  private nextXact = 100;
  private token = 0;
  private readonly dialect = new PgDialect();

  /** Writes a log row in its own transaction; `open` leaves the transaction uncommitted. */
  write(action: string, opts: { open?: boolean; ts?: number; org?: string } = {}): LogRow {
    const row: LogRow = {
      id: this.nextId++,
      xact: this.nextXact++,
      org: opts.org ?? ORG,
      action,
      ts: opts.ts ?? this.now,
      committed: !opts.open,
      resourceId: null,
      reason: null,
    };
    this.rows.push(row);
    return row;
  }

  /** Adds a destination. */
  addDest(overrides: Partial<DestRow> = {}): DestRow {
    const dest: DestRow = {
      id: DEST,
      org: ORG,
      name: "siem",
      kind: "webhook",
      config: { kind: "webhook", url: "https://hooks.example.com/in", format: "json_array" },
      secret: { v: 1, iv: "i", tag: "t", data: "d" },
      enabled: true,
      state: "active",
      failures: 0,
      lastError: null,
      cursor: null,
      startsAt: T0 - 1000,
      lastSuccessAt: null,
      nextAttemptAt: null,
      lastAttemptAt: null,
      updatedAt: "u0",
      ...overrides,
    };
    this.dests.push(dest);
    return dest;
  }

  /** The lowest transaction still open. */
  private horizon(): number {
    const open = this.rows.filter((r) => !r.committed).map((r) => r.xact);
    return open.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...open);
  }

  /** The rows of `org` past `cursor`, written at or after `startsAt`, committed, in cursor order. */
  private pending(org: string, startsAt: number, cursor: { xact: number; id: number } | null): LogRow[] {
    return this.rows
      .filter((r) => r.org === org && r.committed && r.ts >= startsAt)
      .filter((r) => cursor === null || r.xact > cursor.xact || (r.xact === cursor.xact && r.id > cursor.id))
      .sort((a, b) => a.xact - b.xact || a.id - b.id);
  }

  readonly db = {
    execute: async (query: SQL): Promise<unknown[]> => {
      const { sql: text, params } = this.dialect.sqlToQuery(query);
      const p = (i: number): unknown => params[i];
      const s = (i: number): string => String(params[i]);
      if (text.includes("update audit_stream_destination d")) return this.claim(text, params);
      if (text.includes("order by xact_id, id")) {
        const hasCursor = text.includes("(xact_id, id) >");
        const cursor = hasCursor ? { xact: Number(p(2)), id: Number(p(3)) } : null;
        const limit = Number(p(hasCursor ? 4 : 2));
        const horizon = this.horizon();
        return this.pending(s(0), Date.parse(s(1)), cursor)
          .filter((r) => r.xact < horizon)
          .slice(0, limit)
          .map((r) => ({
            id: String(r.id),
            xact_id: String(r.xact),
            org_id: r.org,
            actor_id: "22222222-2222-4222-8222-222222222222",
            action: r.action,
            resource_type: "project",
            resource_id: null,
            resource_name: null,
            decision: true,
            reason: null,
            ts: rfc(r.ts),
            too_old_for_datadog: r.ts < this.now - 18 * 3_600_000,
          }));
      }
      if (text.includes("select exists")) {
        const hasCursor = text.includes("(xact_id, id) >");
        const cursor = hasCursor ? { xact: Number(p(2)), id: Number(p(3)) } : null;
        const horizon = this.horizon();
        return [{ held: this.pending(s(0), Date.parse(s(1)), cursor).some((r) => r.xact >= horizon) }];
      }
      if (text.includes("set cursor_xact_id")) {
        const dest = this.dests.find((d) => d.id === s(2));
        const to = { xact: Number(p(0)), id: Number(p(1)) };
        if (dest && (dest.cursor === null || dest.cursor.xact < to.xact || (dest.cursor.xact === to.xact && dest.cursor.id < to.id))) {
          dest.cursor = to;
        }
        return [];
      }
      if (text.includes("set state =")) {
        // state, failures, last_error, [retry ms], delivered, state changed, id, attempted, updated
        const hasRetry = !text.includes("next_attempt_at = null");
        const at = (i: number) => p(hasRetry ? i : i - 1);
        const dest = this.dests.find((d) => d.id === String(at(6)));
        if (!dest || dest.lastAttemptAt !== String(at(7)) || dest.updatedAt !== String(at(8))) return [];
        const state = s(0);
        if (state !== "active" && state !== "failing" && state !== "invalid") throw new Error(state);
        dest.state = state;
        dest.failures = Number(p(1));
        dest.lastError = p(2) === null ? null : s(2);
        dest.nextAttemptAt = hasRetry ? this.now + Number(p(3)) : null;
        if (at(4) === true) dest.lastSuccessAt = this.now;
        return [{ id: dest.id }];
      }
      if (text.includes("insert into authz_activity_log")) {
        const row = this.write(s(2));
        row.org = s(0);
        row.resourceId = s(3);
        row.reason = s(5);
        return [];
      }
      if (text.includes("select to_char((now()")) return [];
      throw new Error(`unmodelled statement: ${text}`);
    },
  };

  /** The claim: the first eligible destination, leased. */
  private claim(text: string, params: unknown[]): unknown[] {
    const exclude = params.find((v): v is string => typeof v === "string" && v.startsWith("{"));
    const orgScoped = text.includes("org_id = $1");
    const dueOnly = !text.includes("next_attempt_at is null or");
    const dest = this.dests.find(
      (d) =>
        d.enabled &&
        d.state !== "invalid" &&
        !(exclude ?? "").includes(d.id) &&
        (!orgScoped || d.org === params[0]) &&
        (dueOnly ? d.nextAttemptAt !== null && d.nextAttemptAt <= this.now : d.nextAttemptAt === null || d.nextAttemptAt <= this.now),
    );
    if (!dest) return [];
    dest.nextAttemptAt = this.now + LEASE_MS;
    dest.lastAttemptAt = `lease-${++this.token}`;
    return [
      {
        id: dest.id,
        org_id: dest.org,
        name: dest.name,
        kind: dest.kind,
        config: dest.config,
        secret: dest.secret,
        state: dest.state,
        consecutive_failures: dest.failures,
        last_error: dest.lastError,
        cursor_xact_id: dest.cursor ? String(dest.cursor.xact) : null,
        cursor_id: dest.cursor ? String(dest.cursor.id) : null,
        starts_at: rfc(dest.startsAt),
        last_success_at: dest.lastSuccessAt === null ? null : rfc(dest.lastSuccessAt),
        lease_attempted_at: dest.lastAttemptAt,
        lease_updated_at: dest.updatedAt,
      },
    ];
  }
}

/** A recorded request to a destination. */
interface Sent {
  url: string;
  init: DeliverInit;
}

/** Worker I/O over the model, with a scripted destination answer. */
function harness(model: Model, answer: (sent: Sent) => number | Error = () => 200) {
  const sent: Sent[] = [];
  const emails: OwnerNotice[] = [];
  const alerts: string[] = [];
  const deliver = async (url: string, init: DeliverInit) => {
    const call = { url, init };
    sent.push(call);
    const result = answer(call);
    if (result instanceof Error) throw result;
    return { status: result };
  };
  const deps: AuditStreamDeps = {
    db: model.db,
    openSecret: () => ({ value: SECRET }),
    safeDeliver: deliver,
    directDeliver: deliver,
    allowPrivate: () => false,
    stsFetch: async () => ({
      status: 200,
      text: "<AccessKeyId>ASIA1</AccessKeyId><SecretAccessKey>sk</SecretAccessKey><SessionToken>st</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration>",
    }),
    oidcIssuer: { configured: () => true, mintToken: async () => "jwt" },
    emailOrgOwners: async (_org, notice) => {
      emails.push(notice);
      return 1;
    },
    emitAlertEvent: (_org, key) => {
      alerts.push(key);
    },
    now: () => model.now,
    log: () => {},
  };
  /** The ids of every event sent, in order. */
  const ids = (): string[] =>
    sent.flatMap((call) => {
      const parsed: unknown = JSON.parse(call.init.body);
      return Array.isArray(parsed) ? parsed.map((event: { id: string }) => event.id) : [];
    });
  return { deps, sent, emails, alerts, ids, pass: (scope: ClaimScope = { kind: "all" }) => runPass(deps, scope, new Map()) };
}

describe("the delivery worker", () => {
  it("delivers in order, signed, from the start of the stream, and advances the cursor", async () => {
    const model = new Model();
    model.write("before", { ts: T0 - 5000 }); // before the destination existed (Q25)
    const dest = model.addDest();
    const a = model.write("a");
    const b = model.write("b");
    const h = harness(model);
    const result = await h.pass();
    expect(result).toEqual({ claimed: 1, events: 2, failed: 0 });
    expect(h.ids()).toEqual([`${ORG}:${a.id}`, `${ORG}:${b.id}`]);
    const call = h.sent[0];
    expect(verifyWebhookSignature(SECRET, call?.init.headers[SIGNATURE_HEADER] ?? "", call?.init.body ?? "", Math.floor(T0 / 1000))).toBe(true);
    expect(dest.cursor).toEqual({ xact: b.xact, id: b.id });
    expect(dest).toMatchObject({ state: "active", failures: 0, nextAttemptAt: null, lastSuccessAt: T0 });
  });

  it("holds a row behind an open older transaction instead of skipping it", async () => {
    const model = new Model();
    const dest = model.addDest();
    const late = model.write("late", { open: true }); // lower id and xact, commits last
    const early = model.write("early");
    const h = harness(model);
    await h.pass();
    expect(h.sent).toHaveLength(0);
    expect(dest.cursor).toBeNull();
    expect(dest.nextAttemptAt).toBe(T0 + 2_000); // looks again shortly

    late.committed = true;
    model.now += 2_000;
    await h.pass({ kind: "due" });
    expect(h.ids()).toEqual([`${ORG}:${late.id}`, `${ORG}:${early.id}`]);
  });

  it("retries a 503 with backoff, becomes failing at the tenth failure, and announces it once", async () => {
    const model = new Model();
    const dest = model.addDest();
    model.write("a");
    const h = harness(model, () => 503);
    for (let i = 1; i <= 10; i++) {
      await h.pass();
      expect(dest.failures).toBe(i);
      model.now = dest.nextAttemptAt ?? model.now;
    }
    expect(dest.state).toBe("failing");
    expect(dest.cursor).toBeNull();
    const changes = model.rows.filter((r) => r.action === "audit_stream.state_changed");
    expect(changes.map((r) => r.reason)).toEqual(["active → failing: The webhook answered HTTP 503"]);
    expect(h.emails).toHaveLength(1);
    expect(h.alerts).toEqual(["system.audit_stream.state_changed"]);
  });

  it("stops as invalid on a 401 and never sends again on its own", async () => {
    const model = new Model();
    const dest = model.addDest();
    model.write("a");
    let status = 401;
    const h = harness(model, () => status);
    await h.pass();
    expect(dest).toMatchObject({ state: "invalid", nextAttemptAt: null });
    expect(h.emails[0]?.title).toBe('Audit stream "siem" is invalid');
    status = 200;
    model.write("b");
    model.now += 24 * 3_600_000;
    await h.pass();
    await h.pass({ kind: "due" });
    expect(h.sent).toHaveLength(1);
    expect(dest.state).toBe("invalid");
  });

  it("stops as invalid when the address is refused by the SSRF guard", async () => {
    const model = new Model();
    const dest = model.addDest();
    model.write("a");
    const refused = new Error("Refusing to connect to non-public address 10.0.0.1");
    refused.name = "SsrfError";
    const h = harness(model, () => refused);
    await h.pass();
    expect(dest.state).toBe("invalid");
    expect(dest.lastError).toContain("address was refused");
  });

  it("retries a network failure without stopping", async () => {
    const model = new Model();
    const dest = model.addDest();
    model.write("a");
    const h = harness(model, () => new Error("ECONNRESET"));
    await h.pass();
    expect(dest).toMatchObject({ state: "active", failures: 1, nextAttemptAt: T0 + 15_000 });
  });

  it("stops a destination whose stored config does not parse", async () => {
    const model = new Model();
    const dest = model.addDest({ config: { kind: "webhook", url: "http://plain.example/" } });
    model.write("a");
    const h = harness(model);
    await h.pass();
    expect(h.sent).toHaveLength(0);
    expect(dest.state).toBe("invalid");
  });

  it("records Datadog's too-old events as a gap and sends the rest", async () => {
    const model = new Model();
    const dest = model.addDest({
      kind: "datadog",
      config: { kind: "datadog", site: "datadoghq.com" },
      startsAt: T0 - 48 * 3_600_000,
    });
    model.write("old", { ts: T0 - 20 * 3_600_000 });
    const fresh = model.write("fresh");
    const h = harness(model);
    await h.pass();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe("https://http-intake.logs.datadoghq.com/api/v2/logs");
    const body: unknown = JSON.parse(h.sent[0]?.init.body ?? "[]");
    expect(Array.isArray(body) ? body.map((e: { alethia: { id: string } }) => e.alethia.id) : []).toEqual([`${ORG}:${fresh.id}`]);
    const gaps = model.rows.filter((r) => r.action === "audit_stream.gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.reason).toMatch(/^datadog_age: 1 events/);
    expect(dest.cursor?.id).toBe(fresh.id);
  });

  it("writes an S3 batch with credentials from the assumed role", async () => {
    const model = new Model();
    model.addDest({
      kind: "s3",
      secret: null,
      config: { kind: "s3", bucket: "audit-bucket", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/audit" },
    });
    const a = model.write("a");
    const h = harness(model);
    await h.pass();
    expect(h.sent).toHaveLength(1);
    const put = h.sent[0];
    expect(put?.url).toBe(`https://audit-bucket.s3.eu-central-1.amazonaws.com/${ORG}/2026/12/04/${a.id}-${a.id}.ndjson`);
    expect(put?.init.method).toBe("PUT");
    expect(put?.init.headers["x-amz-security-token"]).toBe("st");
  });

  it("drops the end of a claim an owner's edit overtook", async () => {
    const model = new Model();
    const dest = model.addDest();
    model.write("a");
    const h = harness(model, () => {
      dest.updatedAt = "edited"; // the owner saved while the request was in flight
      return 401;
    });
    await h.pass();
    expect(dest.state).toBe("active");
    expect(h.emails).toHaveLength(0);
  });

  it("claims each destination once per pass", async () => {
    const model = new Model();
    model.addDest();
    const h = harness(model);
    const result = await h.pass({ kind: "org", orgId: ORG });
    expect(result.claimed).toBe(1);
  });
});

describe("startAuditStreamWorker", () => {
  it("runs under the supervised loop, wakes on an organization's activity, and stops", async () => {
    const model = new Model();
    model.addDest();
    const h = harness(model);
    const registered: string[] = [];
    const supervised: string[] = [];
    let listener: ((orgId: string) => void) | null = null;
    const core: Pick<CoreContext, "loops" | "onActivityAppended"> = {
      loops: {
        register: (id, opts) => {
          registered.push(id);
          return {
            id,
            intervalMs: opts.intervalMs,
            degradedMultiplier: 3,
            createdAt: "",
            lastRunAt: null,
            lastSuccessAt: null,
            lastErrorAt: null,
            lastError: null,
            lastDurationMs: null,
            runs: 0,
            failures: 0,
            lastResult: null,
          };
        },
        supervise: async (id, fn) => {
          supervised.push(id);
          return fn();
        },
      },
      onActivityAppended: (fn) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
    };
    const stop = startAuditStreamWorker(core, h.deps);
    expect(registered).toEqual(["audit-stream-delivery"]);
    const row = model.write("a");
    const wake: (orgId: string) => void = listener ?? (() => {});
    wake(ORG);
    await stop();
    expect(supervised.length).toBeGreaterThan(0);
    expect(listener).toBeNull();
    expect(h.ids()).toContain(`${ORG}:${row.id}`);
  });
});
