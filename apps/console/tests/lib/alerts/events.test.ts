// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { matchesRule, meetsSeverity, stageOf } from "@/lib/alerts/events";
import type {
	AlertEventContext,
	AlertRuleMatch,
} from "@/types/jsonb.types";

describe("meetsSeverity", () => {
	it("is true only when actual ≥ floor", () => {
		expect(meetsSeverity("critical", "warning")).toBe(true);
		expect(meetsSeverity("warning", "warning")).toBe(true);
		expect(meetsSeverity("info", "warning")).toBe(false);
		expect(meetsSeverity("info", "info")).toBe(true);
	});
});

describe("matchesRule", () => {
	const ctx: AlertEventContext = {
		title: "Deploy succeeded",
		job_type: "DEPLOY",
		project_id: "project-1",
	};

	it("passes an empty match (no constraints)", () => {
		const match: AlertRuleMatch = {};
		expect(matchesRule(match, ctx, "info")).toBe(true);
	});

	it("ANDs each present field-equality set", () => {
		expect(matchesRule({ job_types: ["DEPLOY"] }, ctx, "info")).toBe(true);
		expect(matchesRule({ job_types: ["PLAN"] }, ctx, "info")).toBe(false);
		// A constraint on a field the context lacks fails.
		expect(matchesRule({ actions: ["create"] }, ctx, "info")).toBe(false);
		// Two constraints both satisfied.
		expect(matchesRule({ job_types: ["DEPLOY"], project_ids: ["project-1"] }, ctx, "info")).toBe(true);
		expect(matchesRule({ job_types: ["DEPLOY"], project_ids: ["project-9"] }, ctx, "info")).toBe(false);
	});

	it("enforces min_severity against the effective severity", () => {
		expect(matchesRule({ min_severity: "critical" }, ctx, "warning")).toBe(false);
		expect(matchesRule({ min_severity: "warning" }, ctx, "critical")).toBe(true);
	});
});

describe("matchesRule — environments and stages", () => {
	it("an event about an environment with no stage on it does not pass a stage-narrowed rule", () => {
		expect(matchesRule({ stages: ["production"] }, { title: "x", environment_id: "env-x" }, "warning")).toBe(false);
	});

	const prod: AlertEventContext = { title: "x", environment_id: "env-p", environment_stage: "production" };
	const staging: AlertEventContext = { title: "x", environment_id: "env-s", environment_stage: "staging" };
	const orgLevel: AlertEventContext = { title: "runner offline", runner_id: "r1" };

	it("a stage filter of production matches only production environments", () => {
		const match: AlertRuleMatch = { stages: ["production"] };
		expect(matchesRule(match, prod, "critical")).toBe(true);
		expect(matchesRule(match, staging, "critical")).toBe(false);
	});

	it("nonprod is every stage other than production", () => {
		const match: AlertRuleMatch = { stages: ["nonprod"] };
		expect(matchesRule(match, staging, "warning")).toBe(true);
		expect(matchesRule(match, { ...staging, environment_stage: "development" }, "warning")).toBe(true);
		expect(matchesRule(match, prod, "warning")).toBe(false);
	});

	it("an event about the organization is never narrowed by a rule's stage, project or environment", () => {
		expect(matchesRule({ stages: ["production"] }, orgLevel, "warning")).toBe(true);
		expect(matchesRule({ project_ids: ["p1"] }, orgLevel, "warning")).toBe(true);
		expect(matchesRule({ stages: [] }, orgLevel, "warning")).toBe(true);
		expect(matchesRule({}, orgLevel, "warning")).toBe(true);
	});

	it("an environment filter matches only the environments it names", () => {
		const match: AlertRuleMatch = { environment_ids: ["env-p"] };
		expect(matchesRule(match, prod, "info")).toBe(true);
		expect(matchesRule(match, staging, "info")).toBe(false);
		expect(matchesRule(match, orgLevel, "info")).toBe(true);
	});

	it("stageOf maps the environment stage onto the rule's two stages", () => {
		expect(stageOf(prod)).toBe("production");
		expect(stageOf(staging)).toBe("nonprod");
		expect(stageOf(orgLevel)).toBeUndefined();
	});
});
