// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { isAuthPagePath } from "./auth-routes";

/**
 * Validates a post-auth `next` redirect target. Returns `raw` only when it's a
 * same-origin **relative** path — guarding against open redirects. Rejects
 * absolute/protocol-relative URLs (`https://…`, `//host`), backslash tricks, and
 * control characters (CR/LF injection). Use everywhere a `?next=` becomes a nav.
 *
 * It also rejects the sign-in and sign-up pages themselves, canonical or alias
 * (`lib/auth/auth-routes.ts`): returning a person who just signed in to an auth page
 * is at best a loop, and an alias the `/{org}` wildcard read as an org slug was the
 * 404 a new account landed on (`next=/sign-up`). Every caller already falls back to
 * the console home on null.
 */
export function safeNext(raw: string | null | undefined): string | null {
	if (!raw) return null;
	// Must be a rooted path, but not protocol-relative ("//host") or "/\".
	if (!raw.startsWith("/")) return null;
	if (raw.startsWith("//") || raw.startsWith("/\\")) return null;
	// No scheme or backslashes.
	if (raw.includes("://") || raw.includes("\\")) return null;
	// No control characters (e.g. header/CRLF injection via the redirect).
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return null;
	}
	const pathname = raw.split(/[?#]/, 1)[0] ?? raw;
	if (isAuthPagePath(pathname)) return null;
	return raw;
}
