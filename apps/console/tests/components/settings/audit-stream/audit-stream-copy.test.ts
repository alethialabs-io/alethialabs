// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E8-UI (#8655) — the Streaming section's words, state by state, as the signed-off design draws
// them: the badge (Stopped for `invalid`, Paused winning over the state), the delivery facts in the
// worker's wording, where each kind sends, the S3 trust policy with the organization's subject, the
// generated signing secret, and the gaps link.

import { describe, expect, it } from "vitest";
import {
	badgeOf,
	deletionDescription,
	deliveryFacts,
	gapsHref,
	generateSigningSecret,
	pauseDescription,
	permissionPolicyJson,
	targetOf,
	trustPolicyJson,
} from "@/components/settings/audit-stream/audit-stream-copy";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";

const NOW = new Date("2026-12-05T15:04:00Z");

/** An active webhook destination; `over` applied. */
function dest(over: Partial<AuditStreamDestinationView> = {}): AuditStreamDestinationView {
	return {
		id: "6b1f0c1e-2f4a-4b7e-9a10-3c2d1e0f9a8b",
		name: "SOC webhook",
		kind: "webhook",
		config: { kind: "webhook", url: "https://siem.acme.com/alethia/events", format: "ndjson" },
		hasSecret: true,
		enabled: true,
		state: "active",
		consecutiveFailures: 0,
		lastError: null,
		startsAt: "2026-12-03T10:14:00Z",
		lastAttemptAt: "2026-12-05T15:02:00Z",
		lastSuccessAt: "2026-12-05T15:02:00Z",
		nextAttemptAt: null,
		stateChangedAt: null,
		createdAt: "2026-12-03T10:14:00Z",
		updatedAt: "2026-12-03T10:14:00Z",
		...over,
	};
}

describe("the badge", () => {
	it("maps the three states to Active, Failing and Stopped — never the API's 'invalid'", () => {
		expect(badgeOf(dest()).label).toBe("Active");
		expect(badgeOf(dest({ state: "failing" })).label).toBe("Failing");
		expect(badgeOf(dest({ state: "invalid" }))).toEqual({ status: "stopped", tier: "failed", label: "Stopped" });
	});

	it("says Paused whatever the state underneath, when the owner's switch is off", () => {
		expect(badgeOf(dest({ enabled: false, state: "failing" })).label).toBe("Paused");
	});
});

describe("the delivery facts", () => {
	it("active: when it last delivered and since when it streams", () => {
		// The clock time is the runtime's zone (`formatDate`), so only its minutes are pinned.
		expect(deliveryFacts(dest(), NOW).fact).toMatch(/^Last delivered 2 minutes ago · streaming since 3 Dec 2026, \d\d:14$/);
	});

	it("active and never sent: waiting for the first delivery, and nothing before the start is sent", () => {
		const { fact } = deliveryFacts(dest({ lastAttemptAt: null, lastSuccessAt: null }), NOW);
		expect(fact).toMatch(/^Waiting for the first delivery · streaming since 3 Dec 2026, \d\d:14\./);
		expect(fact).toContain("Nothing written before that is sent.");
	});

	it("failing: attempts, the worker's retry cadence, the next attempt and that events are kept", () => {
		const { fact, note } = deliveryFacts(
			dest({
				state: "failing",
				consecutiveFailures: 14,
				stateChangedAt: "2026-12-05T13:58:00Z",
				nextAttemptAt: "2026-12-05T15:15:00Z",
				lastSuccessAt: "2026-12-05T13:58:00Z",
			}),
			NOW,
		);
		expect(fact).toContain("14 failed attempts since 5 Dec 2026");
		expect(fact).toContain("retrying up to every 15 minutes, next attempt in 11 minutes");
		expect(fact).toContain("last delivered about 1 hour ago");
		expect(note).toBe("Events are kept and sent once it recovers. The owners were emailed when it started failing.");
	});

	it("invalid: Stopped, nothing sent until edited or re-validated, events kept for retention", () => {
		const { fact, note } = deliveryFacts(dest({ state: "invalid", stateChangedAt: "2026-12-04T18:40:00Z" }), NOW);
		expect(fact).toMatch(/^Stopped 4 Dec 2026, \d\d:40: the destination refused the request/);
		expect(fact).toContain("Nothing is sent until you edit or re-validate it.");
		expect(note).toBe("Events are kept for the activity log's retention.");
	});

	it("paused Datadog: the 18-hour limit at resume", () => {
		const { note } = deliveryFacts(
			dest({ enabled: false, kind: "datadog", config: { kind: "datadog", site: "datadoghq.eu" } }),
			NOW,
		);
		expect(note).toContain("Datadog only accepts events from the last 18 hours");
	});
});

describe("where each kind sends", () => {
	it("names the URL and body, the HEC host and index, the Datadog site and the S3 location", () => {
		expect(targetOf({ kind: "webhook", url: "https://siem.acme.com/a", format: "json_array" })).toBe(
			"https://siem.acme.com/a · JSON array",
		);
		expect(targetOf({ kind: "splunk_hec", url: "https://http-inputs-acme.splunkcloud.com/x", index: "alethia" })).toBe(
			"http-inputs-acme.splunkcloud.com · index alethia",
		);
		expect(targetOf({ kind: "datadog", site: "datadoghq.eu", service: "alethia" })).toBe("datadoghq.eu · service alethia");
		expect(
			targetOf({ kind: "s3", bucket: "acme-audit-archive", region: "eu-central-1", prefix: "alethia/", role_arn: "arn" }),
		).toBe("s3://acme-audit-archive/alethia/ · eu-central-1");
	});
});

describe("the S3 role set-up", () => {
	const trust = {
		issuer: "https://alethialabs.io/api/oidc",
		audience: "sts.amazonaws.com",
		subject: "alethia:audit-stream:org:0b7f2c9e-5d1a-4c3e-9f20-7a1b6d4e8c35",
	};

	it("pins the organization's subject and the audience on the issuer's host", () => {
		const policy = JSON.parse(trustPolicyJson(trust));
		const statement = policy.Statement[0];
		expect(statement.Principal.Federated).toBe("arn:aws:iam::<your account id>:oidc-provider/alethialabs.io/api/oidc");
		expect(statement.Action).toBe("sts:AssumeRoleWithWebIdentity");
		expect(statement.Condition.StringEquals).toEqual({
			"alethialabs.io/api/oidc:aud": "sts.amazonaws.com",
			"alethialabs.io/api/oidc:sub": "alethia:audit-stream:org:0b7f2c9e-5d1a-4c3e-9f20-7a1b6d4e8c35",
		});
	});

	it("lets the role write under the prefix and nothing else", () => {
		const policy = JSON.parse(permissionPolicyJson("acme-audit-archive", "alethia/"));
		expect(policy.Statement).toEqual([
			{ Effect: "Allow", Action: "s3:PutObject", Resource: "arn:aws:s3:::acme-audit-archive/alethia/*" },
		]);
	});
});

describe("the confirmations", () => {
	it("delete says what is erased, by kind", () => {
		expect(deletionDescription(dest())).toContain("Its stored signing secret is erased.");
		expect(deletionDescription(dest({ kind: "splunk_hec" }))).toContain("Events already delivered stay in Splunk");
		expect(deletionDescription(dest({ kind: "s3" }))).toContain("No secret is stored for it");
	});

	it("pause adds the Datadog limit only for Datadog", () => {
		expect(pauseDescription({ kind: "webhook" })).not.toContain("18 hours");
		expect(pauseDescription({ kind: "datadog" })).toContain("18 hours");
	});
});

describe("the generated signing secret", () => {
	it("is 32 bytes, base64url, from the random source it is given", () => {
		const secret = generateSigningSecret((bytes) => bytes.fill(255));
		expect(secret).toHaveLength(43);
		expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(secret).toBe("_".repeat(42) + "8");
	});

	it("differs between two calls on the real CSPRNG, and passes the 16-character floor", () => {
		const a = generateSigningSecret();
		expect(a).not.toBe(generateSigningSecret());
		expect(a.length).toBeGreaterThanOrEqual(16);
	});
});

describe("the gaps link", () => {
	it("opens the feed filtered to destination events and the destination's name", () => {
		expect(gapsHref("acme", "Datadog EU")).toBe(
			"/acme/~/settings/activity?eventTokens=type%3Aaudit_stream_destination&search=Datadog+EU",
		);
	});
});
