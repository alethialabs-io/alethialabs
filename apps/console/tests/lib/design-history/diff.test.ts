// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The structural diff of a design write (#10694): components matched by id, added / removed / changed
// fields, a rename as a change of name, a reorder of a named list as no change, output columns ignored,
// bounded, and never a secret value (STD-07 E5 — fed a secret-bearing field in each place one can live).

import { describe, expect, it } from "vitest";
import { bound, DESIGN_DIFF_LIMITS, diffDesignRows, diffProjectRow } from "@/lib/design-history/diff";
import type { DesignComponentRow } from "@/lib/design-history/rows";
import type { DesignComponentChange } from "@/types/jsonb.types";

const CANARY = "canary-s3cr3t-value-0xDEADBEEF";

/** A service row as the diff reads it. */
function service(id: string, name: string, extra: object = {}): DesignComponentRow {
	return {
		kind: "services",
		id,
		name,
		fields: {
			id,
			project_id: "p",
			environment_id: "e",
			org_id: "o",
			name,
			replicas: 2,
			env: [],
			ports: [{ name: "http", container_port: 8080 }],
			status: "ACTIVE",
			resolved_image: "ghcr.io/acme/app@sha256:1",
			created_at: new Date("2027-01-01T00:00:00Z"),
			updated_at: new Date("2027-01-01T00:00:00Z"),
			...extra,
		},
	};
}

/** A database row as the diff reads it. */
function database(id: string, name: string, extra: object = {}): DesignComponentRow {
	return { kind: "databases", id, name, fields: { id, name, engine: "postgres", storage_gb: 20, provider_config: {}, endpoint: null, ...extra } };
}

describe("diffDesignRows", () => {
	it("an unchanged design is no change, whatever its output and bookkeeping columns say", () => {
		const before = [service("s1", "api")];
		const after = [service("s1", "api", { status: "PENDING", resolved_image: null, updated_at: new Date("2027-01-02T00:00:00Z") })];
		expect(diffDesignRows(before, after)).toEqual([]);
	});

	it("names each changed field before → after, by the component's id", () => {
		const changes = diffDesignRows([service("s1", "api")], [service("s1", "api", { replicas: 3 })]);
		expect(changes).toEqual([{ kind: "services", id: "s1", name: "api", op: "changed", fields: [{ field: "replicas", from: 2, to: 3 }] }]);
	});

	it("an added component lists the fields it was created with; a removed one is named", () => {
		const changes = diffDesignRows([database("d1", "orders")], [service("s1", "api")]);
		expect(changes.map((c) => [c.kind, c.id, c.op])).toEqual([
			["services", "s1", "added"],
			["databases", "d1", "removed"],
		]);
		const added = changes[0];
		expect(added?.fields).toContainEqual({ field: "replicas", from: null, to: 2 });
		expect(added?.fields.some((f) => f.field === "status" || f.field === "id")).toBe(false);
		expect(changes[1]?.fields).toEqual([]);
	});

	it("a rename keeps the id and says so", () => {
		const changes = diffDesignRows([service("s1", "shop")], [service("s1", "storefront")]);
		expect(changes).toEqual([
			{ kind: "services", id: "s1", name: "storefront", op: "changed", renamed_from: "shop", fields: [{ field: "name", from: "shop", to: "storefront" }] },
		]);
	});

	it("a reorder of components or of a named list is no change", () => {
		const env = [
			{ name: "A", value: "1" },
			{ name: "B", value: "2" },
		];
		const before = [service("s1", "api", { env }), service("s2", "worker")];
		const after = [service("s2", "worker"), service("s1", "api", { env: [...env].reverse() })];
		expect(diffDesignRows(before, after)).toEqual([]);
	});

	it("flattens objects to dotted names and keys a named list by name", () => {
		const changes = diffDesignRows(
			[service("s1", "api", { ports: [{ name: "http", container_port: 8080 }], autoscale: { min_replicas: 2 } })],
			[service("s1", "api", { ports: [{ name: "http", container_port: 9090 }], autoscale: { min_replicas: 3 } })],
		);
		expect(changes[0]?.fields).toEqual([
			{ field: "ports[http].container_port", from: 8080, to: 9090 },
			{ field: "autoscale.min_replicas", from: 2, to: 3 },
		]);
	});

	it("never records a secret value: env values, credential-named fields and credential provider_config keys", () => {
		const before = [
			service("s1", "api", { env: [{ name: "API_KEY", value: "old" }] }),
			database("d1", "orders", { provider_config: { master_password: "old", rds_extra_credentials: { password: "x" } } }),
		];
		const after = [
			service("s1", "api", { env: [{ name: "API_KEY", value: CANARY }, { name: "PLAIN", value: CANARY }], password_hint: CANARY }),
			database("d1", "orders", { provider_config: { master_password: CANARY, rds_extra_credentials: { password: CANARY } } }),
			database("d2", "new", { provider_config: { api_token: CANARY } }),
		];
		const changes = diffDesignRows(before, after);
		expect(JSON.stringify(changes)).not.toContain(CANARY);
		// The field is still NAMED as changed, with its values redacted.
		// A variable whose NAME says credential is redacted whole; any other variable's value is too.
		expect(changes[0]?.fields).toContainEqual({ field: "env[API_KEY]", from: null, to: null, redacted: true });
		expect(changes[0]?.fields).toContainEqual({ field: "env[PLAIN].value", from: null, to: null, redacted: true });
		expect(changes[1]?.fields).toContainEqual({ field: "provider_config.master_password", from: null, to: null, redacted: true });
		expect(changes[2]?.fields).toContainEqual({ field: "provider_config.api_token", from: null, to: null, redacted: true });
	});

	it("a secret field that did not change is not recorded at all", () => {
		const row = service("s1", "api", { env: [{ name: "API_KEY", value: CANARY }] });
		expect(diffDesignRows([row], [service("s1", "api", { env: [{ name: "API_KEY", value: CANARY }] })])).toEqual([]);
	});

	it("cuts a long value to the bound", () => {
		const long = "x".repeat(DESIGN_DIFF_LIMITS.valueChars * 3);
		const changes = diffDesignRows([service("s1", "api", { schedule: "a" })], [service("s1", "api", { schedule: long })]);
		const to = changes[0]?.fields[0]?.to;
		expect(typeof to === "string" && to.length).toBe(DESIGN_DIFF_LIMITS.valueChars);
	});
});

describe("bound", () => {
	it("keeps at most the bounded components and fields, and counts what it left out", () => {
		const fields = Array.from({ length: DESIGN_DIFF_LIMITS.fieldsPerComponent + 5 }, (_, i) => ({ field: `f${i}`, from: null, to: i }));
		const components: DesignComponentChange[] = Array.from({ length: DESIGN_DIFF_LIMITS.components + 2 }, (_, i) => ({
			kind: "services",
			id: `s${i}`,
			name: `s${i}`,
			op: "changed",
			fields: i === 0 ? fields : [],
		}));
		const out = bound(components);
		expect(out.components).toHaveLength(DESIGN_DIFF_LIMITS.components);
		expect(out.components[0]?.fields).toHaveLength(DESIGN_DIFF_LIMITS.fieldsPerComponent);
		expect(out.truncated).toBe(2 + 5);
	});
});

describe("diffProjectRow", () => {
	it("records the project row's changed columns as one project component", () => {
		const stored = { id: "p", project_name: "shop", region: "eu-central-1", iac_version: "1.0" };
		expect(diffProjectRow("p", "shop", stored, { project_name: "shop", iac_version: "1.1", not_a_column: 1 })).toEqual([
			{ kind: "project", id: "p", name: "shop", op: "changed", fields: [{ field: "iac_version", from: "1.0", to: "1.1" }] },
		]);
		expect(diffProjectRow("p", "shop", stored, { project_name: "shop" })).toEqual([]);
	});
});
