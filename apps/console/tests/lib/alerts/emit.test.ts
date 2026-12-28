// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alert ingest (lib/alerts/emit.ts → emitAlertEvent). Mocked boundary: stub the enabled-rules
// cache, the advanced alerting port, dispatch, and a drizzle chain whose channels SELECT
// (where-terminal), throttle SELECT (`.limit`), and insert (`.returning`) resolve independently.
// The pure matchers (catalog/events) stay REAL. Drives: rule glob + field match, the authz.* route
// through the port (lib/alerts/security-events.ts), the throttle skip, the channel fan-out, and
// the delivery-row shape.
//
// The port here is a stand-in that follows the contract the real one (ee/src/advanced-alerting/,
// tested by its own G7 table) keeps — build, ask `matches`, decide the entitlement, `deliver` — so
// these cases test what CORE does with each answer, not the enterprise engine.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/rule-cache", () => ({ getEnabledRules: vi.fn() }));
const entitled = vi.fn<(orgId: string) => Promise<boolean>>();
const getAdvancedAlertingPort = vi.fn();
vi.mock("@/lib/enterprise", () => ({ getAdvancedAlertingPort: () => getAdvancedAlertingPort() }));
vi.mock("@/lib/billing/queries", () => ({ getOrgPlanStanding: vi.fn() }));
vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/context", () => ({
	enrichContext: async (c: unknown) => c,
	alertsPageLink: async (_org: string, id?: string) => (id ? `https://console.test/acme/~/alerts?alert=${id}` : undefined),
}));
const planAllows = vi.fn<(orgId: string) => Promise<boolean>>();
vi.mock("@/lib/alerts/plan-gate", () => ({ alertingAllowed: (orgId: string) => planAllows(orgId) }));
vi.mock("@/lib/alerts/lifecycle", () => ({
	raiseAlert: vi.fn(),
	resolveAlert: vi.fn(),
	markNotified: vi.fn(),
	ruleKeyOf: (id: string) => id,
}));

import type {
	AdvancedAlertingPort,
	AdvancedAlertingPortContext,
	PortResult,
	SecurityAlert,
	SecurityAlertOutcome,
} from "@alethia/enterprise-api";
import { emitActionEvent, emitAlertEvent, emitAlertEventSafe } from "@/lib/alerts/emit";
import { getEnabledRules } from "@/lib/alerts/rule-cache";
import { dispatchDeliveries } from "@/lib/alerts/dispatch";
import { markNotified, raiseAlert, resolveAlert } from "@/lib/alerts/lifecycle";
import { getServiceDb } from "@/lib/db";

function mockDb(opts: {
	channels?: Array<{ channel_id: string }>;
	throttleHit?: boolean;
	inserted?: unknown[];
}) {
	const valuesSpy = vi.fn();
	const onConflictSpy = vi.fn();
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: () => db,
		insert: () => db,
		values: (v: unknown) => {
			valuesSpy(v);
			return db;
		},
		limit: () => Promise.resolve(opts.throttleHit ? [{ id: "t" }] : []),
		onConflictDoNothing: () => {
			onConflictSpy();
			return db;
		},
		returning: () => Promise.resolve(opts.inserted ?? []),
		then: (resolve: (v: unknown) => void) => resolve(opts.channels ?? []),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return { valuesSpy, onConflictSpy };
}

const rule = (over: Record<string, unknown> = {}) => ({
	id: "r1",
	event_patterns: ["system.job.*"],
	match: {},
	severity: "info",
	throttle_seconds: 0,
	...over,
});

/** Raises `alert` the way the contract orders it: matches, then the entitlement, then deliver. */
async function raise(
	alert: SecurityAlert,
	ctx: AdvancedAlertingPortContext,
): Promise<PortResult<SecurityAlertOutcome>> {
	if (!(await ctx.matches(alert))) return { ok: true, value: { deliveries: 0 } };
	if (!(await entitled(alert.organizationId))) {
		return {
			ok: false,
			refusal: { reason: "not-entitled", capability: "advancedAlerting", message: "no" },
		};
	}
	return { ok: true, value: { deliveries: await ctx.deliver(alert) } };
}

/** The stand-in port; each operation is a spy so a case can see what core handed it. */
function standInPort() {
	const port = {
		securityEvent: vi.fn<AdvancedAlertingPort["securityEvent"]>((input, ctx) => raise(input, ctx)),
		decision: vi.fn<AdvancedAlertingPort["decision"]>((input, ctx) => {
			const eventKey = ctx.catalog.decisionKey(input.resourceType, input.action, input.allowed);
			return raise(
				{
					organizationId: input.organizationId,
					eventKey,
					fields: { title: ctx.catalog.label(eventKey), resource_type: input.resourceType },
				},
				ctx,
			);
		}),
	} satisfies AdvancedAlertingPort;
	return port;
}

let port = standInPort();

beforeEach(() => {
	vi.clearAllMocks();
	port = standInPort();
	getAdvancedAlertingPort.mockReturnValue(port);
	entitled.mockResolvedValue(true);
	planAllows.mockResolvedValue(true);
	vi.mocked(raiseAlert).mockResolvedValue({ alert: { id: "a1" }, created: true, notify: true } as never);
	vi.mocked(resolveAlert).mockResolvedValue({ resolved: [], deliveries: 2 });
});

describe("emitAlertEvent — matching", () => {
	// SPEC D5: a plan without alerting keeps its rules and sends nothing. Asked only once a rule
	// matched, so an org with no rule for the event never reads its plan.
	it("delivers nothing when the plan no longer includes alerting", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule()] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		planAllows.mockResolvedValue(false);
		expect(await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never)).toBe(0);
		expect(planAllows).toHaveBeenCalledWith("org-1");
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});

	it("does not read the plan when no rule matches", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([] as never);
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never);
		expect(planAllows).not.toHaveBeenCalled();
	});

	it("returns 0 (no DB) when the org has no enabled rules", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([] as never);
		expect(await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never)).toBe(0);
		expect(getServiceDb).not.toHaveBeenCalled();
	});

	it("returns 0 when no rule's pattern matches the event key", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["system.job.*"] })] as never);
		mockDb({ channels: [{ channel_id: "c1" }] });
		expect(await emitAlertEvent("org-1", "system.runner.online", { title: "x" } as never)).toBe(0);
	});

	it("returns 0 when the field-match rejects the context", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([
			rule({ match: { job_types: ["DEPLOY"] } }),
		] as never);
		mockDb({ channels: [{ channel_id: "c1" }] });
		const ctx = { title: "x", job_type: "PLAN" };
		expect(await emitAlertEvent("org-1", "system.job.succeeded", ctx as never)).toBe(0);
	});
});

describe("emitAlertEvent — authz.* goes through the advanced alerting port", () => {
	it("suppresses PDP-sourced events when the port refuses (no advancedAlerting)", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["authz.*"] })] as never);
		entitled.mockResolvedValue(false);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		expect(await emitAlertEvent("org-1", "authz.project.create.denied", { title: "x" } as never)).toBe(0);
		expect(port.securityEvent).toHaveBeenCalledWith(
			{ organizationId: "org-1", eventKey: "authz.project.create.denied", fields: { title: "x" } },
			expect.anything(),
		);
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});

	it("delivers PDP events through core's pipeline when the port allows them", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["authz.*"] })] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		expect(await emitAlertEvent("org-1", "authz.project.create.denied", { title: "x" } as never)).toBe(1);
		expect(entitled).toHaveBeenCalledWith("org-1");
		expect((valuesSpy.mock.calls[0][0] as Array<Record<string, unknown>>)[0]).toMatchObject({
			event_key: "authz.project.create.denied",
			status: "pending",
		});
		expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: "d1" }]);
	});

	it("hands the port a `matches` that reads the cached rules, so no rule costs no entitlement read", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["system.*"] })] as never);
		mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		expect(await emitAlertEvent("org-1", "authz.project.create.denied", { title: "x" } as never)).toBe(0);
		expect(port.securityEvent).toHaveBeenCalledTimes(1);
		expect(entitled).not.toHaveBeenCalled();
		expect(getServiceDb).not.toHaveBeenCalled();
	});

	it("hands the port core's catalog", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([] as never);
		await emitAlertEvent("org-1", "authz.grant.assign", { title: "x" } as never);
		const ctx = port.securityEvent.mock.calls[0]?.[1];
		expect(ctx?.catalog.isSecurityKey("authz.grant.assign")).toBe(true);
		expect(ctx?.catalog.isSecurityKey("system.deploy.failed")).toBe(false);
		expect(ctx?.catalog.decisionKey("project", "destroy", false)).toBe("authz.project.destroy.denied");
		expect(ctx?.catalog.label("authz.grant.assign")).toBe("Grant added");
	});

	it("suppresses PDP events in a community build (no port registered)", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["authz.*"] })] as never);
		getAdvancedAlertingPort.mockReturnValue(null);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		expect(await emitAlertEvent("org-1", "authz.project.create.denied", { title: "x" } as never)).toBe(0);
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});

	it("never asks the port about a non-security event, even with no port registered", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule()] as never);
		getAdvancedAlertingPort.mockReturnValue(null);
		mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		expect(await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never)).toBe(1);
		expect(getAdvancedAlertingPort).not.toHaveBeenCalled();
	});
});

describe("emitAlertEvent — fan-out + throttle", () => {
	it("creates one pending delivery per bound channel and dispatches them", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule()] as never);
		const { valuesSpy } = mockDb({
			channels: [{ channel_id: "c1" }, { channel_id: "c2" }],
			inserted: [{ id: "d1" }, { id: "d2" }],
		});
		const n = await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never);
		expect(n).toBe(2);
		const rows = valuesSpy.mock.calls[0][0] as Array<Record<string, unknown>>;
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			org_id: "org-1",
			rule_id: "r1",
			channel_id: "c1",
			event_key: "system.job.succeeded",
			status: "pending",
		});
		expect(rows[0].dedupe_key).toBe("r1:c1:system.job.succeeded:org");
		expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: "d1" }, { id: "d2" }]);
	});

	it("skips a channel that is within its throttle window (no insert)", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ throttle_seconds: 60 })] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], throttleHit: true });
		expect(await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never)).toBe(0);
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});

	it("a notice is sent at most once a minute per environment, even under a rule with no throttle", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ throttle_seconds: 0 })] as never);
		const quiet = mockDb({ channels: [{ channel_id: "c1" }], throttleHit: true });
		expect(
			await emitAlertEvent("org-1", "system.job.succeeded", { title: "x", environment_id: "e1", job_id: "j2" } as never),
		).toBe(0);
		expect(quiet.valuesSpy).not.toHaveBeenCalled();

		const sent = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x", environment_id: "e1", job_id: "j3" } as never);
		const rows = sent.valuesSpy.mock.calls[0][0] as Array<Record<string, unknown>>;
		expect(rows[0].dedupe_key).toBe("r1:c1:system.job.succeeded:env:e1");
	});

	it("uses the resource as the throttle subject in the dedupe key", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule()] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x", resource_id: "res-9" } as never);
		const rows = valuesSpy.mock.calls[0][0] as Array<Record<string, unknown>>;
		expect(rows[0].dedupe_key).toBe("r1:c1:system.job.succeeded:resource:res-9");
	});

	it("falls through the subject precedence (job_id, then connector_slug)", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule()] as never);
		const a = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x", job_id: "job-1" } as never);
		expect((a.valuesSpy.mock.calls[0][0] as Record<string, unknown>[])[0].dedupe_key).toBe(
			"r1:c1:system.job.succeeded:job:job-1",
		);
		const b = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x", connector_slug: "gh" } as never);
		expect((b.valuesSpy.mock.calls[0][0] as Record<string, unknown>[])[0].dedupe_key).toBe(
			"r1:c1:system.job.succeeded:connector:gh",
		);
	});

	it("stamps the effective severity (context override wins over the rule's)", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ severity: "info" })] as never);
		const a = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x" } as never);
		expect((a.valuesSpy.mock.calls[0][0] as Record<string, unknown>[])[0].context).toMatchObject({
			severity: "info", // rule default
		});
		const b = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "x", severity: "critical" } as never);
		expect((b.valuesSpy.mock.calls[0][0] as Record<string, unknown>[])[0].context).toMatchObject({
			severity: "critical", // context override
		});
	});
});

describe("emitAlertEventSafe / emitActionEvent (fire-and-forget seams)", () => {
	it("emitAlertEventSafe swallows a downstream failure (never throws)", async () => {
		vi.mocked(getEnabledRules).mockRejectedValue(new Error("boom"));
		expect(() =>
			emitAlertEventSafe("org-1", "system.job.succeeded", { title: "x" } as never),
		).not.toThrow();
		await new Promise((r) => setTimeout(r, 0)); // let the .catch run
	});

	it("emitActionEvent hands the PDP decision to the port, which raises it against the actor's org", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([] as never);
		emitActionEvent(
			{ orgId: "org-1", userId: "u1" } as never,
			"create" as never,
			{ type: "project", id: "p1" } as never,
			false,
		);
		await vi.waitFor(() => expect(getEnabledRules).toHaveBeenCalledWith("org-1"));
		expect(port.decision).toHaveBeenCalledWith(
			{
				organizationId: "org-1",
				actorId: "u1",
				action: "create",
				resourceType: "project",
				resourceId: "p1",
				allowed: false,
			},
			expect.anything(),
		);
	});

	it("emitActionEvent delivers what the port built when the org is entitled", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["authz.*.*.denied"] })] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		emitActionEvent(
			{ orgId: "org-1", userId: "u1" } as never,
			"destroy" as never,
			{ type: "project", id: "p1" } as never,
			false,
		);
		await vi.waitFor(() => expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: "d1" }]));
		expect((valuesSpy.mock.calls[0][0] as Array<Record<string, unknown>>)[0]).toMatchObject({
			event_key: "authz.project.destroy.denied",
		});
	});

	it("emitActionEvent raises nothing in a community build, and reads no rule", async () => {
		getAdvancedAlertingPort.mockReturnValue(null);
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["authz.*"] })] as never);
		emitActionEvent(
			{ orgId: "org-1", userId: "u1" } as never,
			"destroy" as never,
			{ type: "project", id: "p1" } as never,
			false,
		);
		await vi.waitFor(() => expect(getAdvancedAlertingPort).toHaveBeenCalled());
		await new Promise((r) => setTimeout(r, 0));
		expect(getEnabledRules).not.toHaveBeenCalled();
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});
});

describe("emitAlertEvent — once per latch", () => {
	it("a latched event ignores the throttle and writes a latch key per rule and destination", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["system.usage.threshold"], throttle_seconds: 300 })] as never);
		const { valuesSpy, onConflictSpy } = mockDb({
			channels: [{ channel_id: "c1" }],
			throttleHit: true,
			inserted: [{ id: "d1" }],
		});
		const n = await emitAlertEvent("org-1", "system.usage.threshold", { title: "x" } as never, {
			once: "ai-credits:2026-12-21:80",
		});
		expect(n).toBe(1);
		expect(onConflictSpy).toHaveBeenCalled();
		expect(valuesSpy.mock.calls[0][0]).toEqual([
			expect.objectContaining({ latch_key: "r1:c1:ai-credits:2026-12-21:80" }),
		]);
	});

	it("a latch already written delivers nothing again", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["system.usage.threshold"] })] as never);
		mockDb({ channels: [{ channel_id: "c1" }], inserted: [] });
		const n = await emitAlertEvent("org-1", "system.usage.threshold", { title: "x" } as never, { once: "k" });
		expect(n).toBe(0);
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});
});

describe("emitAlertEvent — the alert lifecycle", () => {
	const failed = (over: Record<string, unknown> = {}) =>
		rule({ event_patterns: ["system.deploy.failed"], throttle_seconds: 300, ...over });

	it("a catalogue signal raises the rule's alert for the condition and stamps it on the delivery", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed()] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1", alert_id: "a1" }] });
		const n = await emitAlertEvent("org-1", "system.deploy.failed", { title: "x", environment_id: "e1" } as never);
		expect(n).toBe(1);
		expect(raiseAlert).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1", ruleId: "r1", ruleKey: "r1", signal: "system.deploy.failed", subjectKey: "env:e1" }),
		);
		expect(valuesSpy.mock.calls[0][0]).toEqual([
			expect.objectContaining({
				alert_id: "a1",
				context: expect.objectContaining({
					alert_id: "a1",
					subject_key: "env:e1",
					link: "https://console.test/acme/~/alerts?alert=a1",
				}),
			}),
		]);
		expect(markNotified).toHaveBeenCalledWith(["a1"]);
	});

	it("a NEW alert is told even inside the throttle window", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed()] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], throttleHit: true, inserted: [{ id: "d1" }] });
		expect(await emitAlertEvent("org-1", "system.deploy.failed", { title: "x" } as never)).toBe(1);
		expect(valuesSpy).toHaveBeenCalled();
	});

	it("a repeat of an open alert already told is not told again when the rule does not repeat", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed()] as never);
		vi.mocked(raiseAlert).mockResolvedValue({
			alert: { id: "a1", last_notified_at: new Date() },
			created: false,
			notify: true,
		} as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }] });
		expect(await emitAlertEvent("org-1", "system.deploy.failed", { title: "x" } as never)).toBe(0);
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("a repeat of an open alert is told once its rule's reminder interval has passed", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed({ match: { repeat: "1h" } })] as never);
		vi.mocked(raiseAlert).mockResolvedValue({
			alert: { id: "a1", last_notified_at: new Date(Date.now() - 2 * 60 * 60 * 1000) },
			created: false,
			notify: true,
		} as never);
		const { valuesSpy } = mockDb({
			channels: [{ channel_id: "c1" }],
			throttleHit: true,
			inserted: [{ id: "d1", alert_id: "a1" }],
		});
		expect(await emitAlertEvent("org-1", "system.deploy.failed", { title: "x" } as never)).toBe(1);
		expect(valuesSpy).toHaveBeenCalled();
	});

	it("a repeat of an open alert nobody was told about (it woke from a snooze) is told", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed()] as never);
		vi.mocked(raiseAlert).mockResolvedValue({
			alert: { id: "a1", last_notified_at: null },
			created: false,
			notify: true,
		} as never);
		const { valuesSpy } = mockDb({
			channels: [{ channel_id: "c1" }],
			throttleHit: true,
			inserted: [{ id: "d1", alert_id: "a1" }],
		});
		expect(await emitAlertEvent("org-1", "system.deploy.failed", { title: "x" } as never)).toBe(1);
		expect(valuesSpy).toHaveBeenCalled();
	});

	it("a repeat of an acknowledged or snoozed alert is counted and told to nobody", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed()] as never);
		vi.mocked(raiseAlert).mockResolvedValue({ alert: { id: "a1" }, created: false, notify: false } as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }] });
		expect(await emitAlertEvent("org-1", "system.deploy.failed", { title: "x" } as never)).toBe(0);
		expect(raiseAlert).toHaveBeenCalled();
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("an emit that reports its condition ended resolves the alert instead of raising one", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([failed()] as never);
		const n = await emitAlertEvent("org-1", "system.deploy.failed", {
			title: "back",
			environment_id: "e1",
			resolved: true,
		} as never);
		expect(n).toBe(2);
		expect(resolveAlert).toHaveBeenCalledWith("org-1", "system.deploy.failed", "env:e1", "auto", expect.anything());
		expect(raiseAlert).not.toHaveBeenCalled();
	});

	it("a notice and an event outside the catalogue open no alert", async () => {
		vi.mocked(getEnabledRules).mockResolvedValue([rule({ event_patterns: ["system.*"] })] as never);
		const { valuesSpy } = mockDb({ channels: [{ channel_id: "c1" }], inserted: [{ id: "d1" }] });
		await emitAlertEvent("org-1", "system.job.succeeded", { title: "ok" } as never);
		expect(raiseAlert).not.toHaveBeenCalled();
		expect(valuesSpy.mock.calls[0][0]).toEqual([expect.objectContaining({ alert_id: null })]);
		expect(markNotified).not.toHaveBeenCalled();
	});
});
