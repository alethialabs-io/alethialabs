// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No "use client": the route renders it from the bootstrap's refusal, and the provider table from a
// refusal that arrives while the page is open.

import { RegionRefusal } from "@/components/errors/region-refusal";

/**
 * The SSO page for a viewer without `member:view` (#6129): the read router refused the bootstrap
 * with FORBIDDEN, so this is the page's own render — distinct from an empty provider list, from a
 * plan gate and from a failure (RUBRIC B4). The console's one refused render (shared rule S8, org
 * settings design 2026-12-29), as the Access and Activity pages draw it.
 */
export function SsoNoAccess() {
	return <RegionRefusal refusal="forbidden" subject="single sign-on settings" />;
}
