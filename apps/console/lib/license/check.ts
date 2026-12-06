// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// Check a license (EDN-E4, #6939, design Q1 and artboards B1–B3): verifies a pasted license on this
// instance and says what installing it would do. It is a READ: nothing is stored, the environment
// is never written, and nothing is sent to Alethia Labs. Installing stays the operator's step
// (`ALETHIA_LICENSE_KEY`, then a restart).
//
// The verification is the enterprise module's (`checkLicense`, ee/src/license-check.ts), reached
// only through the module the loader registered, like the edition report. Its answer is untrusted
// input: anything that is not the stated shape is a failed check, never a valid license.
//
// No refusal carries a reason. Every way a license cannot be used is one answer, `unusable`, and the
// module writes the cause to the instance log.

import { hasLicenseChecker, licenseStateGrants, parseLicenseCheckReport } from "@alethia/enterprise-api";
import { getEnterprise } from "@/lib/enterprise";
import { instanceCapabilities } from "@/lib/edition/instance-edition";
import type { InstanceCapability, InstanceEdition } from "@/types/edition.types";
import type { LicenseCheckResult } from "./types";

/** The capability names a report lists that this build knows, in display order. */
function knownCapabilities(names: readonly string[]): InstanceCapability[] {
	const reported = new Set(names);
	return instanceCapabilities().filter((name) => reported.has(name));
}

/**
 * Turns the module's raw answer into what the sheet draws, comparing it with the license the
 * instance runs now (`current`). Pure: the same inputs give the same answer.
 */
export function licenseCheckResultOf(raw: unknown, current: InstanceEdition): LicenseCheckResult {
	const report = parseLicenseCheckReport(raw);
	if (report === null) return { kind: "failed" };
	if (report.outcome === "not-a-license") return { kind: "not-a-license" };
	if (report.outcome === "unusable") return { kind: "unusable" };
	const { license } = report;
	if (license.state === "invalid" || license.state === "none" || license.subject === null) {
		return { kind: "unusable" };
	}
	if (report.installed) return { kind: "installed" };
	if (!licenseStateGrants(license.state)) {
		return { kind: "expired", subject: license.subject, expiresAt: license.expiresAt, graceEndsAt: license.graceEndsAt };
	}
	const capabilities = knownCapabilities(report.capabilities);
	const installed = current.license.state;
	const replaces = installed === "none" || installed === "unknown" || installed === "invalid" ? null : { expiresAt: current.license.expiresAt };
	return {
		kind: "valid",
		subject: license.subject,
		tier: license.tier ?? "enterprise",
		expiresAt: license.expiresAt,
		graceEndsAt: license.graceEndsAt,
		capabilities,
		capabilityDelta: capabilities.length - current.capabilities.length,
		replaces,
	};
}

/**
 * Checks a pasted license against this instance. `failed` when the build has no checker (the
 * community build) or the check throws; the caller has already decided the viewer may ask.
 */
export async function checkPastedLicense(token: string, current: InstanceEdition): Promise<LicenseCheckResult> {
	let enterprise: ReturnType<typeof getEnterprise>;
	try {
		enterprise = getEnterprise();
	} catch {
		return { kind: "failed" };
	}
	if (!hasLicenseChecker(enterprise)) return { kind: "failed" };
	try {
		return licenseCheckResultOf(await enterprise.checkLicense(token), current);
	} catch {
		return { kind: "failed" };
	}
}
