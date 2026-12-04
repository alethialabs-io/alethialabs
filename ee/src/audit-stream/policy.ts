// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The delivery policy of audit-log streaming (editions identity spec §7.2, §7.3, Q26, Q27, Q29), as
// pure functions: what a response means, how long to wait before the next attempt, and which state
// a destination is in after an attempt. ./worker applies them; nothing here does I/O.

import type { AuditStreamState } from "@/lib/db/schema/enterprise-identity";

/** At most this many events go in one request (one S3 object, one webhook body). */
export const BATCH_SIZE = 100;

/** At most this many batches are sent in one claim of a destination; the rest wait for the next claim. */
export const MAX_BATCHES_PER_CLAIM = 50;

/** The first wait after a failure. Each later failure doubles it, up to {@link MAX_BACKOFF_MS}. */
export const BASE_BACKOFF_MS = 15_000;

/** The longest wait between two attempts (Q26: "up to 15 minutes between attempts"). */
export const MAX_BACKOFF_MS = 15 * 60_000;

/**
 * A destination becomes `failing` at this many consecutive failures (Q29: "after 10 failures or 1
 * hour"). The backoff schedule puts the tenth failure 3,645 seconds of waiting after the first
 * (15 + 30 + 60 + 120 + 240 + 480 + 900 × 3), so the counter crosses both limits at the same
 * attempt; no separate clock is kept.
 */
export const FAILING_AFTER_FAILURES = 10;

/** How long a claim holds a destination before another worker may take it over. */
export const LEASE_MS = 2 * 60_000;

/** How soon to look again when committed rows wait behind an older open transaction. */
export const HELD_ROWS_RETRY_MS = 2_000;

/**
 * The activity log's retention (`gc_authz_activity_log`, `AUTHZ_ACTIVITY_RETENTION_DAYS` in
 * lib/reconcile/gc.ts). A destination that has not delivered for this long may have lost events to
 * the retention GC, which is recorded as a gap (Q26).
 */
export const RETENTION_DAYS = 365;

/** Datadog's log intake refuses events older than this (Q26); older events are recorded as a gap. */
export const DATADOG_MAX_AGE_HOURS = 18;

/** `last_error` is at most this long (a CHECK on the column). */
export const MAX_ERROR_LENGTH = 500;

/** What one delivery attempt came to. */
export type AttemptOutcome =
  | { kind: "delivered" }
  /** Worth trying again: 408, 429, 5xx, any other unexpected status, or a network failure. */
  | { kind: "retry"; error: string }
  /** Stops sending until an owner fixes it: 400, 401, 403, an SSRF refusal or a bad config. */
  | { kind: "invalid"; error: string };

/**
 * What an HTTP status means for a destination (Q29). 2xx is delivered; 400, 401 and 403 mean the
 * request or its credential is wrong and will stay wrong, so the destination is `invalid`; every
 * other status (408, 429, 5xx, and the 3xx and 4xx a receiver can return while it is being fixed) is
 * retried — a destination is never stopped for a transient error.
 */
export function classifyStatus(status: number, what: string): AttemptOutcome {
  if (status >= 200 && status < 300) return { kind: "delivered" };
  if (status === 400 || status === 401 || status === 403) {
    return { kind: "invalid", error: `${what} answered HTTP ${status}` };
  }
  return { kind: "retry", error: `${what} answered HTTP ${status}` };
}

/**
 * The wait before the next attempt after `failures` consecutive failures (1 or more): 15 seconds,
 * doubling, at most 15 minutes.
 */
export function backoffMs(failures: number): number {
  const exponent = Math.max(0, Math.min(failures - 1, 20));
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
}

/** A destination's bookkeeping after one attempt, before it is written. */
export interface AttemptResult {
  state: AuditStreamState;
  consecutiveFailures: number;
  lastError: string | null;
  /** Milliseconds from now until the next attempt; null = none scheduled (idle, or stopped). */
  retryInMs: number | null;
}

/**
 * The state after an attempt (Q29). Delivered: `active`, the counter reset. Retry: the counter
 * grows, the state becomes `failing` at {@link FAILING_AFTER_FAILURES} and stays there while it keeps
 * retrying. Invalid: `invalid`, with nothing scheduled — it never recovers on its own; only an
 * owner's edit or re-validation puts it back to `active`.
 */
export function afterAttempt(
  previous: { state: AuditStreamState; consecutiveFailures: number },
  outcome: AttemptOutcome,
): AttemptResult {
  if (outcome.kind === "delivered") {
    return { state: "active", consecutiveFailures: 0, lastError: null, retryInMs: null };
  }
  const consecutiveFailures = previous.consecutiveFailures + 1;
  const lastError = redactError(outcome.error);
  if (outcome.kind === "invalid") {
    return { state: "invalid", consecutiveFailures, lastError, retryInMs: null };
  }
  const state: AuditStreamState =
    previous.state === "failing" || consecutiveFailures >= FAILING_AFTER_FAILURES ? "failing" : "active";
  return { state, consecutiveFailures, lastError, retryInMs: backoffMs(consecutiveFailures) };
}

/**
 * An error as it is stored and shown: no URL query string or credential-looking token survives, and
 * it is at most {@link MAX_ERROR_LENGTH} characters. The worker never puts a secret into an error on
 * purpose; this is the second line for a message a library composed.
 */
export function redactError(message: string): string {
  const cleaned = message
    // A URL's query and fragment can carry a token (a webhook URL with ?key=…).
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, "$1?…")
    // `Authorization: Splunk …`, `DD-API-KEY: …`, bearer tokens and AWS session material.
    .replace(/\b(Splunk|Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, "$1 …")
    .replace(/\b(ASIA|AKIA)[A-Z0-9]{12,}\b/g, "…")
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, "…")
    .trim();
  return cleaned.length > MAX_ERROR_LENGTH ? `${cleaned.slice(0, MAX_ERROR_LENGTH - 1)}…` : cleaned;
}

/** The environment variables a setting reads (a plain map, so a test passes only the ones it sets). */
export type EnvReader = Readonly<Record<string, string | undefined>>;

/** The environment switch a self-managed operator sets to allow destinations on private addresses (Q27). */
export const ALLOW_PRIVATE_DESTINATIONS_ENV = "ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS";

/**
 * Whether destinations on private addresses are allowed (Q27): only when the operator sets
 * {@link ALLOW_PRIVATE_DESTINATIONS_ENV} to `1` AND the instance is not the hosted service. The
 * hosted service always delivers through the SSRF guard, whatever its environment says.
 *
 * The same rule is read by the console when a destination is saved
 * (lib/validations/audit-stream.ts `privateDestinationsAllowed`); the two must agree.
 */
export function privateDestinationsAllowed(env: EnvReader): boolean {
  return env[ALLOW_PRIVATE_DESTINATIONS_ENV] === "1" && env.ALETHIA_DEPLOYMENT_MODE !== "hosted";
}
