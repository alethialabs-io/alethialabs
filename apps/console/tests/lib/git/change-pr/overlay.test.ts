// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G9 (#6883): staged rows laid over the reads a DESIGN_FILE render job renders.
//   - CREATE adds the component, UPDATE lays the staged fields over the stored ones, DELETE leaves it out.
//   - The row's own columns (id, status, revision) are never taken from a staged payload, and the CLI
//     wire's excluded columns stay excluded.
//   - A project-level row (no environment) lands on the default environment.
//   - A kind the file has no section for is refused by name, never dropped.
//   - The same rows in any order give the same reads and the same digest.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import { overlayStagedChanges, type StagedRow, stagedDigest } from "@/lib/git/change-pr/overlay";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";

const PROD = "11111111-1111-4111-8111-111111111111";
const DEV = "22222222-2222-4222-8222-222222222222";
const BASE = "a".repeat(40);
const REVISION = "2026-11-30T10:00:00.000Z";

/** A component as the CLI wire holds it. */
function wire(kind: string, name: string, config: Record<string, unknown>, id = `${kind}-${name}`) {
	return { id, kind, name, status: "ACTIVE", cloud_identity_id: null, config, updated_at: REVISION };
}

/** The frozen reads of a project with a default `prod` and a `dev` environment. */
function inputs(): DesignFileInputs {
	// The environment wire carries more than the `{ id }` the type names; a variable, not a literal.
	const environments = [
		{ id: PROD, name: "prod", is_default: true },
		{ id: DEV, name: "dev", is_default: false },
	];
	const reads = (name: string, components: unknown[]) => ({
		components,
		addons: { environment: name, addons: [] },
		byo_charts: { environment: name, charts: [] },
		iac_source: null,
	});
	return {
		project_id: "p",
		configurations: [],
		project_settings: {
			id: "p",
			project_name: "shop",
			region: "eu-central-1",
			iac_version: "1",
			cloud_identity_id: null,
			cloud_provider: "aws",
		},
		cloud_identities: [],
		component_schema: {},
		addon_catalog: {},
		provider_config_keys: {},
		environments,
		environment_reads: {
			[PROD]: reads("prod", [
				wire("databases", "orders", { engine: "postgres", engine_version: "16" }),
				wire("cluster", "cluster", { node_count: 3 }),
			]),
			[DEV]: reads("dev", [wire("caches", "sessions", { engine: "redis" })]),
		},
	};
}

/** The components of environment `env` after an overlay that must succeed. */
function componentsOf(result: ReturnType<typeof overlayStagedChanges>, env: string) {
	if (!result.ok) throw new Error(`overlay refused: ${result.reason}`);
	return result.inputs.environment_reads[env]?.components ?? [];
}

describe("overlayStagedChanges", () => {
	it("creates, updates and removes components through the CLI wire mapping", () => {
		const rows: StagedRow[] = [
			{
				environment_id: PROD,
				component_type: "database",
				op: "UPDATE",
				payload: { name: "orders", engine: "postgres", engine_version: "17", status: "DESTROYED", id: "evil" },
			},
			{
				environment_id: PROD,
				component_type: "bucket",
				op: "CREATE",
				payload: { name: "assets", versioning: true, endpoint: "https://x", status: "ACTIVE" },
			},
			{ environment_id: DEV, component_type: "cache", op: "DELETE", payload: { name: "sessions" } },
		];
		const result = overlayStagedChanges(inputs(), rows);
		expect(result.ok && result.counts).toEqual({ created: 1, updated: 1, removed: 1 });

		const prod = componentsOf(result, PROD);
		expect(prod).toContainEqual({
			id: "databases-orders",
			kind: "databases",
			name: "orders",
			status: "ACTIVE",
			cloud_identity_id: null,
			config: { engine: "postgres", engine_version: "17" },
			updated_at: REVISION,
		});
		const bucket = prod.find((c) => typeof c === "object" && c !== null && "kind" in c && c.kind === "storage_buckets");
		expect(bucket).toMatchObject({ name: "assets", status: "PENDING", updated_at: null, config: { versioning: true } });
		expect(bucket).not.toHaveProperty("config.endpoint");
		expect(componentsOf(result, DEV)).toEqual([]);
	});

	it("lays a singleton's staged config over the stored one, and a project-level row on the default environment", () => {
		const result = overlayStagedChanges(inputs(), [
			{ environment_id: null, component_type: "cluster", op: "UPDATE", payload: { node_count: 5 } },
		]);
		expect(componentsOf(result, PROD)).toContainEqual(
			expect.objectContaining({ kind: "cluster", id: "cluster-cluster", config: { node_count: 5 } }),
		);
	});

	it("refuses a kind the design file has no section for, by name", () => {
		const result = overlayStagedChanges(inputs(), [
			{ environment_id: PROD, component_type: "service", op: "CREATE", payload: { name: "api" } },
			{ environment_id: PROD, component_type: "database", op: "CREATE", payload: { name: "x" } },
			{ environment_id: PROD, component_type: "source_repo", op: "CREATE", payload: { name: "r" } },
		]);
		expect(result).toEqual({ ok: false, reason: "unsupported_component", kinds: ["service", "source_repo"] });
	});

	it("refuses a row for an environment the reads do not hold, and a named row without a name", () => {
		expect(
			overlayStagedChanges(inputs(), [
				{ environment_id: "33333333-3333-4333-8333-333333333333", component_type: "cache", op: "CREATE", payload: { name: "c" } },
			]),
		).toMatchObject({ ok: false, reason: "unknown_environment" });
		expect(
			overlayStagedChanges(inputs(), [{ environment_id: PROD, component_type: "cache", op: "CREATE", payload: {} }]),
		).toMatchObject({ ok: false, reason: "invalid_staged_row" });
	});

	it("is deterministic: the same rows in any order give the same reads and digest", () => {
		const rows: StagedRow[] = [
			{ environment_id: PROD, component_type: "queue", op: "CREATE", payload: { name: "b", fifo: true } },
			{ environment_id: PROD, component_type: "queue", op: "CREATE", payload: { name: "a", fifo: false } },
			{ environment_id: DEV, component_type: "cache", op: "UPDATE", payload: { name: "sessions", engine: "valkey" } },
		];
		const reversed = [...rows].reverse();
		expect(overlayStagedChanges(inputs(), reversed)).toEqual(overlayStagedChanges(inputs(), rows));
		expect(stagedDigest(BASE, reversed)).toBe(stagedDigest(BASE, rows));
		expect(stagedDigest(BASE, rows)).toMatch(/^[0-9a-f]{32}$/);
		expect(stagedDigest("b".repeat(40), rows)).not.toBe(stagedDigest(BASE, rows));
	});

	it("does not touch the reads it was given", () => {
		const given = inputs();
		const before = JSON.stringify(given);
		overlayStagedChanges(given, [{ environment_id: DEV, component_type: "cache", op: "DELETE", payload: { name: "sessions" } }]);
		expect(JSON.stringify(given)).toBe(before);
	});
});
