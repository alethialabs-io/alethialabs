// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E7-UI (#8652) — the SCIM section's states, decided from the read's answer and the time: a
// credential's badge, when a connection stops provisioning (a newer live credential covers an older
// one), the expiry banners at 30 and 7 days and after, the rotation hint, and the event words.

import { describe, expect, it } from "vitest";
import {
	connectionBadge,
	connectionDateLine,
	consequencesOfDisconnecting,
	credentialState,
	eventLabel,
	expiryBanner,
	expiryState,
	rotationHint,
	shortId,
} from "@/components/settings/scim/scim-copy";
import type { ScimCredentialRow } from "@/lib/rpc/procedures/scim";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const inDays = (days: number) => new Date(NOW + days * 86_400_000).toISOString();

/** A credential: live, a year out, never used; `over` applied. */
function credential(over: Partial<ScimCredentialRow> = {}): ScimCredentialRow {
	return {
		credentialId: "ba_scim_credential_Hk29fPz0aLwe",
		status: "active",
		live: true,
		scopes: ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"],
		expiresAt: inDays(365),
		createdAt: inDays(-1),
		lastUsedAt: null,
		revokedAt: null,
		...over,
	};
}

describe("a credential's state", () => {
	it("is Live, then 'Expires in N days' from the first notice, Expired, or Revoked", () => {
		expect(credentialState(credential(), NOW)).toEqual({ label: "Live", tier: "active", live: true });
		expect(credentialState(credential({ expiresAt: inDays(21) }), NOW)).toMatchObject({ label: "Expires in 21 days", tier: "caution" });
		expect(credentialState(credential({ expiresAt: inDays(0.2) }), NOW)).toMatchObject({ label: "Expires in 1 day" });
		// An `active` credential past its expiry is expired: the read's `live` says so.
		expect(credentialState(credential({ live: false, expiresAt: inDays(-1) }), NOW)).toMatchObject({ label: "Expired", live: false });
		expect(credentialState(credential({ status: "revoked", live: false }), NOW)).toMatchObject({ label: "Revoked", tier: "disabled" });
	});
});

describe("when a connection stops provisioning", () => {
	it("raises nothing while a newer live credential covers an expiring one (rotation done)", () => {
		const covered = { credentials: [credential({ expiresAt: inDays(300) }), credential({ expiresAt: inDays(5) })] };
		expect(expiryState(covered, NOW)).toEqual({ kind: "ok" });
		expect(connectionBadge(covered, NOW, true)).toEqual({ label: "Provisioning", tier: "active" });
	});

	it("warns from 30 days, harder from 7, and says it stopped when no credential is live", () => {
		const soon = { credentials: [credential({ expiresAt: inDays(21) })] };
		expect(expiryState(soon, NOW)).toMatchObject({ kind: "soon", days: 21 });
		expect(expiryBanner("Okta", expiryState(soon, NOW))).toMatchObject({
			tone: "status",
			title: expect.stringMatching(/^Okta's credential expires on 26 Dec 2026\.$/),
		});

		const imminent = { credentials: [credential({ expiresAt: inDays(6) })] };
		expect(expiryBanner("Okta", expiryState(imminent, NOW))).toMatchObject({
			title: "Okta stops provisioning in 6 days, on 11 Dec 2026.",
			body: "Its only live credential expires then. Issue a new one now.",
		});
		expect(connectionBadge(imminent, NOW, true)).toEqual({ label: "Expires in 6 days", tier: "caution" });

		const stopped = { credentials: [credential({ live: false, expiresAt: inDays(-0.1) })] };
		const banner = expiryBanner("Okta", expiryState(stopped, NOW));
		expect(banner).toMatchObject({ tone: "alert", title: "Okta can't provision members: its credential expired on 5 Dec 2026." });
		// It surprises, so it is said: JIT stays off while the connection exists.
		expect(banner?.body).toContain("still won't add members while this connection exists");
		expect(connectionBadge(stopped, NOW, true)).toEqual({ label: "Not provisioning", tier: "failed" });
	});

	it("names a connection whose credentials were all revoked without a date", () => {
		const revoked = { credentials: [credential({ status: "revoked", live: false })] };
		expect(expiryBanner("Okta", expiryState(revoked, NOW))?.title).toBe("Okta can't provision members: it has no live credential.");
	});

	it("is 'Offboarding only' once the plan lost SCIM, while a credential is live", () => {
		expect(connectionBadge({ credentials: [credential()] }, NOW, false)).toEqual({ label: "Offboarding only", tier: "idle" });
	});
});

describe("the row's date and the rotation hint", () => {
	it("says Never used until the identity provider uses it, then the latest expiry", () => {
		expect(connectionDateLine({ credentials: [credential()] })).toBe("Never used");
		expect(connectionDateLine({ credentials: [credential({ lastUsedAt: inDays(-0.01), expiresAt: "2027-12-08T00:00:00Z" })] })).toBe(
			"Credential expires 8 Dec 2027",
		);
		expect(connectionDateLine({ credentials: [credential({ status: "revoked", live: false })] })).toBeNull();
	});

	it("tells whether the identity provider moved to the new credential, only while two are live", () => {
		const older = credential({ credentialId: "ba_scim_credential_old", createdAt: inDays(-300), lastUsedAt: inDays(-0.02) });
		const unused = credential({ credentialId: "ba_scim_credential_new", createdAt: inDays(-0.01) });
		expect(rotationHint("Okta", [unused, older])?.title).toBe("Okta hasn't used the new credential yet.");
		const used = { ...unused, lastUsedAt: inDays(-0.001) };
		expect(rotationHint("Okta", [used, older])).toMatchObject({ title: "Okta is using the new credential." });
		expect(rotationHint("Okta", [older])).toBeNull();
	});
});

describe("words", () => {
	it("humanizes the plugin's event types and shortens ids", () => {
		expect(eventLabel("connection.created")).toBe("Connected, with its first credential");
		expect(eventLabel("credential.rotated")).toBe("Credential issued");
		expect(eventLabel("credential.revoked")).toBe("Credential revoked");
		expect(eventLabel("connection.decommissioned")).toBe("Disconnected");
		expect(eventLabel("something.new")).toBe("something.new");
		expect(shortId("ba_scim_credential_Hk29fPz0aLwe")).toBe("…credential_Hk29fPz0aLwe");
	});

	it("names how many members stay on a disconnect (#8652 Q11)", () => {
		const lines = consequencesOfDisconnecting("Okta", "acme", 214);
		expect(lines[1]).toBe("The 214 members Okta added stay in acme. You manage them by hand from now on.");
		expect(consequencesOfDisconnecting("Okta", "acme", 1)[1]).toContain("The 1 member Okta added");
		expect(consequencesOfDisconnecting("Okta", "acme", 0)[1]).toBe("Members Okta added stay in acme. You manage them by hand from now on.");
	});
});
