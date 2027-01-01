// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The design contract (#10680), TS half. The fixture is written by the Go half
// (packages/core/types/design_contract_test.go, -update-design-contract); this test renders the same
// document from lib/validations/design-contract.ts and requires it to be identical. A field on one
// side only, or a different shape, default, gate or availability, fails here or in Go.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	AUTOSCALE_RANGE_REASON,
	CONTROL_PLANE_QUORUM_REASON,
	KEEPS_RUNNING_ONLY_REASON,
	PORT_DUPLICATE_REASON,
	PORT_EIGHTY_FIRST_REASON,
	PORT_NAME_DUPLICATE_REASON,
	PROBE_HTTP_PATH_REASON,
	RETRIES_ONLY_JOBS_REASON,
	SCHEDULE_FORMAT_REASON,
	SCHEDULE_ONLY_CRONJOB_REASON,
	SCHEDULE_REQUIRED_REASON,
	DESIGN_CONTRACT_BINDING_TARGETS,
	DESIGN_CONTRACT_CLOUDS,
	DESIGN_CONTRACT_FIELDS,
	DISRUPTION_BUDGET_ZERO_REASON,
	HOSTNAME_REQUIRES_PUBLIC_REASON,
	SECRET_VALUE_NOT_IN_DESIGN_REASON,
	clusterContractSchema,
	defaultControlPlaneNodes,
	designContractJsonSchema,
	designFieldGateReason,
	designFieldUnavailableReason,
	refineServiceContract,
	serviceContractSchema,
	type ServiceContractSubject,
} from "@/lib/validations/design-contract";
import { clusterSchema, serviceItemSchema } from "@/lib/validations/project-form.schema";
import { NO_CAPABILITIES, contractFieldGate } from "@/components/design-project/canvas/inspector/config-schema";

const FIXTURE = resolve(__dirname, "../fixtures/design-contract/contract.json");

/** A JSON Schema node, as far as a contract shape reads it. */
interface JsonSchemaNode {
	type?: string;
	properties?: Record<string, JsonSchemaNode>;
	items?: JsonSchemaNode;
}
const jsonSchemaNode: z.ZodType<JsonSchemaNode> = z.lazy(() =>
	z.object({
		type: z.string().optional(),
		properties: z.record(z.string(), jsonSchemaNode).optional(),
		items: jsonSchemaNode.optional(),
	}),
);

/** A contract shape (Go: contractShape). */
interface Shape {
	type: string;
	properties?: Record<string, Shape>;
	items?: Shape;
}

/** Reduce a JSON Schema node to the contract shape Go derives from reflection. */
function shapeOf(node: JsonSchemaNode): Shape {
	const type = node.type ?? "unknown";
	if (type === "object") {
		const properties: Record<string, Shape> = {};
		for (const [k, v] of Object.entries(node.properties ?? {})) properties[k] = shapeOf(v);
		return { type, properties };
	}
	if (type === "array" && node.items) return { type, items: shapeOf(node.items) };
	return { type };
}

/** Render the fixture from the TS half. */
function renderContract(): unknown {
	const schemas = designContractJsonSchema();
	const roots = {
		service: jsonSchemaNode.parse(schemas.service),
		cluster: jsonSchemaNode.parse(schemas.cluster),
	};
	const controlPlaneDefaults: Record<string, Record<string, number>> = {};
	for (const cloud of DESIGN_CONTRACT_CLOUDS) {
		const perStage: Record<string, number> = {};
		for (const stage of ["development", "staging", "production"] as const) {
			const n = defaultControlPlaneNodes(cloud, stage);
			if (n !== null) perStage[stage] = n;
		}
		if (Object.keys(perStage).length > 0) controlPlaneDefaults[cloud] = perStage;
	}
	return {
		clouds: [...DESIGN_CONTRACT_CLOUDS],
		fields: DESIGN_CONTRACT_FIELDS.map((f) => {
			const node = roots[f.kind].properties?.[f.key];
			if (!node) throw new Error(`${f.kind}.${f.key} is in DESIGN_CONTRACT_FIELDS but not in the ${f.kind} contract schema`);
			return {
				kind: f.kind,
				key: f.key,
				label: f.label,
				shape: shapeOf(node),
				default: f.default,
				offered: f.offered,
				owner: f.owner,
				unavailable: f.unavailable,
			};
		}),
		binding_targets: DESIGN_CONTRACT_BINDING_TARGETS.map((b) => ({
			kind: b.kind,
			facets: [...b.facets].sort(),
			offered: b.offered,
			owner: b.owner,
			unavailable: b.unavailable,
		})),
		messages: {
			control_plane_quorum: CONTROL_PLANE_QUORUM_REASON,
			hostname_requires_public: HOSTNAME_REQUIRES_PUBLIC_REASON,
			disruption_budget_zero: DISRUPTION_BUDGET_ZERO_REASON,
			schedule_required: SCHEDULE_REQUIRED_REASON,
			schedule_only_cronjob: SCHEDULE_ONLY_CRONJOB_REASON,
			schedule_format: SCHEDULE_FORMAT_REASON,
			retries_only_jobs: RETRIES_ONLY_JOBS_REASON,
			keeps_running_only: KEEPS_RUNNING_ONLY_REASON,
			autoscale_range: AUTOSCALE_RANGE_REASON,
			probe_http_path: PROBE_HTTP_PATH_REASON,
			port_duplicate: PORT_DUPLICATE_REASON,
			port_name_duplicate: PORT_NAME_DUPLICATE_REASON,
			port_eighty_first: PORT_EIGHTY_FIRST_REASON,
		},
		control_plane_nodes_default: controlPlaneDefaults,
	};
}

/** The messages a parse failed with, by dotted path. */
function issues(result: { success: boolean; error?: z.ZodError }): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const issue of result.error?.issues ?? []) {
		const key = issue.path.join(".");
		out[key] = [...(out[key] ?? []), issue.message];
	}
	return out;
}

/** A service that parses today. */
const SERVICE = {
	name: "web",
	type: "deployment",
	source: { kind: "image", image: "ghcr.io/acme/web:1.0.0" },
	env: [],
	ports: [{ container_port: 8080 }],
	replicas: 2,
};

describe("design contract — Go and TS agree", () => {
	it("renders the fixture the Go half writes", () => {
		const fixture: unknown = JSON.parse(readFileSync(FIXTURE, "utf8"));
		expect(renderContract()).toEqual(fixture);
	});

	it("lists every contract schema key in the table, and nothing else", () => {
		for (const [kind, schema] of [
			["service", serviceContractSchema],
			["cluster", clusterContractSchema],
		] as const) {
			const inTable = DESIGN_CONTRACT_FIELDS.filter((f) => f.kind === kind).map((f) => f.key).sort();
			expect(Object.keys(schema.shape).sort()).toEqual(inTable);
		}
	});

	it("states availability on contract clouds only", () => {
		for (const f of [...DESIGN_CONTRACT_FIELDS, ...DESIGN_CONTRACT_BINDING_TARGETS]) {
			for (const cloud of Object.keys(f.unavailable)) {
				expect(DESIGN_CONTRACT_CLOUDS).toContain(cloud);
			}
		}
	});
});

describe("design contract — the gate", () => {
	it("still parses a service that sets no contract field", () => {
		expect(serviceItemSchema.safeParse(SERVICE).success).toBe(true);
	});

	it("refuses an un-offered field with its reason instead of dropping it", () => {
		const result = serviceItemSchema.safeParse({ ...SERVICE, secret_env: [{ name: "API_KEY", ref: "app/api-key" }] });
		expect(result.success).toBe(false);
		expect(issues(result).secret_env).toEqual([designFieldGateReason("service", "secret_env")]);
	});

	it("accepts public and hostname now that #10685 offers them", () => {
		expect(serviceItemSchema.safeParse({ ...SERVICE, public: true, hostname: "web" }).success).toBe(true);
		expect(issues(serviceItemSchema.safeParse({ ...SERVICE, public: false, hostname: "web" })).hostname).toEqual([
			HOSTNAME_REQUIRES_PUBLIC_REASON,
		]);
	});

	it("refuses an un-offered cluster field, and 2 control-plane nodes for quorum", () => {
		const three = clusterSchema.safeParse({ control_plane_nodes: 3 });
		expect(issues(three).control_plane_nodes).toEqual([designFieldGateReason("cluster", "control_plane_nodes")]);
		const two = clusterSchema.safeParse({ control_plane_nodes: 2 });
		expect(issues(two).control_plane_nodes).toContain(CONTROL_PLANE_QUORUM_REASON);
	});

	it("refuses a bucket binding with its reason, not zod's bare invalid option", () => {
		const result = serviceItemSchema.safeParse({
			...SERVICE,
			bindings: [{ target: { kind: "bucket", name: "receipts" }, inject: [{ env: "RECEIPTS_BUCKET", from: "endpoint" }] }],
		});
		expect(issues(result)["bindings.0.target.kind"]?.[0]).toMatch(/^Binding a service to a bucket is not built yet/);
	});

	it("hides an un-offered field in the inspector and disables it where the cloud cannot honour it", () => {
		const gate = contractFieldGate("cluster", "control_plane_nodes");
		const ctx = { provider: "aws" as const, config: {}, caps: NO_CAPABILITIES };
		expect(gate.visibleWhen?.({}, ctx)).toBe(false);
		expect(gate.unavailableWhen?.({}, ctx)).toBe(designFieldUnavailableReason("cluster", "control_plane_nodes", "aws"));
		expect(gate.unavailableWhen?.({}, { ...ctx, provider: "hetzner" })).toBeNull();
	});
});

describe("design contract — rules once a field is offered", () => {
	/** Run the service rules as if every field were offered. */
	function check(service: ServiceContractSubject): Record<string, string[]> {
		const result = z
			.custom<ServiceContractSubject>()
			.superRefine((s, ctx) => refineServiceContract(s, ctx, () => true))
			.safeParse(service);
		return issues(result);
	}

	it("needs a schedule on a cron job, and refuses one elsewhere", () => {
		expect(check({ type: "cronjob" }).schedule).toEqual(["A cron job needs a schedule"]);
		expect(check({ type: "deployment", schedule: "*/5 * * * *" }).schedule).toEqual(["A schedule applies only to a cron job"]);
		expect(check({ type: "cronjob", schedule: "*/5 * * * *" })).toEqual({});
	});

	it("keeps run-to-completion and long-running settings apart", () => {
		expect(check({ type: "deployment", retries: 3 }).retries).toBeDefined();
		expect(check({ type: "job", autoscale: {} }).autoscale).toBeDefined();
		expect(check({ type: "job", disruption_budget: {} }).disruption_budget).toBeDefined();
		expect(check({ type: "cronjob", schedule: "@daily", readiness_probe: {} }).readiness_probe).toEqual([KEEPS_RUNNING_ONLY_REASON]);
		expect(check({ type: "job", liveness_probe: {} }).liveness_probe).toEqual([KEEPS_RUNNING_ONLY_REASON]);
		expect(check({ type: "job", retries: 3 })).toEqual({});
	});

	it("refuses the port lists the renderer cannot write as meant, with Go's sentences", () => {
		expect(check({ ports: [{ container_port: 8080 }, { container_port: 8080, protocol: "TCP" }] })["ports.1.container_port"]).toEqual([
			PORT_DUPLICATE_REASON,
		]);
		expect(check({ ports: [{ container_port: 53, protocol: "TCP" }, { container_port: 53, protocol: "UDP" }] })).toEqual({});
		expect(check({ ports: [{ container_port: 8080, name: "http" }, { container_port: 9090, name: "http" }] })["ports.1.name"]).toEqual([
			PORT_NAME_DUPLICATE_REASON,
		]);
		expect(check({ ports: [{ container_port: 8080 }, { container_port: 80 }] })["ports.1.container_port"]).toEqual([
			PORT_EIGHTY_FIRST_REASON,
		]);
		expect(check({ ports: [{ container_port: 80 }, { container_port: 9090 }] })).toEqual({});
	});

	it("allows a hostname only on a public service", () => {
		expect(check({ hostname: "web" }).hostname).toEqual([HOSTNAME_REQUIRES_PUBLIC_REASON]);
		expect(check({ hostname: "web", public: false }).hostname).toEqual([HOSTNAME_REQUIRES_PUBLIC_REASON]);
		expect(check({ hostname: "web", public: true })).toEqual({});
	});

	it("refuses a secret variable that shadows a plain one or repeats", () => {
		const got = check({
			env: [{ name: "LOG_LEVEL" }],
			secret_env: [{ name: "LOG_LEVEL" }, { name: "STRIPE_KEY" }, { name: "STRIPE_KEY" }],
		});
		expect(got["secret_env.0.name"]).toBeDefined();
		expect(got["secret_env.2.name"]).toBeDefined();
		expect(got["secret_env.1.name"]).toBeUndefined();
	});
});

describe("design contract — field shapes", () => {
	it("never lets a secret value into the design", () => {
		const result = serviceContractSchema.shape.secret_env.safeParse([
			{ name: "STRIPE_KEY", ref: "alethia/acme/prod/web/STRIPE_KEY", value: "sk_test_x" },
		]);
		expect(result.success).toBe(false);
		expect(result.error?.issues.map((i) => i.message)).toContain(SECRET_VALUE_NOT_IN_DESIGN_REASON);
	});

	it("refuses a disruption budget of 0", () => {
		const result = serviceContractSchema.shape.disruption_budget.safeParse({ max_unavailable: 0 });
		expect(result.error?.issues.map((i) => i.message)).toContain(DISRUPTION_BUDGET_ZERO_REASON);
	});

	it("refuses an autoscale range upside down, and accepts a sane one", () => {
		const schema = serviceContractSchema.shape.autoscale;
		expect(schema.safeParse({ min_replicas: 4, max_replicas: 2, cpu_target_percent: 70 }).success).toBe(false);
		expect(schema.safeParse({ min_replicas: 2, max_replicas: 8, cpu_target_percent: 70 }).success).toBe(true);
	});

	it("reads cron schedules and macros", () => {
		const schema = serviceContractSchema.shape.schedule;
		for (const ok of ["*/5 * * * *", "0 3 * * 1-5", "@daily"]) expect(schema.safeParse(ok).success).toBe(true);
		for (const bad of ["every day", "* * * *", "@sometimes"]) expect(schema.safeParse(bad).success).toBe(false);
	});

	it("needs a path on an HTTP check", () => {
		const schema = serviceContractSchema.shape.readiness_probe;
		expect(schema.safeParse({ type: "http", port: 8080 }).success).toBe(false);
		expect(schema.safeParse({ type: "http", path: "/healthz", port: 8080, period_seconds: 10 }).success).toBe(true);
		expect(schema.safeParse({ type: "tcp", port: 5432 }).success).toBe(true);
		expect(schema.safeParse({ type: "http", path: "/ready?deep=1", port: 8080 }).success).toBe(true);
		for (const bad of ["healthz", "/a b", "/x\nhost: evil", "/#frag"]) {
			const r = schema.safeParse({ type: "http", path: bad, port: 8080 });
			expect(r.error?.issues.map((i) => i.message)).toContain(PROBE_HTTP_PATH_REASON);
		}
	});

	it("defaults the control plane per GP-D1-12", () => {
		expect(defaultControlPlaneNodes("hetzner", "production")).toBe(3);
		expect(defaultControlPlaneNodes("hetzner", "staging")).toBe(1);
		expect(defaultControlPlaneNodes("aws", "production")).toBeNull();
	});
});
