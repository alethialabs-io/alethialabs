// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The audit-stream delivery worker (editions identity spec §7.2, §7.3).
//
// WHAT WAKES IT. The activity log's insert trigger notifies on the `alethia_change` channel, and
// `CoreContext.onActivityAppended` hands the worker the organization: it then claims that
// organization's destinations. NOTIFY is delivered at COMMIT, so the rows it announces are readable
// (or, if an older transaction is still open, held — see ./store). The only timer is the backoff
// timer: every {@link TICK_MS} it claims the destinations whose retry is due, and nothing else. At
// boot one pass claims every destination, for whatever was written while no worker listened.
//
// SUPERVISION. Every pass runs under the console's supervised-loop registry (`CoreContext.loops`,
// lib/observability/heartbeats.ts), so /api/health reports this loop's last run, success and error
// like every other in-process loop.
//
// GUARANTEES, as built:
//   - at least once: the cursor advances only after the destination answered 2xx for the batch; a
//     crash between the answer and the cursor write resends the batch, with the same event ids;
//   - in order within an organization: one claim per destination at a time, batches in
//     `(xact_id, id)` order, and a batch is never sent before the one before it succeeded;
//   - never skipping a late commit: rows are read only below the transaction horizon (./store);
//   - nothing before the destination was created (Q25);
//   - a lapsed licence or plan does not stop delivery (Q20, Q36): the worker decides no entitlement.

import type { CoreContext, OwnerNotice } from "@/lib/enterprise";
import type { AuditStreamConfig } from "@/types/jsonb.types";
import {
  type AwsCredentials,
  AWS_TOKEN_AUDIENCE,
  assumeRoleWithWebIdentity,
  auditStreamSubject,
  errorMessage,
  signedPutObject,
  type TextFetch,
} from "./aws";
import { parseConfig, parseSecret } from "./config";
import { type ActivityRow, toEvent } from "./envelope";
import {
  type AttemptOutcome,
  afterAttempt,
  BATCH_SIZE,
  classifyStatus,
  DATADOG_MAX_AGE_HOURS,
  HELD_ROWS_RETRY_MS,
  MAX_BATCHES_PER_CLAIM,
  privateDestinationsAllowed,
  RETENTION_DAYS,
} from "./policy";
import {
  datadogRequest,
  type PreparedRequest,
  s3ObjectKey,
  SECRET_FIELD,
  splunkRequest,
  webhookBody,
  webhookRequest,
} from "./requests";
import {
  advanceCursor,
  type ClaimedDestination,
  type ClaimScope,
  claimDestination,
  endClaim,
  heldRowsExist,
  readBatch,
  recordStreamEvent,
  retentionGap,
  type StreamDb,
} from "./store";

/** The supervised loop's id (lib/observability/heartbeats.ts). */
export const LOOP_ID = "audit-stream-delivery";

/** The backoff timer's period. */
export const TICK_MS = 5_000;

/** How many destinations one pass delivers to at once. */
const CONCURRENCY = 4;

/** At most this many claims per lane of a pass; a busier instance continues on the next pass. */
const CLAIMS_PER_LANE = 25;

/** How long one request to a destination may take. */
const REQUEST_TIMEOUT_MS = 10_000;

/** The activity-log actor of the stream's own events (lib/authz/system-actor.ts `SYSTEM_ACTOR_ID`). */
export const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-000000000001";

/** The alert event a state change raises (lib/alerts/catalog.ts naming: `system.<domain>.<event>`). */
export const STATE_CHANGED_ALERT = "system.audit_stream.state_changed";

/** An HTTP response, as far as the worker reads one. */
export interface StatusResponse {
  status: number;
}

/** One request as the worker sends it: always a string body with plain headers. */
export interface DeliverInit {
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** Everything the worker does I/O through. Built from `CoreContext` by {@link depsFromCore}. */
export interface AuditStreamDeps {
  db: StreamDb;
  openSecret: CoreContext["openSecret"];
  /** A request to a customer-supplied URL through the SSRF guard (`CoreContext.safeDeliver`). */
  safeDeliver: (url: string, init: DeliverInit) => Promise<StatusResponse>;
  /** A request that may reach a private address — used only where {@link AuditStreamDeps.allowPrivate}. */
  directDeliver: (url: string, init: DeliverInit) => Promise<StatusResponse>;
  /** Whether private addresses are allowed on this instance (./policy `privateDestinationsAllowed`). */
  allowPrivate: () => boolean;
  /** The STS client for S3's role assumption (a fixed AWS endpoint, not a customer URL). */
  stsFetch: TextFetch;
  oidcIssuer: Pick<CoreContext["oidcIssuer"], "configured" | "mintToken">;
  emailOrgOwners: CoreContext["emailOrgOwners"];
  emitAlertEvent: CoreContext["emitAlertEvent"];
  now: () => number;
  log: (message: string, detail?: unknown) => void;
}

/** What one pass did, for the loop's heartbeat. Counts only; never an event or a destination. */
export interface PassResult {
  claimed: number;
  events: number;
  failed: number;
}

/** One request through the instance's transport, read as an outcome. */
async function sendRequest(deps: AuditStreamDeps, request: PreparedRequest): Promise<AttemptOutcome> {
  try {
    const response = deps.allowPrivate()
      ? await deps.directDeliver(request.url, request.init)
      : await deps.safeDeliver(request.url, request.init);
    return classifyStatus(response.status, request.what);
  } catch (err) {
    if (err instanceof Error && err.name === "SsrfError") {
      return { kind: "invalid", error: `${request.what}'s address was refused: ${err.message}` };
    }
    return { kind: "retry", error: `${request.what} could not be reached: ${errorMessage(err)}` };
  }
}

/** Sends one batch to a destination. */
type Sender = (rows: readonly ActivityRow[]) => Promise<AttemptOutcome>;

/** The opened secret of a destination, or an outcome saying why there is none. */
function openSecretValue(deps: AuditStreamDeps, dest: ClaimedDestination): string | AttemptOutcome {
  const envelope = parseSecret(dest.secret);
  if (envelope === null) return { kind: "invalid", error: "The destination has no stored secret." };
  let fields: Record<string, string>;
  try {
    fields = deps.openSecret(envelope);
  } catch {
    // The instance's keyring cannot open it: an operator's fix, not the owner's, so it is retried.
    return { kind: "retry", error: "The destination's secret could not be opened on this instance." };
  }
  const value = fields[SECRET_FIELD];
  if (typeof value !== "string" || value.length === 0) {
    return { kind: "invalid", error: "The destination's stored secret is empty." };
  }
  return value;
}

/** Credentials of S3 destinations, kept until a minute before they expire. */
type CredentialCache = Map<string, { roleArn: string; credentials: AwsCredentials }>;

/** The sender of an S3 destination: assume the role, then one `PutObject` per batch. */
function s3Sender(
  deps: AuditStreamDeps,
  dest: ClaimedDestination,
  config: Extract<AuditStreamConfig, { kind: "s3" }>,
  cache: CredentialCache,
): Sender {
  return async (rows) => {
    const now = deps.now();
    let credentials = cache.get(dest.id);
    if (!credentials || credentials.roleArn !== config.role_arn || credentials.credentials.expiresAt - 60_000 < now) {
      if (!deps.oidcIssuer.configured()) {
        return { kind: "invalid", error: "This instance has no OIDC issuer, so it cannot assume an AWS role." };
      }
      let token: string;
      try {
        token = await deps.oidcIssuer.mintToken({
          audience: AWS_TOKEN_AUDIENCE,
          subject: auditStreamSubject(dest.orgId),
          ttlSeconds: 300,
        });
      } catch (err) {
        return { kind: "retry", error: `The OIDC issuer could not mint a token: ${errorMessage(err)}` };
      }
      const assumed = await assumeRoleWithWebIdentity(deps.stsFetch, {
        region: config.region,
        roleArn: config.role_arn,
        token,
        sessionName: `alethia-audit-stream-${dest.id.slice(0, 8)}`,
        now,
      });
      if (!assumed.ok) return { kind: assumed.rejected ? "invalid" : "retry", error: assumed.error };
      credentials = { roleArn: config.role_arn, credentials: assumed.credentials };
      cache.set(dest.id, credentials);
    }
    const first = rows[0];
    const last = rows[rows.length - 1];
    if (first === undefined || last === undefined) return { kind: "delivered" };
    const body = webhookBody("ndjson", rows.map(toEvent));
    const put = signedPutObject({
      bucket: config.bucket,
      region: config.region,
      key: s3ObjectKey(config, dest.orgId, first, last.id),
      body,
      contentType: "application/x-ndjson",
      credentials: credentials.credentials,
      now,
    });
    const outcome = await sendRequest(deps, { url: put.url, what: "S3", init: { method: "PUT", headers: put.headers, body } });
    // A refused write may mean the session lost a permission; the next attempt assumes the role again.
    if (outcome.kind !== "delivered") cache.delete(dest.id);
    return outcome;
  };
}

/** The sender of a destination, or the outcome that stops it before anything is sent. */
function senderFor(deps: AuditStreamDeps, dest: ClaimedDestination, cache: CredentialCache): Sender | AttemptOutcome {
  const config = parseConfig(dest.kind, dest.config);
  if (config === null) return { kind: "invalid", error: "The destination's configuration is not valid." };
  if (config.kind === "s3") return s3Sender(deps, dest, config, cache);
  const secret = openSecretValue(deps, dest);
  if (typeof secret !== "string") return secret;
  switch (config.kind) {
    case "webhook":
      return (rows) => sendRequest(deps, webhookRequest(config, secret, rows.map(toEvent), Math.floor(deps.now() / 1000)));
    case "splunk_hec":
      return (rows) => sendRequest(deps, splunkRequest(config, secret, rows.map(toEvent)));
    case "datadog":
      return (rows) => sendRequest(deps, datadogRequest(config, secret, rows.map(toEvent)));
  }
}

/** The notice a state change sends the owners. */
function stateNotice(dest: ClaimedDestination, to: ClaimedDestination["state"], error: string | null): OwnerNotice {
  const summaries: Record<ClaimedDestination["state"], string> = {
    active: `The audit stream "${dest.name}" is delivering again. Events held while it was failing have been sent.`,
    failing: `The audit stream "${dest.name}" has failed repeatedly and is retrying, up to every 15 minutes. Events are kept and sent once it recovers.`,
    invalid: `The audit stream "${dest.name}" has stopped: the destination refused the request or its configuration is not valid. Nothing is sent until an owner edits or re-validates it. Events are kept for the activity log's ${RETENTION_DAYS}-day retention.`,
  };
  return {
    title: `Audit stream "${dest.name}" is ${to}`,
    summary: error ? `${summaries[to]} Last error: ${error}` : summaries[to],
  };
}

/**
 * Says a state change everywhere the spec asks (Q29): an `audit_stream.state_changed` event in the
 * organization's activity log, an alert event, and an email to every active owner.
 */
async function announceStateChange(
  deps: AuditStreamDeps,
  dest: ClaimedDestination,
  to: ClaimedDestination["state"],
  error: string | null,
): Promise<void> {
  const reason = `${dest.state} → ${to}${error ? `: ${error}` : ""}`;
  await recordStreamEvent(
    deps.db,
    { orgId: dest.orgId, destinationId: dest.id, destinationName: dest.name, action: "audit_stream.state_changed", reason },
    SYSTEM_ACTOR_ID,
  );
  const notice = stateNotice(dest, to, error);
  deps.emitAlertEvent(dest.orgId, STATE_CHANGED_ALERT, {
    title: notice.title,
    summary: notice.summary,
    severity: to === "active" ? "info" : to === "failing" ? "warning" : "critical",
    action: "audit_stream.state_changed",
    resource_type: "audit_stream_destination",
    resource_id: dest.id,
    reason,
    // One identity for the destination's condition, so an on-call destination opens one incident
    // when it fails and the return to active resolves it (lib/alerts/channels/pagerduty.ts).
    subject_key: `audit-stream:${dest.id}`,
    resolved: to === "active",
  });
  try {
    await deps.emailOrgOwners(dest.orgId, notice);
  } catch (err) {
    deps.log("[audit-stream] could not email the owners of a state change", { destination: dest.id, err });
  }
}

/** Rows Datadog will not accept, skipped as a gap: how many, and the range they span. */
interface SkippedRange {
  count: number;
  firstTs: string;
  lastTs: string;
  firstId: string;
  lastId: string;
}

/** Extends a skipped range with rows. */
function extendSkipped(range: SkippedRange | null, rows: readonly ActivityRow[]): SkippedRange | null {
  let out = range;
  for (const row of rows) {
    out = out
      ? { ...out, count: out.count + 1, lastTs: row.ts, lastId: row.id }
      : { count: 1, firstTs: row.ts, lastTs: row.ts, firstId: row.id, lastId: row.id };
  }
  return out;
}

/**
 * Delivers what one claimed destination has waiting, then ends the claim. Answers how many events it
 * sent and whether the attempt failed.
 */
export async function deliverClaimed(
  deps: AuditStreamDeps,
  dest: ClaimedDestination,
  cache: CredentialCache = new Map(),
): Promise<{ events: number; failed: boolean }> {
  const horizon = await retentionGap(deps.db, dest);
  if (horizon !== null) {
    await recordStreamEvent(
      deps.db,
      {
        orgId: dest.orgId,
        destinationId: dest.id,
        destinationName: dest.name,
        action: "audit_stream.gap",
        reason: `retention: events this destination had not delivered before ${horizon} may have been removed by the activity log's ${RETENTION_DAYS}-day retention`,
      },
      SYSTEM_ACTOR_ID,
    );
  }

  const sender = senderFor(deps, dest, cache);
  let failure: AttemptOutcome | null = typeof sender === "function" ? null : sender;
  let delivered = false;
  let events = 0;
  let caughtUp = false;
  let cursor = dest.cursor;
  let skipped: SkippedRange | null = null;

  if (typeof sender === "function") {
    for (let batch = 0; batch < MAX_BATCHES_PER_CLAIM; batch++) {
      const rows = await readBatch(deps.db, dest, cursor, BATCH_SIZE);
      const last = rows[rows.length - 1];
      if (last === undefined) {
        caughtUp = true;
        break;
      }
      // Datadog refuses events older than its intake window: they are recorded as a gap, not sent.
      const stale = dest.kind === "datadog" ? rows.filter((row) => row.tooOldForDatadog) : [];
      const toSend = stale.length > 0 ? rows.filter((row) => !row.tooOldForDatadog) : rows;
      if (toSend.length > 0) {
        const outcome = await sender(toSend);
        if (outcome.kind !== "delivered") {
          failure = outcome;
          break;
        }
        delivered = true;
        events += toSend.length;
      }
      skipped = extendSkipped(skipped, stale);
      cursor = { xactId: last.xactId, id: last.id };
      await advanceCursor(deps.db, dest.id, cursor);
      if (rows.length < BATCH_SIZE) {
        caughtUp = true;
        break;
      }
    }
  }

  if (skipped !== null) {
    await recordStreamEvent(
      deps.db,
      {
        orgId: dest.orgId,
        destinationId: dest.id,
        destinationName: dest.name,
        action: "audit_stream.gap",
        reason:
          `datadog_age: ${skipped.count} events written ${skipped.firstTs} to ${skipped.lastTs} (activity ids ` +
          `${skipped.firstId} to ${skipped.lastId}) were older than Datadog accepts (${DATADOG_MAX_AGE_HOURS} hours) and were not sent`,
      },
      SYSTEM_ACTOR_ID,
    );
  }

  // The state the claim ends in. A delivery earlier in this claim resets the count before a later
  // failure is counted; a claim that sent nothing and failed nothing leaves the state as it was.
  const reset: Pick<ClaimedDestination, "state" | "consecutiveFailures"> = { state: "active", consecutiveFailures: 0 };
  const before = delivered ? reset : dest;
  const result = failure
    ? afterAttempt(before, failure)
    : delivered
      ? afterAttempt(before, { kind: "delivered" })
      : { state: dest.state, consecutiveFailures: dest.consecutiveFailures, lastError: dest.lastError, retryInMs: null };
  let retryInMs = result.retryInMs;
  if (!failure) {
    if (!caughtUp) retryInMs = 0;
    else if (await heldRowsExist(deps.db, dest, cursor)) retryInMs = HELD_ROWS_RETRY_MS;
  }
  const stateChanged = result.state !== dest.state;
  const ended = await endClaim(deps.db, dest, {
    state: result.state,
    consecutiveFailures: result.consecutiveFailures,
    lastError: result.lastError,
    retryInMs,
    delivered,
    stateChanged,
  });
  // Only the claim that wrote the change announces it: a claim an owner's edit overtook wrote nothing.
  if (ended && stateChanged) await announceStateChange(deps, dest, result.state, result.lastError);
  return { events, failed: failure !== null };
}

/**
 * One pass over `scope`: up to {@link CONCURRENCY} lanes, each claiming and delivering destinations
 * until none is left. A destination is claimed at most once per pass.
 */
export async function runPass(deps: AuditStreamDeps, scope: ClaimScope, cache: CredentialCache): Promise<PassResult> {
  const seen: string[] = [];
  const result: PassResult = { claimed: 0, events: 0, failed: 0 };
  const lane = async (): Promise<void> => {
    for (let i = 0; i < CLAIMS_PER_LANE; i++) {
      const dest = await claimDestination(deps.db, scope, seen);
      if (dest === null) return;
      seen.push(dest.id);
      result.claimed++;
      try {
        const done = await deliverClaimed(deps, dest, cache);
        result.events += done.events;
        if (done.failed) result.failed++;
      } catch (err) {
        // The claim's lease runs out and the destination is claimed again; nothing was skipped.
        result.failed++;
        deps.log("[audit-stream] delivery to a destination failed unexpectedly", { destination: dest.id, err });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  return result;
}

/** A request with a timeout that may reach a private address (a self-managed operator's opt-in, Q27). */
async function directDeliver(url: string, init: DeliverInit): Promise<StatusResponse> {
  if (new URL(url).protocol !== "https:") throw new Error("Only HTTPS destinations are allowed.");
  const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  await response.body?.cancel().catch(() => {});
  return { status: response.status };
}

/** The STS client: one POST, the body read as text. */
async function stsFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
): Promise<{ status: number; text: string }> {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return { status: response.status, text: await response.text() };
}

/** The worker's I/O, from the core capabilities. */
export function depsFromCore(core: CoreContext): AuditStreamDeps {
  return {
    db: core.db,
    openSecret: core.openSecret,
    safeDeliver: (url, init) => core.safeDeliver(url, init),
    directDeliver,
    allowPrivate: () => privateDestinationsAllowed(process.env),
    stsFetch,
    oidcIssuer: core.oidcIssuer,
    emailOrgOwners: core.emailOrgOwners,
    emitAlertEvent: core.emitAlertEvent,
    now: () => Date.now(),
    log: (message, detail) => console.error(message, detail),
  };
}

/** What a pass is asked to look at; accumulated while a pass runs and drained after it. */
interface Pending {
  all: boolean;
  due: boolean;
  orgs: Set<string>;
}

/**
 * Starts the worker: the activity-log subscription, the backoff timer and the boot pass, all under
 * the supervised loop {@link LOOP_ID}. Answers how to stop it; stopping waits for the pass in flight.
 */
export function startAuditStreamWorker(
  core: Pick<CoreContext, "loops" | "onActivityAppended">,
  deps: AuditStreamDeps,
): () => Promise<void> {
  // Degraded only after three minutes without a finished pass: one pass can wait on several slow
  // receivers (each request may take ten seconds), and that is not a stuck loop.
  void core.loops
    .register(LOOP_ID, { intervalMs: TICK_MS, degradedMultiplier: 36 })
    .catch((err) => deps.log("[audit-stream] could not register the supervised loop", { err }));
  const cache: CredentialCache = new Map();
  const pending: Pending = { all: true, due: false, orgs: new Set() };
  let stopped = false;
  let inFlight: Promise<unknown> | null = null;

  /** Runs every pending pass, in turn, until nothing is pending. */
  const drain = async (): Promise<PassResult> => {
    const total: PassResult = { claimed: 0, events: 0, failed: 0 };
    const add = (r: PassResult) => {
      total.claimed += r.claimed;
      total.events += r.events;
      total.failed += r.failed;
    };
    while (!stopped && (pending.all || pending.due || pending.orgs.size > 0)) {
      if (pending.all) {
        pending.all = false;
        pending.due = false;
        pending.orgs.clear();
        add(await runPass(deps, { kind: "all" }, cache));
        continue;
      }
      const orgs = [...pending.orgs];
      pending.orgs.clear();
      for (const orgId of orgs) add(await runPass(deps, { kind: "org", orgId }, cache));
      if (pending.due) {
        pending.due = false;
        add(await runPass(deps, { kind: "due" }, cache));
      }
    }
    return total;
  };

  /** Starts a drain unless one is running (that one picks up what is pending). */
  const kick = (): void => {
    if (stopped || inFlight) return;
    inFlight = core.loops.supervise(LOOP_ID, drain).finally(() => {
      inFlight = null;
      if (pending.all || pending.due || pending.orgs.size > 0) kick();
    });
  };

  const unsubscribe = core.onActivityAppended((orgId) => {
    pending.orgs.add(orgId);
    kick();
  });
  const timer = setInterval(() => {
    pending.due = true;
    kick();
  }, TICK_MS);
  timer.unref?.();
  kick();

  return async () => {
    stopped = true;
    clearInterval(timer);
    unsubscribe();
    if (inFlight) await inFlight;
  };
}
