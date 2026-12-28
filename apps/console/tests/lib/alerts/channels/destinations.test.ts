// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/crypto/secrets", () => ({ decryptSecret: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/context", () => ({ environmentFacts: vi.fn(async () => ({ stage: "staging", projectId: "p1" })) }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { pagerdutySender, dedupKey } from "@/lib/alerts/channels/pagerduty";
import { msteamsSender, teamsMessage } from "@/lib/alerts/channels/msteams";
import { incidentIoEvent, incidentIoSender } from "@/lib/alerts/channels/incidentio";
import { alertmanagerBody, webhookBody } from "@/lib/alerts/channels/webhook";
import { getChannelSender } from "@/lib/alerts/channels";
import {
	CREATABLE_CHANNEL_TYPES,
	isRetiredTeamsUrl,
	RETIRED_TEAMS_URL_MESSAGE,
} from "@/lib/alerts/destination-types";
import { emitJobFailureAlert, jobFailureAlertKey } from "@/lib/alerts/job-failure";
import { decryptSecret } from "@/lib/crypto/secrets";
import type { AlertChannel } from "@/lib/db/schema";

/** A channel row; only the fields the senders read matter. */
function channel(over: Partial<AlertChannel> = {}): AlertChannel {
	const now = new Date();
	return {
		id: "c1",
		org_id: "org-1",
		type: "pagerduty",
		name: "On-call",
		config: { recipients: [] },
		secret: { v: 1, iv: "", tag: "", data: "" },
		enabled: true,
		is_verified: true,
		last_verified_at: null,
		retired_reason: null,
		retired_at: null,
		owners_notified_at: null,
		created_by: "u1",
		created_at: now,
		updated_at: now,
		...over,
	};
}

const fetchSpy = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	fetchSpy.mockResolvedValue(new Response("{}", { status: 202 }));
	vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("destination types", () => {
	it("offers neither Slack, Rocket.Chat nor Discord", () => {
		for (const t of ["slack", "rocketchat", "discord"]) {
			expect(CREATABLE_CHANNEL_TYPES).not.toContain(t);
		}
	});

	it("a retired type has a sender that refuses, so a stray delivery fails loudly", async () => {
		await expect(getChannelSender("slack").send(channel({ type: "slack" }), { title: "x" }, {
			id: "d1",
			eventKey: "system.deploy.failed",
			occurredAt: new Date(),
		})).rejects.toThrow(/no longer offered/i);
	});

	it("recognises a retired Office 365 connector URL and not a Workflows URL", () => {
		expect(isRetiredTeamsUrl("https://contoso.webhook.office.com/webhookb2/a/IncomingWebhook/b/c")).toBe(true);
		expect(isRetiredTeamsUrl("https://outlook.office.com/webhook/abc")).toBe(true);
		expect(
			isRetiredTeamsUrl("https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke"),
		).toBe(false);
		expect(isRetiredTeamsUrl("not a url")).toBe(false);
	});
});

describe("PagerDuty", () => {
	it("keys the incident on the event's subject, so its resolve closes the same incident", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ routingKey: "rk" });
		const ctx = { title: "Audit stream failing", subject_key: "audit-stream:dest-1" };
		await pagerdutySender.send(channel(), ctx, { id: "d1", eventKey: "k", occurredAt: new Date() });
		await pagerdutySender.send(channel(), { ...ctx, title: "Audit stream active", resolved: true }, {
			id: "d2",
			eventKey: "k",
			occurredAt: new Date(),
		});
		const bodies = fetchSpy.mock.calls.map((c) => JSON.parse(String(c[1].body)));
		expect(bodies[0]).toMatchObject({ event_action: "trigger", dedup_key: "alethia:audit-stream:dest-1" });
		expect(bodies[1]).toMatchObject({ event_action: "resolve", dedup_key: "alethia:audit-stream:dest-1" });
		expect(bodies[1].payload).toBeUndefined();
	});

	it("falls back to the resource when the event names no subject", () => {
		expect(dedupKey({ title: "t", resource_type: "cluster", resource_id: "k1" })).toBe("alethia:cluster:k1");
	});
});

describe("incident.io", () => {
	const SOURCE = "https://api.incident.io/v2/alert_events/http/01JABCDEFGHJKMNPQRSTVWXYZ0";

	it("fires and resolves one alert under one deduplication key, with the token as a Bearer header", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: SOURCE, token: "tok" });
		const ctx = { title: "Drift on billing", summary: "2 resources changed.", severity: "warning" as const, alert_id: "a-1", link: "https://console/x" };
		const ch = channel({ type: "incident_io" });
		await incidentIoSender.send(ch, ctx, { id: "d1", eventKey: "system.project.drift", occurredAt: new Date() });
		await incidentIoSender.send(ch, { ...ctx, resolved: true }, { id: "d2", eventKey: "system.project.drift", occurredAt: new Date() });

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(url).toBe(SOURCE);
		expect(String(url)).not.toContain("token");
		expect(init.headers).toMatchObject({ authorization: "Bearer tok", "content-type": "application/json" });
		const bodies = fetchSpy.mock.calls.map((c) => JSON.parse(String(c[1].body)));
		expect(bodies[0]).toMatchObject({
			title: "Drift on billing",
			status: "firing",
			description: "2 resources changed.",
			source_url: "https://console/x",
			metadata: { source: "Alethia", event: "system.project.drift", severity: "warning", alert_id: "a-1" },
		});
		expect(bodies[1]).toMatchObject({ status: "resolved", deduplication_key: bodies[0].deduplication_key });
	});

	it("sends metadata as strings only", () => {
		const event = incidentIoEvent({ title: "t", resource_type: "runner", resource_id: "r1" }, "system.runner.offline");
		for (const v of Object.values(event.metadata ?? {})) expect(typeof v).toBe("string");
		expect(event).not.toHaveProperty("description");
	});

	it("a refused send fails the delivery, and a destination without a token never posts", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: SOURCE, token: "tok" });
		fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 401, statusText: "Unauthorized" }));
		await expect(
			incidentIoSender.send(channel({ type: "incident_io" }), { title: "x" }, { id: "d1", eventKey: "k", occurredAt: new Date() }),
		).rejects.toThrow(/incident\.io/);
		vi.mocked(decryptSecret).mockReturnValue({ url: SOURCE });
		fetchSpy.mockClear();
		await expect(
			incidentIoSender.send(channel({ type: "incident_io" }), { title: "x" }, { id: "d1", eventKey: "k", occurredAt: new Date() }),
		).rejects.toThrow(/token/);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("a test fires and then resolves, so it leaves nothing open", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: SOURCE, token: "tok" });
		await incidentIoSender.verify(channel({ type: "incident_io" }));
		const bodies = fetchSpy.mock.calls.map((c) => JSON.parse(String(c[1].body)));
		expect(bodies.map((b) => b.status)).toEqual(["firing", "resolved"]);
		expect(bodies[0].deduplication_key).toBe(bodies[1].deduplication_key);
	});

	it("is a creatable type", () => {
		expect(CREATABLE_CHANNEL_TYPES).toContain("incident_io");
	});
});

describe("Microsoft Teams", () => {
	it("sends one Adaptive Card, with a button only for an absolute link", () => {
		const msg = teamsMessage({
			title: "Deploy failed",
			severity: "critical",
			project_id: "p1",
			environment_id: "e1",
			link: "https://console.example/acme/~/jobs/j1",
		});
		expect(msg.type).toBe("message");
		const json = JSON.stringify(msg);
		expect(json).toContain('"contentType":"application/vnd.microsoft.card.adaptive"');
		expect(json).toContain('"version":"1.4"');
		expect(json).toContain('"Action.OpenUrl"');
		expect(json).toContain('"Environment"');
		expect(JSON.stringify(teamsMessage({ title: "x", link: "/acme/~/jobs" }))).not.toContain("Action.OpenUrl");
	});

	it("refuses to post to a retired connector URL, saying what to create", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://contoso.webhook.office.com/webhookb2/x" });
		await expect(
			msteamsSender.send(channel({ type: "teams" }), { title: "x" }, { id: "d", eventKey: "k", occurredAt: new Date() }),
		).rejects.toThrow(RETIRED_TEAMS_URL_MESSAGE);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("webhook payload", () => {
	it("carries a type, a stable id and the time the event happened, and keeps the old fields", () => {
		const at = new Date("2026-12-26T10:00:00Z");
		const body: unknown = JSON.parse(webhookBody(channel({ type: "webhook" }), { title: "Deploy failed" }, {
			id: "d-1",
			eventKey: "system.deploy.failed",
			occurredAt: at,
		}));
		expect(body).toMatchObject({
			type: "system.deploy.failed",
			id: "d-1",
			timestamp: at.toISOString(),
			data: { title: "Deploy failed" },
			// The earlier fields stay so a receiver built on them keeps working.
			channel: "On-call",
			event: { title: "Deploy failed" },
		});
	});
});

describe("webhook Alertmanager body", () => {
	const at = new Date("2026-12-26T10:00:00Z");
	const message = { id: "d-1", eventKey: "system.deploy.failed", occurredAt: at };

	it("is an Alertmanager version-4 body with one firing alert carrying the event's labels", () => {
		const body = JSON.parse(
			alertmanagerBody(
				channel({ type: "webhook" }),
				{
					title: "Deploy failed",
					summary: "apply exited 1",
					severity: "critical",
					project_id: "p-1",
					environment_id: "e-1",
					environment_stage: "production",
					alert_id: "a-1",
					link: "https://console.example.com/acme/~/jobs/j-1",
				},
				message,
			),
		);
		expect(body).toMatchObject({
			version: "4",
			status: "firing",
			receiver: "On-call",
			groupLabels: { alertname: "system.deploy.failed" },
			externalURL: "https://console.example.com",
		});
		expect(body.alerts).toHaveLength(1);
		expect(body.alerts[0]).toMatchObject({
			status: "firing",
			labels: {
				alertname: "system.deploy.failed",
				severity: "critical",
				project_id: "p-1",
				environment_id: "e-1",
				environment_stage: "production",
			},
			annotations: { summary: "Deploy failed", description: "apply exited 1" },
			startsAt: at.toISOString(),
			endsAt: "0001-01-01T00:00:00Z",
			generatorURL: "https://console.example.com/acme/~/jobs/j-1",
		});
		expect(body.alerts[0].fingerprint).toMatch(/^[0-9a-f]{16}$/);
	});

	it("resolves with the same fingerprint as the raise, and ends at the send time", () => {
		const sent = new Date("2026-12-26T11:00:00Z");
		const raise = JSON.parse(alertmanagerBody(channel({ type: "webhook" }), { title: "x", subject_key: "drift:e-1" }, message));
		const resolve = JSON.parse(
			alertmanagerBody(channel({ type: "webhook" }), { title: "x", subject_key: "drift:e-1", resolved: true }, message, sent),
		);
		expect(resolve.status).toBe("resolved");
		expect(resolve.alerts[0].endsAt).toBe(sent.toISOString());
		expect(resolve.alerts[0].fingerprint).toBe(raise.alerts[0].fingerprint);
	});

	it("leaves externalURL empty for a link it cannot parse, rather than throwing", () => {
		const body = JSON.parse(alertmanagerBody(channel({ type: "webhook" }), { title: "x", link: "/relative" }, message));
		expect(body.externalURL).toBe("");
		expect(body.alerts[0].labels.severity).toBe("info");
	});
});

describe("job failure alerts", () => {
	it("raises a key per lifecycle job type, and nothing for probes, scans, drift checks or PR plans", () => {
		expect(jobFailureAlertKey("DEPLOY", false)).toBe("system.deploy.failed");
		expect(jobFailureAlertKey("DESTROY", false)).toBe("system.destroy.failed");
		expect(jobFailureAlertKey("PLAN", false)).toBe("system.plan.failed");
		expect(jobFailureAlertKey("PLAN", true)).toBeNull();
		for (const t of ["CLUSTER_PROBE", "DRIFT_CHECK", "SCAN", "CHART_SCAN"]) {
			expect(jobFailureAlertKey(t, false)).toBeNull();
		}
	});

	it("emits the failure under its own key with the environment", async () => {
		emitJobFailureAlert({
			jobId: "j1",
			jobType: "DESTROY",
			orgId: "org-1",
			projectId: "p1",
			environmentId: "e1",
			pullRequestPlan: false,
		});
		await vi.waitFor(() =>
			expect(emitAlertEventSafe).toHaveBeenCalledWith(
				"org-1",
				"system.destroy.failed",
				expect.objectContaining({
					title: "Destroy failed",
					severity: "critical",
					environment_id: "e1",
					environment_stage: "staging",
					job_id: "j1",
					subject_key: "env:e1",
				}),
			),
		);
		vi.mocked(emitAlertEventSafe).mockClear();
		emitJobFailureAlert({
			jobId: "j2",
			jobType: "DRIFT_CHECK",
			orgId: "org-1",
			projectId: "p1",
			environmentId: null,
			pullRequestPlan: false,
		});
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});
});
