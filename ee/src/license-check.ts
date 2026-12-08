// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Checking a license an operator pasted into the console (EDN-E4, #6939, design Q1): the same
// verification the installed license gets (./license `verifyLicense`, against the same trusted
// keys), applied to text that is NOT installed. Nothing is stored and nothing is sent anywhere.
//
// THE ANSWER CARRIES NO REASON. A license that does not verify is `unusable`, whatever the cause;
// the cause is written to the instance log, the one place an operator can read it, and never into
// the answer the console renders. That keeps the console's one sentence true for every cause, and
// keeps the answer from telling anyone which part of a license to change.

import type { InstanceLicenseReport, LicenseCheckReport } from "@alethia/enterprise-api";
import {
  graceEndsAt,
  type InstanceLicense,
  licenseState,
  trustedKeys,
  type VerificationKey,
  verifyLicense,
} from "./license";

/**
 * The shape of a license: three dot-separated base64url segments. Text that is not this shape is
 * `not-a-license` without any verification, so a pasted sentence gets a sentence about pasting.
 */
const LICENSE_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** What {@link checkLicenseToken} decides from, so a test can fix every input. */
export interface LicenseCheckDeps {
  /** The instant the license's dates are compared against. */
  now: Date;
  /** The license the instance runs with (`ALETHIA_LICENSE_KEY`), or undefined when none is set. */
  installedToken: string | undefined;
  /** The capability names a verified license would grant at `now`; empty when it grants nothing. */
  capabilitiesOf: (instance: InstanceLicense, now: Date) => string[];
  /** The trusted keys; defaults to the ones the installed license is verified against. */
  keys?: () => Promise<VerificationKey[]>;
  /** Where the reason a license did not verify is written; defaults to the instance log. */
  log?: (line: string) => void;
}

/** An instant in Unix seconds as an ISO 8601 string, or null when there is none. */
function isoInstant(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

/** The trusted keys the installed license is verified against. */
async function defaultKeys(): Promise<VerificationKey[]> {
  return (await trustedKeys()).keys;
}

/** Writes one line to the instance log. */
function defaultLog(line: string): void {
  console.warn(line);
}

/**
 * Checks a pasted license: whether it is shaped like one, whether it verifies on this instance,
 * and, when it does, its state at `now`, what it would grant and whether it is the installed one.
 * Never throws: every failure is an outcome.
 */
export async function checkLicenseToken(raw: string, deps: LicenseCheckDeps): Promise<LicenseCheckReport> {
  const token = raw.trim();
  if (!LICENSE_SHAPE.test(token)) return { outcome: "not-a-license" };
  const log = deps.log ?? defaultLog;
  let instance: InstanceLicense;
  try {
    const keys = await (deps.keys ?? defaultKeys)();
    if (keys.length === 0) throw new Error("this build carries no licence verification key");
    instance = { verified: true, license: await verifyLicense(token, keys) };
  } catch (err) {
    log(`[license] a license checked in the console cannot be used: ${err instanceof Error ? err.message : String(err)}`);
    return { outcome: "unusable" };
  }
  const license = instance.license;
  if (license === undefined) return { outcome: "unusable" };
  const report: InstanceLicenseReport = {
    state: licenseState(instance, deps.now, true),
    subject: license.subject,
    tier: license.tier,
    expiresAt: isoInstant(license.expiresAt),
    graceEndsAt: isoInstant(graceEndsAt(license)),
  };
  return {
    outcome: "verified",
    installed: (deps.installedToken ?? "").trim() === token,
    license: report,
    capabilities: deps.capabilitiesOf(instance, deps.now),
  };
}
