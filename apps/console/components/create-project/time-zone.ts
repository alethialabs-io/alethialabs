// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The viewer's time zone, kept in a cookie so the server can deduce the default region before the
// create form paints (CP-18). Not a client module: the route reads it, and the screen writes it.

/** The cookie the browser's time zone is kept in. */
export const TIME_ZONE_COOKIE = "alethia-tz";

/** The IANA zone names the cookie may hold: `Europe/Sofia`, `America/Argentina/Buenos_Aires`, `UTC`. */
const TIME_ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;

/**
 * The viewer's time zone from its cookie, when it is a zone name; `""` otherwise. The value comes
 * from the browser, so it only ever picks a default region and is never trusted for more.
 */
export function timeZoneFrom(value: string | undefined): string {
	if (value === undefined) return "";
	let zone: string;
	try {
		zone = decodeURIComponent(value);
	} catch {
		return "";
	}
	return zone.length <= 64 && TIME_ZONE_NAME.test(zone) ? zone : "";
}
