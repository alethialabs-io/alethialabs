// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): one environment's candidate design is the component writes `alethia apply` would
// make there — creates whole, updates as only the changed fields — and an environment the file
// changes in a way a component write cannot express is refused by name, never half planned.

import { describe, expect, it } from "vitest";
import {
	candidateForEnvironment,
	changedEnvironmentIds,
	changedFields,
	type DesignFilePlanResult,
	newEnvironmentNames,
	readDesignFilePlanResult,
} from "@/lib/git/pr-loop/candidate";

const ENV_PROD = "11111111-1111-4111-8111-111111111111";
const ENV_STAGING = "22222222-2222-4222-8222-222222222222";

/** A design-file plan result with `environments`. */
function result(environments: DesignFilePlanResult["plan"]["environments"]): DesignFilePlanResult {
	return {
		mode: "plan",
		project: "shop",
		has_changes: true,
		refusal: "",
		counts: { environments: 0, components: 0, updates: 0, addon_enables: 0, addon_updates: 0 },
		plan: { project_id: "p", environments },
	};
}

describe("changedFields", () => {
	it("sends each changed field's new value, and a merged field's keys under it", () => {
		expect(
			changedFields([
				{ field: "node_desired_size", to: 3 },
				{ field: "provider_config", key: "a", to: 1 },
				{ field: "provider_config", key: "b", to: null },
			]),
		).toEqual({ node_desired_size: 3, provider_config: { a: 1, b: null } });
	});
});

describe("candidateForEnvironment", () => {
	it("creates whole, updates only what changed, and leaves unchanged and omitted components alone", () => {
		const r = result([
			{
				name: "prod",
				action: "unchanged",
				id: ENV_PROD,
				components: [
					{ kind: "secrets", name: "api-key", action: "create", fields: { generate: true, length: 32 } },
					{
						kind: "cluster",
						action: "update",
						fields: { node_desired_size: 3, cluster_version: "1.31" },
						changes: [{ field: "node_desired_size", to: 3 }],
					},
					{ kind: "databases", name: "main", action: "unchanged", fields: { engine_version: "16" } },
					{ kind: "caches", name: "old", action: "omitted" },
					{ kind: "queues", name: "gone", action: "remove" },
				],
			},
		]);
		expect(candidateForEnvironment(r, ENV_PROD)).toEqual({
			ok: true,
			writes: [
				{ action: "create", kind: "secrets", name: "api-key", fields: { generate: true, length: 32 } },
				// Not `cluster_version`: re-sending an unchanged field is not harmless.
				{ action: "update", kind: "cluster", name: "", fields: { node_desired_size: 3 } },
			],
		});
	});

	it("refuses an environment with problems, add-on changes, or one the file does not describe", () => {
		const r = result([
			{ name: "prod", action: "unchanged", id: ENV_PROD, problems: ["the file says stage x"] },
			{ name: "staging", action: "unchanged", id: ENV_STAGING, addons: [{ id: "grafana", action: "create" }] },
		]);
		expect(candidateForEnvironment(r, ENV_PROD)).toEqual({ ok: false, reason: "problems" });
		expect(candidateForEnvironment(r, ENV_STAGING)).toEqual({ ok: false, reason: "addon_changes" });
		expect(candidateForEnvironment(r, "33333333-3333-4333-8333-333333333333")).toEqual({
			ok: false,
			reason: "not_in_file",
		});
	});

	it("names a new environment as new, and lists only existing changed environments by id", () => {
		const r = result([
			{ name: "preview", action: "create", components: [{ kind: "secrets", name: "x", action: "create" }] },
			{ name: "prod", action: "unchanged", id: ENV_PROD, components: [{ kind: "cluster", action: "unchanged" }] },
			{ name: "staging", action: "unchanged", id: ENV_STAGING, components: [{ kind: "cluster", action: "update", changes: [{ field: "region", to: "x" }] }] },
		]);
		expect(changedEnvironmentIds(r)).toEqual([ENV_STAGING]);
		expect(newEnvironmentNames(r)).toEqual(["preview"]);
		expect(candidateForEnvironment(r, "33333333-3333-4333-8333-333333333333")).toEqual({
			ok: false,
			reason: "new_environment",
		});
	});
});

describe("readDesignFilePlanResult", () => {
	it("reads a plan result and refuses any other shape", () => {
		const r = result([]);
		expect(readDesignFilePlanResult({ design_file_result: r })).toEqual(r);
		expect(readDesignFilePlanResult({ design_file_result: { mode: "render", file: "x" } })).toBeNull();
		expect(readDesignFilePlanResult({})).toBeNull();
		expect(readDesignFilePlanResult(null)).toBeNull();
	});
});
