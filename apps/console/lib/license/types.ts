// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The License page's contract (EDN-E4, #6939): what the server hands the page, and what checking a
// pasted license answers. Types only, so client components may import this file. The readers are
// ./read.ts (the page) and ./check.ts (Check a license).

import type { InstanceBuild, InstanceCapability, InstanceLicenseState } from "@/types/edition.types";
import type { LicenseContact } from "./manage";

/** The installed license as the page shows it. Instants are ISO 8601 strings. */
export interface LicenseStatusView {
	state: InstanceLicenseState;
	/** Who it is issued to. Null for anyone without `license:manage` (design Q8), and when unknown. */
	subject: string | null;
	tier: string | null;
	expiresAt: string | null;
	graceEndsAt: string | null;
	/** What it unlocks now, in display order. Empty unless its state grants. */
	capabilities: readonly InstanceCapability[];
}

/** The License page's one read. */
export interface LicensePageRead {
	/** Which build runs: the community build gets the "how to switch" empty state and nothing else. */
	build: InstanceBuild;
	status: LicenseStatusView;
	/** The viewer holds `license:manage` at instance scope (lib/license/manage.ts). */
	canManage: boolean;
	/** Who to ask, for a viewer who cannot manage it. */
	contact: LicenseContact;
}

/** What checking a pasted license came to, in the terms the Check a license sheet draws (B2, B3). */
export type LicenseCheckResult =
	/** The text is not in the shape of a license. */
	| { kind: "not-a-license" }
	/** It cannot be used on this instance, for any reason. The reason is in the instance log only. */
	| { kind: "unusable" }
	/** The check itself did not run to an answer. */
	| { kind: "failed" }
	/** It is the license the instance is running now. */
	| { kind: "installed" }
	/** It verifies and its grace period is over: installing it would turn nothing on. */
	| { kind: "expired"; subject: string; expiresAt: string | null; graceEndsAt: string | null }
	/** It can be installed. */
	| {
			kind: "valid";
			subject: string;
			tier: string;
			expiresAt: string | null;
			graceEndsAt: string | null;
			capabilities: readonly InstanceCapability[];
			/** How many more (or, negative, fewer) capabilities than the instance has now. */
			capabilityDelta: number;
			/** The end date of the license it replaces; null when none is installed or it has no end. */
			replaces: { expiresAt: string | null } | null;
	  };
