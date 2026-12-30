// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { HealthStatus } from "@/lib/cloud-providers/health/types";

/**
 * The `last_passed_at` half of a health-probe UPDATE on `cloud_identities`. A result that came back
 * `connected` moves it to now; a degraded or failed result returns an empty patch, so the time the
 * account last passed survives every failure after it. Spread it beside `last_tested_at`, which
 * moves on every result.
 */
export function lastPassedPatch(
	status: HealthStatus,
	now: Date = new Date(),
): { last_passed_at?: Date } {
	return status === "connected" ? { last_passed_at: now } : {};
}
