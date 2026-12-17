// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The stages, in the order a change is promoted through them. Its own module so the new-environment
 * dialog, which the shell can open on any page, does not bring the environments list's server-side
 * paging (and drizzle with it) into every page's first load (#9475).
 */
export const ENVIRONMENT_STAGES = ["development", "staging", "production"] as const;
