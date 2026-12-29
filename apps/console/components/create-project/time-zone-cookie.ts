// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `tz` cookie: the browser's IANA time zone, written by the create screen after its first visit
// so the server's render can deduce a region from it (a project's default region follows the
// person's time zone when nothing better is known). Without it the region was deduced with no zone,
// then moved once the browser said where it was.

/** The cookie's name. */
export const TZ_COOKIE = "tz";

/** An IANA zone name ("Europe/Sofia", "America/Argentina/Buenos_Aires", "UTC"), and nothing else. */
const TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+-]{0,31}(\/[A-Za-z0-9_+-]{1,32}){0,2}$/;

/** Whether `value` has the shape of an IANA zone name; the cookie is ignored otherwise. */
export function isTimeZoneName(value: string): boolean {
	return TIME_ZONE.test(value);
}

/** The zone a `tz` cookie value names, or `""` when it is absent or not a zone name. */
export function timeZoneFromCookie(raw: string | undefined): string {
	if (raw === undefined) return "";
	let value: string;
	try {
		value = decodeURIComponent(raw);
	} catch {
		return "";
	}
	return isTimeZoneName(value) ? value : "";
}
