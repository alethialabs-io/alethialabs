// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The usage presets a staff member can apply to a test organization (#7985). Dependency-free, so the
// schema (its CHECK constraint, read by drizzle-kit), the routes and the staff toolbar (a client
// component) all read the one list. What each preset does is lib/test-org/presets.ts.

/** fresh: nothing used · near: about 90% of each limit · over: at or past each limit. */
export const TEST_ORG_USAGE_PRESETS = ["fresh", "near", "over"] as const;

/** One of `TEST_ORG_USAGE_PRESETS`. */
export type TestOrgUsagePreset = (typeof TEST_ORG_USAGE_PRESETS)[number];
