// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The platform-operator allowlist, `PLATFORM_ADMIN_EMAILS` — the staff app's act-capable rule
// (apps/admin/lib/auth/staff.ts `isPlatformAdmin`), read the same way here: comma-separated,
// trimmed, case-insensitive, and empty (nobody) when unset. Pure, so the internal routes and the
// session gate (./staff.ts) share it without pulling in the session.

/** The lowercased `PLATFORM_ADMIN_EMAILS` allowlist (comma-separated); empty when unset. */
export function platformAdminAllowlist(
	env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
	return (env.PLATFORM_ADMIN_EMAILS ?? "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * Whether an email is on `PLATFORM_ADMIN_EMAILS` (case-insensitive). `env` defaults to
 * `process.env`; tests pass their own map.
 */
export function isPlatformAdminEmail(
	email: string | null | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	if (!email) return false;
	return platformAdminAllowlist(env).includes(email.trim().toLowerCase());
}
