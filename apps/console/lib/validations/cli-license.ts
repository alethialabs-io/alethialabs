// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for the instance license (EDN-E4-F1, #8937): the JSON the `/api/cli/license`
// routes answer and the `alethia license status` / `alethia license check` commands decode, and the
// body the check takes.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is only joined, not edited.
// A route imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test
// counts an answer as contracted only through that specifier). Import nothing at runtime from
// cli-contract.ts: it imports this module, and the cycle would leave this module's imports undefined
// while it loads.
//
// The shapes are the License page's own read (lib/license/read.ts) and Check a license's own answer
// (lib/license/check.ts), flattened to snake_case. Nothing here decides anything: who sees the
// licensee and who may check a license are decided in lib/license/manage.ts, as on the page.

import { z } from "zod";
import type { LicenseCheckResult, LicensePageRead } from "@/lib/license/types";

/** The longest license text accepted. A license is well under this; anything longer is not one. */
const MAX_LICENSE_LENGTH = 16_384;

/**
 * The body Check a license takes, in the console (`POST /api/license/check`) and from the CLI
 * (`POST /api/cli/license/check`): the license text, trimmed and non-empty. Text that fails it is
 * answered as `not-a-license`, never as a bad request.
 */
export const licenseCheckBody = z.object({ license: z.string().trim().min(1).max(MAX_LICENSE_LENGTH) });

/** The license states the instance reports, and `unknown` for one that could not be read. */
const licenseStateWire = z.enum(["active", "expiring", "grace", "expired", "invalid", "none", "unknown"]);

/** The installed license as the License page shows it, to the caller who asked. */
export const licenseStatusWire = z.object({
	/** `enterprise` when the enterprise build runs, `community` otherwise. */
	build: z.enum(["enterprise", "community"]),
	state: licenseStateWire,
	/** Who it is issued to. Null for a caller without `license:manage`, and when unknown. */
	licensed_to: z.string().nullable(),
	tier: z.string().nullable(),
	/** When it ends (ISO 8601); null for a license with no end, and for none. */
	expires_at: z.string().nullable(),
	/** When the grace period after `expires_at` ends (ISO 8601), or null. */
	grace_ends_at: z.string().nullable(),
	/** The features it unlocks now, in display order. Empty unless its state grants them. */
	capabilities: z.array(z.string()),
	/** Whether the caller holds `license:manage` at instance scope. */
	can_manage: z.boolean(),
});

/** GET /api/cli/license result. */
export const cliLicenseStatusResponse = z.object({ license: licenseStatusWire });

/**
 * What checking a license came to. One flat object rather than a union, so the CLI decodes it into
 * one struct: the fields a `kind` does not carry are null (or empty).
 *
 * - `valid`: it can be installed. Carries every field.
 * - `installed`: it is the license the instance runs now.
 * - `expired`: it verifies and its grace period is over. Carries the licensee and the dates.
 * - `unusable`: it cannot be used on this instance, for any reason; the reason is in the instance log.
 * - `not-a-license`: the text is not in the shape of a license.
 * - `failed`: the check did not run to an answer.
 */
export const licenseCheckWire = z.object({
	kind: z.enum(["valid", "installed", "expired", "unusable", "not-a-license", "failed"]),
	licensed_to: z.string().nullable(),
	tier: z.string().nullable(),
	expires_at: z.string().nullable(),
	grace_ends_at: z.string().nullable(),
	/** What installing it would unlock, in display order. Empty unless `valid`. */
	capabilities: z.array(z.string()),
	/** How many more (negative: fewer) features than the instance has now. Null unless `valid`. */
	capability_delta: z.number().int().nullable(),
	/** The license it would replace; null when none is installed, and unless `valid`. */
	replaces: z.object({ expires_at: z.string().nullable() }).nullable(),
});

/** POST /api/cli/license/check result. Nothing was stored. */
export const cliLicenseCheckResponse = z.object({ result: licenseCheckWire });

/** The License page's read as the wire carries it. */
export function licenseStatusWireOf(read: LicensePageRead): z.input<typeof licenseStatusWire> {
	const { status } = read;
	return {
		build: read.build,
		state: status.state,
		licensed_to: status.subject,
		tier: status.tier,
		expires_at: status.expiresAt,
		grace_ends_at: status.graceEndsAt,
		capabilities: [...status.capabilities],
		can_manage: read.canManage,
	};
}

/** Check a license's answer as the wire carries it. */
export function licenseCheckWireOf(result: LicenseCheckResult): z.input<typeof licenseCheckWire> {
	const none = {
		licensed_to: null,
		tier: null,
		expires_at: null,
		grace_ends_at: null,
		capabilities: [],
		capability_delta: null,
		replaces: null,
	};
	switch (result.kind) {
		case "valid":
			return {
				kind: "valid",
				licensed_to: result.subject,
				tier: result.tier,
				expires_at: result.expiresAt,
				grace_ends_at: result.graceEndsAt,
				capabilities: [...result.capabilities],
				capability_delta: result.capabilityDelta,
				replaces: result.replaces === null ? null : { expires_at: result.replaces.expiresAt },
			};
		case "expired":
			return { ...none, kind: "expired", licensed_to: result.subject, expires_at: result.expiresAt, grace_ends_at: result.graceEndsAt };
		default:
			return { ...none, kind: result.kind };
	}
}

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const licenseCliContract = {
	LicenseStatusResponse: cliLicenseStatusResponse,
	LicenseCheckResponse: cliLicenseCheckResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const licenseCliFixtures: Record<keyof typeof licenseCliContract, string> = {
	LicenseStatusResponse: "license_status.json",
	LicenseCheckResponse: "license_check.json",
};
