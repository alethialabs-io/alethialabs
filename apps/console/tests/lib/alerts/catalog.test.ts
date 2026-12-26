// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	catalogFor,
	eventMatches,
	isSecurityKey,
	JOB_FAILURE_KEYS,
	labelForKey,
	USAGE_THRESHOLD_KEY,
} from "@/lib/alerts/catalog";

describe("eventMatches", () => {
	it("matches an exact key", () => {
		expect(eventMatches("system.job.succeeded", "system.job.succeeded")).toBe(true);
		expect(eventMatches("system.job.succeeded", "system.job.failed")).toBe(false);
	});

	it("treats a trailing * as 'the rest'", () => {
		expect(eventMatches("authz.*", "authz.project.create.denied")).toBe(true);
		expect(eventMatches("authz.*", "system.job.succeeded")).toBe(false);
		expect(eventMatches("system.job.*", "system.job.succeeded")).toBe(true);
		expect(eventMatches("system.job.*", "system.runner.online")).toBe(false);
	});

	it("treats a non-trailing * as a single-segment wildcard", () => {
		expect(eventMatches("authz.*.*.denied", "authz.project.create.denied")).toBe(true);
		expect(eventMatches("authz.*.*.denied", "authz.project.create.allowed")).toBe(false);
		expect(eventMatches("authz.project.*.denied", "authz.runner.create.denied")).toBe(false);
	});

	it("rejects on a segment-count mismatch", () => {
		expect(eventMatches("a.b", "a.b.c")).toBe(false);
		expect(eventMatches("a.b.c", "a.b")).toBe(false);
	});
});

describe("the catalog lists only what fires", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});
	const keys = (orgId: string) => catalogFor(orgId).flatMap((c) => c.events.map((e) => e.key));

	it("offers no event without an emitter, and no support or platform event, to a customer", () => {
		const offered = keys("org-customer");
		for (const dead of [
			"system.project.drift",
			"authz.policy.override",
			"system.member.suspended",
			"system.identity.rotated",
			"system.cost.spend_spike",
			"system.cost.overage",
			"system.runner.stalled",
			"system.runner.exhausted",
			"system.auth.sso_failed",
			"system.auth.new_device",
			"system.auth.login_blocked",
			"system.job.failed",
			"system.cost.budget_threshold",
		]) {
			expect(offered).not.toContain(dead);
		}
		expect(offered.some((k) => k.startsWith("system.support."))).toBe(false);
		expect(offered.some((k) => k.startsWith("system.platform."))).toBe(false);
	});

	it("offers the three job failure keys and the usage threshold", () => {
		const offered = keys("org-customer");
		expect(offered).toEqual(
			expect.arrayContaining([
				JOB_FAILURE_KEYS.DEPLOY,
				JOB_FAILURE_KEYS.DESTROY,
				JOB_FAILURE_KEYS.PLAN,
				USAGE_THRESHOLD_KEY,
			]),
		);
	});

	it("offers Platform health to the operator org only", () => {
		vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-operator");
		expect(keys("org-operator")).toContain("system.platform.loop_degraded");
		expect(keys("org-customer")).not.toContain("system.platform.loop_degraded");
	});

	it("labels the git credential event by what it detects", () => {
		expect(labelForKey("system.connector.token_failed")).toBe("Git credential rejected");
	});
});

describe("isSecurityKey", () => {
	it("flags authz.* keys as security (open-core gated)", () => {
		expect(isSecurityKey("authz.project.create.denied")).toBe(true);
		expect(isSecurityKey("system.job.succeeded")).toBe(false);
	});
});

describe("labelForKey", () => {
	it("derives a friendly label for an authz key not in the catalog", () => {
		expect(labelForKey("authz.zzz.qqq.denied")).toBe("zzz · qqq denied");
		expect(labelForKey("authz.zzz.qqq.allowed")).toBe("zzz · qqq allowed");
	});

	it("falls back to the raw key when nothing matches", () => {
		expect(labelForKey("totally.unknown.key")).toBe("totally.unknown.key");
	});
});
