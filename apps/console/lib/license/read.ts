// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// The License page's one read (EDN-E4, #6939): the instance edition (lib/edition/instance-edition.ts,
// the one reader of the license) shaped for the page, and whether the viewer may manage it.
//
// The license is INSTANCE-wide, so nothing here depends on which organization the address names:
// the same viewer reads the same answer at every org they belong to. Needs `org:view`.
//
// The licensee's name is withheld from anyone without `license:manage` (design Q8): it is contract
// information, and the status, tier and expiry are what explain the features.

import { authorizeQuiet } from "@/lib/authz/guard";
import { getInstanceEdition } from "@/lib/edition/instance-edition";
import type { InstanceEdition } from "@/types/edition.types";
import { type LicenseManagement, licenseManagementFor } from "./manage";
import type { LicensePageRead } from "./types";

/** Shapes the edition and the viewer's management answer into the page's read. Pure. */
export function licensePageReadOf(edition: InstanceEdition, management: LicenseManagement): LicensePageRead {
	const { license } = edition;
	return {
		build: edition.edition,
		status: {
			state: license.state,
			subject: management.canManage ? license.subject : null,
			tier: license.tier,
			expiresAt: license.expiresAt,
			graceEndsAt: license.graceEndsAt,
			capabilities: edition.capabilities,
		},
		canManage: management.canManage,
		contact: management.contact,
	};
}

/** The License page's read for the signed-in viewer. Throws a ForbiddenError without `org:view`. */
export async function readLicensePage(): Promise<LicensePageRead> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const [edition, management] = await Promise.all([getInstanceEdition(), licenseManagementFor(actor)]);
	return licensePageReadOf(edition, management);
}
