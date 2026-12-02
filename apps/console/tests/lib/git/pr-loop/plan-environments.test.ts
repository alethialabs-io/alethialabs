// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8483: which environments plan on a pull request — the pure half. Names resolve to ids against the
// project's environments (an unknown name refuses the whole request), ids name back in the project's
// order, and a head's changed environments split into planned and skipped by the setting.

import { describe, expect, it } from "vitest";
import {
	planEnvironmentNames,
	resolvePlanEnvironments,
	skippedBySetting,
	splitByPlanSetting,
} from "@/lib/git/pr-loop/plan-environments";

const ENVS = [
	{ id: "e-dev", name: "dev" },
	{ id: "e-prod", name: "prod" },
	{ id: "e-stg", name: "staging" },
];

describe("resolvePlanEnvironments", () => {
	it("resolves all to the default", () => {
		expect(resolvePlanEnvironments("all", ENVS)).toEqual({ ok: true, ids: null });
	});

	it("resolves names to ids in the order given, trimming and counting a repeat once", () => {
		expect(resolvePlanEnvironments([" staging", "dev", "staging"], ENVS)).toEqual({ ok: true, ids: ["e-stg", "e-dev"] });
	});

	it("refuses the whole request naming every unknown environment once", () => {
		expect(resolvePlanEnvironments(["staging", "prd", "qa", "prd"], ENVS)).toEqual({
			ok: false,
			reason: "unknown_environment",
			unknown: ["prd", "qa"],
		});
	});

	it("matches names exactly, so a differently cased name is unknown", () => {
		expect(resolvePlanEnvironments(["Prod"], ENVS)).toMatchObject({ ok: false, unknown: ["Prod"] });
	});
});

describe("planEnvironmentNames", () => {
	it("answers null for the default", () => {
		expect(planEnvironmentNames(null, ENVS)).toBeNull();
	});

	it("names the selected environments in the project's order and drops a deleted one", () => {
		expect(planEnvironmentNames(["e-stg", "gone", "e-dev"], ENVS)).toEqual(["dev", "staging"]);
	});

	it("answers an empty list when every selected environment was deleted", () => {
		expect(planEnvironmentNames(["gone"], ENVS)).toEqual([]);
	});
});

describe("splitByPlanSetting", () => {
	it("plans every changed environment by default", () => {
		expect(splitByPlanSetting(["e-prod", "e-stg"], null)).toEqual({ planned: ["e-prod", "e-stg"], skipped: [] });
		expect(splitByPlanSetting(["e-prod"], undefined)).toEqual({ planned: ["e-prod"], skipped: [] });
	});

	it("plans only the selected changed environments and skips the rest", () => {
		expect(splitByPlanSetting(["e-prod", "e-stg", "e-dev"], ["e-stg", "e-other"])).toEqual({
			planned: ["e-stg"],
			skipped: ["e-prod", "e-dev"],
		});
	});
});

describe("skippedBySetting", () => {
	it("names the changed environments that have no plan row", () => {
		expect(skippedBySetting(ENVS, new Set(["e-stg"]))).toEqual([
			{ id: "e-dev", name: "dev" },
			{ id: "e-prod", name: "prod" },
		]);
		expect(skippedBySetting(ENVS, new Set(["e-dev", "e-prod", "e-stg"]))).toEqual([]);
	});
});
