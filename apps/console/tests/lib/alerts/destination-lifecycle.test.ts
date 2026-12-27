// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The destination rules outside the senders: who an alert email may reach (recipients.ts), what a
// write of a destination is refused for and stores (destination-write.ts), and how retired
// destinations are switched off and their owners told once (retirement.ts). The database is a queue
// of answers: each awaited query takes the next one, in the order the code issues them.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/crypto/secrets", () => ({ decryptSecret: vi.fn(), encryptSecret: vi.fn() }));
vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: vi.fn() }));
vi.mock("@/lib/authz/member-lifecycle", () => ({ activeOwnerEmails: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.example/" }) }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { general: "alerts@example.com" }, configSet: { general: "cs" } }),
}));
vi.mock("@/emails/alert", () => ({ AlertEmail: (props: unknown) => props }));

import { activeOwnerEmails } from "@/lib/authz/member-lifecycle";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { sendGuardedEmail } from "@/lib/email/guard";
import {
	destinationPresent,
	destinationRefusal,
	editedDestinationSecret,
	missingDestinationMessage,
	newDestinationSecret,
	overlapEndedSecret,
	rotatedDestinationSecret,
} from "@/lib/alerts/destination-write";
import {
	memberRecipients,
	nonMemberMessage,
	nonMemberRecipients,
	orgMemberEmails,
} from "@/lib/alerts/recipients";
import {
	notifyRetiredChannelOwners,
	retireLegacyTeamsChannels,
	retirementNotice,
	sweepRetiredChannels,
} from "@/lib/alerts/retirement";
import { RETIRED_TEAMS_URL_MESSAGE, RETIRED_TYPE_MESSAGE } from "@/lib/alerts/destination-types";

const SEALED = { v: 1, iv: "", tag: "", data: "" };

/** A drizzle stand-in whose every awaited query (and `execute`) resolves to the next queued answer. */
function queueDb(answers: unknown[][]) {
	const queue = [...answers];
	const next = () => Promise.resolve(queue.shift() ?? []);
	const db: Record<string, unknown> = {};
	for (const m of ["select", "from", "innerJoin", "where", "limit", "update", "set", "returning"]) {
		db[m] = () => db;
	}
	db.execute = () => next();
	db.then = (resolve: (v: unknown) => void, reject: (e: unknown) => void) => next().then(resolve, reject);
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return queue;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(encryptSecret).mockImplementation(() => SEALED);
});

describe("recipients", () => {
	it("lists the active members' addresses, lower-cased", async () => {
		queueDb([[{ email: "Ana@Acme.io" }, { email: "bo@acme.io" }]]);
		expect([...(await orgMemberEmails("org-1"))]).toEqual(["ana@acme.io", "bo@acme.io"]);
	});

	it("falls back to the user of a personal workspace", async () => {
		queueDb([[], [{ email: "Solo@Me.io" }]]);
		expect([...(await orgMemberEmails("user-1"))]).toEqual(["solo@me.io"]);
	});

	it("splits recipients into members and outsiders, keeping their order", async () => {
		queueDb([[{ email: "ana@acme.io" }]]);
		expect(await nonMemberRecipients("org-1", ["x@evil.io", " ANA@acme.io "])).toEqual(["x@evil.io"]);
		queueDb([[{ email: "ana@acme.io" }]]);
		expect(await memberRecipients("org-1", ["x@evil.io", "ANA@acme.io"])).toEqual(["ANA@acme.io"]);
	});

	it("asks nothing for an empty list", async () => {
		const queue = queueDb([[{ email: "unused" }]]);
		expect(await nonMemberRecipients("org-1", [])).toEqual([]);
		expect(await memberRecipients("org-1", [])).toEqual([]);
		expect(queue).toHaveLength(1);
	});

	it("names at most three outsiders", () => {
		expect(nonMemberMessage(["a@x.io"])).toContain("Not a member: a@x.io.");
		expect(nonMemberMessage(["a", "b", "c", "d", "e"])).toContain("a, b, c and 2 more");
	});
});

describe("destination writes", () => {
	it("refuses a retired type, a retired Teams URL and an outside email address", async () => {
		expect(await destinationRefusal("org-1", { type: "discord", url: "https://x.io" })).toBe(RETIRED_TYPE_MESSAGE);
		expect(
			await destinationRefusal("org-1", { type: "teams", url: "https://acme.webhook.office.com/webhookb2/x" }),
		).toBe(RETIRED_TEAMS_URL_MESSAGE);
		queueDb([[{ email: "ana@acme.io" }]]);
		expect(await destinationRefusal("org-1", { type: "email", recipients: ["x@evil.io"] })).toContain("x@evil.io");
		queueDb([[{ email: "ana@acme.io" }]]);
		expect(await destinationRefusal("org-1", { type: "email", recipients: ["ana@acme.io"] })).toBeNull();
		expect(await destinationRefusal("org-1", { type: "pagerduty", routingKey: "rk" })).toBeNull();
	});

	it("generates a signing secret for a new webhook only", () => {
		const hook = newDestinationSecret({ type: "webhook", url: "https://x.io/h" });
		expect(hook.signingSecret?.startsWith("whsec_")).toBe(true);
		expect(encryptSecret).toHaveBeenCalledWith({ url: "https://x.io/h", signingSecret: hook.signingSecret });
		expect(newDestinationSecret({ type: "pagerduty", routingKey: "rk" }).signingSecret).toBeUndefined();
		expect(newDestinationSecret({ type: "email", recipients: ["a@b.io"] })).toEqual({ secret: null });
	});

	it("an edit without a new URL or key keeps the stored secret", () => {
		expect(editedDestinationSecret(SEALED, { type: "webhook" })).toBeNull();
		vi.mocked(decryptSecret).mockReturnValue({ routingKey: "old" });
		editedDestinationSecret(SEALED, { type: "pagerduty", routingKey: "new" });
		expect(encryptSecret).toHaveBeenCalledWith({ routingKey: "new" });
		editedDestinationSecret(null, { type: "teams", url: "https://x.io" });
		expect(encryptSecret).toHaveBeenCalledWith({ url: "https://x.io" });
	});

	it("an incident.io source is stored as its own URL and a separate token, never a token in the URL", () => {
		const url = "https://api.incident.io/v2/alert_events/http/01JABCDEFGHJKMNPQRSTVWXYZ0";
		newDestinationSecret({ type: "incident_io", url: `${url}?token=tok-in-url` });
		expect(encryptSecret).toHaveBeenLastCalledWith({ url, token: "tok-in-url" });
		newDestinationSecret({ type: "incident_io", url: "01JABCDEFGHJKMNPQRSTVWXYZ0", token: " tok-apart " });
		expect(encryptSecret).toHaveBeenLastCalledWith({ url, token: "tok-apart" });
		// A token given on its own wins over one in the URL.
		newDestinationSecret({ type: "incident_io", url: `${url}?token=old`, token: "new" });
		expect(encryptSecret).toHaveBeenLastCalledWith({ url, token: "new" });
	});

	it("an incident.io draft needs a source and a token, and says which is missing", () => {
		const url = "https://api.incident.io/v2/alert_events/http/01JABCDEFGHJKMNPQRSTVWXYZ0";
		expect(destinationPresent({ type: "incident_io", url, token: "t" })).toBe(true);
		expect(destinationPresent({ type: "incident_io", url: `${url}?token=t` })).toBe(true);
		expect(destinationPresent({ type: "incident_io", url })).toBe(false);
		expect(destinationPresent({ type: "incident_io", token: "t" })).toBe(false);
		expect(missingDestinationMessage({ type: "incident_io", url })).toContain("secret token");
		expect(missingDestinationMessage({ type: "incident_io" })).toContain("HTTP alert source");
	});

	it("refuses an incident.io source on another host, and an edit of the token keeps the URL", async () => {
		expect(await destinationRefusal("org-1", { type: "incident_io", url: "https://evil.example/v2/alert_events/http/01JABCDEFGH" })).toContain(
			"HTTP alert source",
		);
		expect(
			await destinationRefusal("org-1", { type: "incident_io", url: "https://api.incident.io/v2/alert_events/http/01JABCDEFGH" }),
		).toBeNull();
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://api.incident.io/v2/alert_events/http/01JABCDEFGH", token: "old" });
		editedDestinationSecret(SEALED, { type: "incident_io", token: "rotated" });
		expect(encryptSecret).toHaveBeenLastCalledWith({
			url: "https://api.incident.io/v2/alert_events/http/01JABCDEFGH",
			token: "rotated",
		});
	});

	it("a rotation keeps the URL and the previous secret, and drops an older overlap", () => {
		vi.mocked(decryptSecret).mockReturnValue({
			url: "https://x.io/h",
			signingSecret: "whsec_b",
			signingSecretPrev: "whsec_a",
			signingSecretRotatedAt: "2026-01-01T00:00:00.000Z",
		});
		const now = new Date("2026-12-26T12:00:00Z");
		const { signingSecret } = rotatedDestinationSecret(SEALED, now);
		expect(encryptSecret).toHaveBeenCalledWith({
			url: "https://x.io/h",
			signingSecret,
			signingSecretPrev: "whsec_b",
			signingSecretRotatedAt: now.toISOString(),
		});
		rotatedDestinationSecret(null, now);
		expect(vi.mocked(encryptSecret).mock.calls.at(-1)?.[0]).toEqual({ signingSecret: expect.any(String) });
	});

	it("a rotation ends its overlap after the chosen window, and has none when there was no previous secret", () => {
		const now = new Date("2026-12-26T12:00:00Z");
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://x.io/h", signingSecret: "whsec_b" });
		expect(rotatedDestinationSecret(SEALED, now, "1h").overlapUntil).toBe("2026-12-26T13:00:00.000Z");
		expect(rotatedDestinationSecret(SEALED, now).overlapUntil).toBe("2026-12-27T12:00:00.000Z");
		expect(rotatedDestinationSecret(SEALED, now, "7d").overlapUntil).toBe("2027-01-02T12:00:00.000Z");
		expect(rotatedDestinationSecret(null, now, "7d").overlapUntil).toBeNull();
	});

	it("ending the overlap drops the previous secret and keeps the rest, and is a no-op without one", () => {
		vi.mocked(decryptSecret).mockReturnValue({
			url: "https://x.io/h",
			signingSecret: "whsec_b",
			signingSecretPrev: "whsec_a",
			signingSecretRotatedAt: "2026-12-26T12:00:00.000Z",
		});
		expect(overlapEndedSecret(SEALED)).not.toBeNull();
		expect(vi.mocked(encryptSecret).mock.calls.at(-1)?.[0]).toEqual({ url: "https://x.io/h", signingSecret: "whsec_b" });
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://x.io/h", signingSecret: "whsec_b" });
		expect(overlapEndedSecret(SEALED)).toBeNull();
		expect(overlapEndedSecret(null)).toBeNull();
	});
});

describe("retired destinations", () => {
	it("switches off a Teams destination on a connector URL, and leaves a Workflows one and an unreadable one", async () => {
		vi.mocked(decryptSecret)
			.mockReturnValueOnce({ url: "https://acme.webhook.office.com/webhookb2/x" })
			.mockReturnValueOnce({ url: "https://prod-1.westeurope.logic.azure.com/workflows/a" })
			.mockImplementationOnce(() => {
				throw new Error("bad key");
			});
		queueDb([
			[
				{ id: "t1", secret: SEALED },
				{ id: "t2", secret: SEALED },
				{ id: "t3", secret: SEALED },
				{ id: "t4", secret: null },
			],
			[{ id: "t1" }],
		]);
		expect(await retireLegacyTeamsChannels()).toBe(1);
	});

	it("words one notice per organization, naming each destination and why", () => {
		const one = retirementNotice([{ id: "c", org_id: "o", name: "Ops", type: "slack", retired_reason: "type_removed" }]);
		expect(one.title).toBe("An alert destination was switched off");
		expect(one.summary).toContain('"Ops" (Slack)');
		const two = retirementNotice([
			{ id: "c", org_id: "o", name: "Ops", type: "slack", retired_reason: "type_removed" },
			{ id: "d", org_id: "o", name: "Team", type: "teams", retired_reason: "teams_connector_url" },
		]);
		expect(two.title).toBe("2 alert destinations were switched off");
		expect(two.summary).toContain("Office 365 connector URL");
	});

	it("emails each organization's owners once for the rows it claims", async () => {
		vi.mocked(activeOwnerEmails).mockResolvedValueOnce(["owner@a.io"]).mockResolvedValueOnce([]);
		queueDb([
			// the claim
			[
				{ id: "c1", org_id: "org-a", name: "Ops", type: "slack", retired_reason: "type_removed" },
				{ id: "c2", org_id: "org-b", name: "Chat", type: "discord", retired_reason: "type_removed" },
			],
			// org-a's slug
			[{ slug: "acme" }],
			// org-b's slug
			[],
			// org-b has no owner membership: its members
			[{ email: "solo@b.io" }],
		]);
		expect(await notifyRetiredChannelOwners()).toBe(2);
		const sent = vi.mocked(sendGuardedEmail).mock.calls.map((c) => c[0]);
		expect(sent.map((m) => m.to)).toEqual(["owner@a.io", "solo@b.io"]);
		expect(JSON.stringify(sent[0])).toContain("https://console.example/acme/~/alerts");
	});

	it("claims nothing when nothing is waiting, and a failed send is logged, not retried", async () => {
		queueDb([[]]);
		expect(await notifyRetiredChannelOwners()).toBe(0);
		vi.mocked(activeOwnerEmails).mockResolvedValueOnce(["owner@a.io"]);
		vi.mocked(sendGuardedEmail).mockRejectedValueOnce(new Error("ses down"));
		queueDb([[{ id: "c1", org_id: "org-a", name: "Ops", type: "slack", retired_reason: "type_removed" }], [{ slug: "acme" }]]);
		expect(await notifyRetiredChannelOwners()).toBe(0);
	});

	it("the sweep never throws", async () => {
		vi.mocked(getServiceDb).mockImplementation(() => {
			throw new Error("db down");
		});
		await expect(sweepRetiredChannels()).resolves.toBeUndefined();
	});
});
