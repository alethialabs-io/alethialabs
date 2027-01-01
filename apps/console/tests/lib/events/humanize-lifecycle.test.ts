// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10688 (DECISIONS A-34): the Activity feed reads the REAL event — "created environment staging",
// "checked drift on production: in sync" — not the PDP verb that gated it ("updated project",
// "deployed project"). An approval row's detail line is the plan digest and the cost change; a row from
// before #10688, with no event, reads exactly as it did.

import { describe, expect, it } from "vitest";
import type { ActivityRow } from "@/app/server/actions/activity";
import { type ActivityContext, describeEvent, planDetail } from "@/components/settings/activity/humanize-event";
import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";

const ctx: ActivityContext = {
	resolveName: (type, id) => (type === "project" && id === "project-1" ? "my-api" : type === "environment" && id === "env-9" ? "qa" : null),
};

/** A row recorded under `event`, on project-1, naming environment `name`. */
function row(event: string, over: Partial<ActivityRow> = {}): ActivityRow {
	return {
		id: "1",
		actorId: "u-1",
		actorName: "Ada Lovelace",
		actorEmail: null,
		actorImage: null,
		actorUsername: null,
		action: event,
		event,
		resourceType: "project",
		resourceId: "project-1",
		resourceName: "staging",
		decision: true,
		reason: null,
		ts: "2027-01-01T10:00:00.000Z",
		...over,
	};
}

describe("describeEvent — lifecycle rows read their real name", () => {
	it.each([
		["environment.created", "created environment", "staging"],
		["plan.queued", "planned", "staging"],
		["deploy.requested", "asked to deploy", "staging"],
		["deploy.succeeded", "shipped", "staging"],
		["environment.destroy_requested", "asked to destroy environment", "staging"],
		["drift.checked", "checked drift on", "staging: in sync"],
		["drift.found", "found drift on", "staging"],
		["approval.requested", "asked a person to approve a change to", "staging"],
		["approval.approved", "approved a change to", "staging"],
		["approval.denied", "declined a change to", "staging"],
		["promotion.approved", "approved the promotion to", "staging"],
	])("%s reads \"%s %s\"", (event, lead, target) => {
		expect(describeEvent(row(event), ctx)).toMatchObject({ lead, target, denied: false });
	});

	it("a system outcome reads as Alethia", () => {
		const e = describeEvent(row("drift.checked", { actorId: SYSTEM_ACTOR_ID, resourceName: "production" }), ctx);
		expect(e).toMatchObject({ lead: "checked drift on", target: "production: in sync" });
		expect(e.actor).not.toContain(SYSTEM_ACTOR_ID.slice(0, 8));
	});

	it("falls back to the live environment name, then to 'an environment'", () => {
		expect(describeEvent(row("environment.created", { resourceName: null, environmentId: "env-9" }), ctx).target).toBe("qa");
		expect(describeEvent(row("environment.created", { resourceName: null }), ctx).target).toBe("an environment");
	});

	it("a row from before #10688 (no event) reads as it always did", () => {
		expect(describeEvent(row("create", { event: undefined, resourceName: null }), ctx)).toMatchObject({ lead: "created", target: "project my-api" });
	});

	it("a denial still reads as a denial, not as the thing that was refused", () => {
		expect(describeEvent(row("deploy.requested", { decision: false }), ctx)).toMatchObject({ lead: "was denied", denied: true });
	});

	it("an approval's record line is the plan digest and the cost change", () => {
		const e = describeEvent(row("approval.approved", { details: { kind: "plan", plan_sha256: "ab12".padEnd(60, "0") + "cd34", cost_delta_monthly: 12.5 } }), ctx);
		expect(e.record).toMatch(/^plan sha256 ab12…cd34 · /);
	});
});

describe("planDetail", () => {
	it("names the digest alone when there is no cost change", () => {
		expect(planDetail({ kind: "plan", plan_sha256: "f".repeat(64), cost_delta_monthly: null })).toBe("plan sha256 ffff…ffff");
	});

	it("is null for a row without plan details", () => {
		expect(planDetail(null)).toBeNull();
	});
});
