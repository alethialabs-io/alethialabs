// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The address of an incident.io destination: an HTTP alert source. incident.io shows two values when
// one is created (Alerts → Sources → HTTP): the source's URL,
// `https://api.incident.io/v2/alert_events/http/<alert source config id>`, and a secret token. Both
// are needed to send (POST /v2/alert_events/http/{alert_source_config_id}, authorised by that token —
// not by an account API key).
//
// The source is named by its URL or by its config ID (the URL's last segment); either is accepted, and
// the URL is what is stored.
//
// The token may arrive on its own (the console form asks for it in a second field) or inside the URL
// as `?token=…`, which incident.io also accepts and which lets the CLI's single `--url` carry it. Either
// way it is split off here and stored as its own encrypted field, so the URL that is stored, sent to
// and logged never holds the secret.

/** incident.io's API host; an incident.io destination posts nowhere else. */
export const INCIDENT_IO_HOST = "api.incident.io";

const SOURCE_PATH = /^\/v2\/alert_events\/http\/([A-Za-z0-9_-]{8,64})\/?$/;
/** A bare alert source config ID (incident.io's are 26-character ULIDs). */
const CONFIG_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The URL incident.io's HTTP alert source `configId` receives events at. */
function sourceUrl(configId: string): string {
	return `https://${INCIDENT_IO_HOST}/v2/alert_events/http/${configId}`;
}

/** An incident.io HTTP alert source: its URL without the token, and the token when the URL had one. */
export interface IncidentIoSource {
	url: string;
	token: string | null;
}

/**
 * The alert source `raw` names — a config ID, or an HTTP alert source URL — or null when it is
 * neither (another host, plain HTTP, another path). A `token` query parameter is taken out of the URL.
 */
export function parseIncidentIoSource(raw: string): IncidentIoSource | null {
	const trimmed = raw.trim();
	if (CONFIG_ID.test(trimmed)) return { url: sourceUrl(trimmed), token: null };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" || parsed.hostname !== INCIDENT_IO_HOST || parsed.port !== "") return null;
	const match = SOURCE_PATH.exec(parsed.pathname);
	if (!match) return null;
	const token = parsed.searchParams.get("token")?.trim() ?? "";
	return { url: sourceUrl(match[1]), token: token === "" ? null : token };
}

/** What a URL that is not an incident.io HTTP alert source is told. */
export const INCIDENT_IO_URL_MESSAGE =
	"Paste the URL of an incident.io HTTP alert source (https://api.incident.io/v2/alert_events/http/<config ID>), or its config ID. In incident.io: Alerts → Sources, on the HTTP source.";

/** What an incident.io destination with no secret token is told. */
export const INCIDENT_IO_TOKEN_MESSAGE =
	"incident.io needs the alert source's secret token as well as its URL. Both are on the HTTP source's setup page in incident.io.";
