// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { parseIncidentIoSource } from "@/lib/alerts/incident-io-source";

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const URL_OF = `https://api.incident.io/v2/alert_events/http/${ID}`;

describe("an incident.io HTTP alert source", () => {
	it("is named by its URL or by its config ID, and is stored as the URL", () => {
		expect(parseIncidentIoSource(URL_OF)).toEqual({ url: URL_OF, token: null });
		expect(parseIncidentIoSource(`  ${ID}  `)).toEqual({ url: URL_OF, token: null });
		expect(parseIncidentIoSource(`${URL_OF}/`)).toEqual({ url: URL_OF, token: null });
	});

	it("takes a ?token= out of the URL, so the stored URL never holds the secret", () => {
		expect(parseIncidentIoSource(`${URL_OF}?token=s3cret`)).toEqual({ url: URL_OF, token: "s3cret" });
		expect(parseIncidentIoSource(`${URL_OF}?token=`)).toEqual({ url: URL_OF, token: null });
	});

	it("refuses another host, plain HTTP, a port, another path, and what is not a URL", () => {
		for (const raw of [
			`https://api.incident.io.evil.example/v2/alert_events/http/${ID}`,
			`https://evil.example/v2/alert_events/http/${ID}`,
			`http://api.incident.io/v2/alert_events/http/${ID}`,
			`https://api.incident.io:8443/v2/alert_events/http/${ID}`,
			`https://api.incident.io/v2/incidents/${ID}`,
			`https://api.incident.io/v2/alert_events/http/${ID}/../x`,
			"not a url",
			"short",
		]) {
			expect(parseIncidentIoSource(raw), raw).toBeNull();
		}
	});
});
