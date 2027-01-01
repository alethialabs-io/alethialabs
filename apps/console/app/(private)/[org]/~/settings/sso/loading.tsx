// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { SsoSkeleton } from "@/components/settings/sso/sso-skeleton";

/**
 * Instant skeleton for the settings/sso route: every section the page draws, under its real heading
 * (org settings design 2026-12-31, Δ5), or sign-in requirements and the upsell without the plan.
 * Synchronous (CON-M4): the gate comes from the workspace store, not from awaiting the actor.
 */
export default function SsoLoading() {
	return <SsoSkeleton />;
}
