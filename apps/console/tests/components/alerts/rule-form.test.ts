// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import type { PolicyDTO } from "@/app/server/actions/alerts";
import {
	newRuleValues,
	type RuleFormValues,
	ruleFormProblem,
	rulePolicyInput,
	ruleValuesOf,
} from "@/components/alerts/rule-form";

const base: RuleFormValues = newRuleValues(["system.deploy.failed"], null, "owners");

/** A stored rule with the fields the form maps. */
function policy(over: Partial<PolicyDTO> = {}): PolicyDTO {
	return {
		id: "r1",
		name: "Deploys",
		description: null,
		event_patterns: ["system.deploy.failed"],
		is_security: false,
		severity: "critical",
		match: {},
		throttle_seconds: 300,
		escalate: false,
		recipient: null,
		enabled: true,
		channels: [{ id: "c1", minSeverity: null }],
		channelIds: ["c1"],
		...over,
	};
}

describe("rule form", () => {
	it("a new deploy rule starts in production, sent to the Owners and admins destination", () => {
		expect(base.stageMode).toBe("production");
		expect(base.channelIds).toEqual(["owners"]);
		expect(newRuleValues(["system.deploy.failed"], "c9", "owners").channelIds).toEqual(["c9"]);
		expect(newRuleValues(["system.runner.offline"], null, null).stageMode).toBe("any");
	});

	it("names one problem at a time, in the order a person fixes them", () => {
		expect(ruleFormProblem(base)).toBe("whyName");
		const named = { ...base, name: "Deploys" };
		expect(ruleFormProblem(named)).toBeNull();
		expect(ruleFormProblem({ ...named, projectMode: "some" })).toBe("whyProjects");
		expect(ruleFormProblem({ ...named, stageMode: "some" })).toBe("whyEnvironments");
		expect(ruleFormProblem({ ...named, signals: ["system.job.succeeded"], channelIds: [] })).toBe("whyNotices");
		// An alert may tell nobody beyond in-app.
		expect(ruleFormProblem({ ...named, channelIds: [] })).toBeNull();
	});

	it("an organization-wide rule ignores a half-made scope", () => {
		const org = { ...base, name: "Runners", signals: ["system.runner.offline"], projectMode: "some" as const };
		expect(ruleFormProblem(org)).toBeNull();
		expect(rulePolicyInput(org).match.project_ids).toBeUndefined();
	});

	it("round-trips a stored rule and keeps what the form does not show", () => {
		const stored = policy({
			event_patterns: ["system.deploy.failed", "custom.legacy.*"],
			match: { stages: ["production"], job_types: ["deploy"], repeat: "4h", notify_on_resolve: true },
			channels: [{ id: "c1", minSeverity: "critical" }],
			throttle_seconds: 60,
		});
		const values = ruleValuesOf(stored);
		expect(values.stageMode).toBe("production");
		expect(values.extraPatterns).toEqual(["custom.legacy.*"]);
		expect(values.repeat).toBe("4h");
		const input = rulePolicyInput({ ...values, stageMode: "any" }, stored);
		expect(input.event_patterns).toEqual(["system.deploy.failed", "custom.legacy.*"]);
		expect(input.match).toEqual({ job_types: ["deploy"], repeat: "4h", notify_on_resolve: true });
		expect(input.channels).toEqual([{ id: "c1", min_severity: "critical" }]);
		expect(input.throttle_seconds).toBe(60);
	});

	it("a rule's severity is its loudest signal's", () => {
		const input = rulePolicyInput({ ...base, name: "x", signals: ["system.job.succeeded", "system.deploy.failed"] });
		expect(input.severity).toBe("critical");
	});
});
