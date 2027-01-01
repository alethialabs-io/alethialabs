// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The design contract's six stored service fields (#10798) reach the config snapshot the runner reads,
// each under its Go json name — with the shared design-contract fixture as the oracle, so the key a
// saved value travels under and the shape it carries are the ones Go's ProjectServiceConfig decodes.
//
//   1. a row that sets every field → the REAL buildConfigSnapshot (via provisionProject, as in
//      w1-services-contract.test.ts) emits each one, under the fixture's key, with exactly the
//      fixture shape's properties;
//   2. a row that sets none (every column NULL) → none of the keys appears, so an existing service
//      freezes the same snapshot bytes as before the columns existed (Go `omitempty`);
//   3. the design read: a NULL column read back through withServiceContractFields parses through the
//      board's save schema, where the raw `null` is refused by the contract gate — the reason the read
//      path strips it.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #10688: one `authorize` mock that `authorizeDeferred` answers through, bound at hoist time. A
// dynamic import of the mocked module inside the delegate could resolve to the REAL guard under
// concurrent calls, which failed the concurrent-approval integration tests.
const guardMocks = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock("@/lib/authz/guard", () => ({ authorize: guardMocks.authorize, authorizeDeferred: vi.fn((...a: unknown[]) => guardMocks.authorize(...a)) }));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), withScope: vi.fn(), getServiceDb: vi.fn() }));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
vi.mock("@/lib/auth/owner", () => ({ requireOwner: vi.fn() }));
vi.mock("@/lib/billing/usage-guard", () => ({ assertUsageAllowed: vi.fn() }));
vi.mock("@/lib/authz/runner-org", () => ({ assertRunnerInOrg: vi.fn() }));
vi.mock("@/lib/approvals/plan-binding", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/approvals/plan-binding")>()),
	resolveReviewedPlan: vi.fn(async () => ({ planJobId: "plan-1", planSha256: "a".repeat(64) })),
}));

import { provisionProject } from "@/app/server/actions/projects";
import { requireOwner } from "@/lib/auth/owner";
import { authorize } from "@/lib/authz/guard";
import { assertUsageAllowed } from "@/lib/billing/usage-guard";
import { getServiceDb, withActorScope, withScope } from "@/lib/db";
import {
	cloudIdentities,
	jobs,
	projectCluster,
	projectEnvironments,
	projectServices,
	projects,
} from "@/lib/db/schema";
import { serviceContractFields, withServiceContractFields } from "@/lib/projects/service-contract-columns";
import { designSaveSchema } from "@/lib/validations/project-form.schema";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTRACT = resolve(__dirname, "../fixtures/design-contract/contract.json");

/** The six fields this lane stores. */
const STORED = ["schedule", "retries", "readiness_probe", "liveness_probe", "disruption_budget", "autoscale"] as const;

/** One field's JSON Schema shape, as the contract fixture records it. */
interface FixtureShape {
	type: string;
	properties?: Record<string, { type: string }>;
}

/** Reads the contract fixture's service fields by key, narrowing each entry without a cast. */
function contractShapes(): Map<string, FixtureShape> {
	const raw: unknown = JSON.parse(readFileSync(CONTRACT, "utf8"));
	const out = new Map<string, FixtureShape>();
	if (typeof raw !== "object" || raw === null || !("fields" in raw) || !Array.isArray(raw.fields)) return out;
	for (const f of raw.fields) {
		if (f?.kind === "service" && typeof f.key === "string" && typeof f.shape?.type === "string") {
			out.set(f.key, f.shape);
		}
	}
	return out;
}

/** The JSON Schema type name of a value, as the fixture writes it. */
function jsonType(value: unknown): string {
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	if (value === null) return "null";
	return typeof value;
}

const base = {
	project_id: "p1",
	environment_id: "env-1",
	cloud_identity_id: null,
	region: null,
	source: { kind: "image", image: "ghcr.io/acme/app:1.0.0" },
	build: null,
	env: [],
	ports: [{ name: "http", container_port: 8080, protocol: "TCP" }],
	replicas: 2,
	resources: null,
	probe: null,
	resolved_image: null,
	status: "PENDING",
	status_message: null,
	estimated_monthly_cost: null,
	created_at: "2027-01-01T00:00:00.000Z",
	updated_at: "2027-01-01T00:00:00.000Z",
};

const unset = {
	schedule: null,
	retries: null,
	readiness_probe: null,
	liveness_probe: null,
	disruption_budget: null,
	autoscale: null,
};

// Every property of every fixture shape is populated, so the oracle below can demand equality.
const probe = { type: "http", path: "/ready", port: 8080, initial_delay_seconds: 5, period_seconds: 10, failure_threshold: 3 };
const apiRow = {
	...base,
	...unset,
	id: "svc-api",
	name: "api",
	type: "deployment",
	readiness_probe: probe,
	liveness_probe: { ...probe, path: "/live" },
	disruption_budget: { max_unavailable: 2 },
	autoscale: { min_replicas: 2, max_replicas: 6, cpu_target_percent: 70 },
};
const nightlyRow = { ...base, ...unset, id: "svc-nightly", name: "nightly", type: "cronjob", schedule: "0 3 * * *", retries: 2 };
const plainRow = { ...base, ...unset, id: "svc-plain", name: "plain", type: "deployment" };

type Rows = unknown[];

/** A thenable drizzle-ish tx (the seam w1-services-contract.test.ts stubs); records `.values()`. */
function setupDb(select: Map<unknown, Rows>, insert: Map<unknown, Rows>) {
	const valuesSpy = vi.fn<(table: unknown, payload: unknown) => void>();
	function makeChain(op: "select" | "insert", table?: unknown) {
		let from = table;
		const c: Record<string, unknown> = {};
		Object.assign(c, {
			from: (t: unknown) => {
				from = t;
				return c;
			},
			leftJoin: () => c,
			innerJoin: () => c,
			where: () => c,
			limit: () => c,
			orderBy: () => c,
			onConflictDoNothing: () => c,
			returning: () => c,
			values: (payload: unknown) => {
				valuesSpy(from, payload);
				return c;
			},
			then: (res: (v: Rows) => void) => res(op === "insert" ? (insert.get(from) ?? []) : (select.get(from) ?? [])),
		});
		return c;
	}
	const tx = {
		select: () => makeChain("select"),
		insert: (t: unknown) => makeChain("insert", t),
		update: () => makeChain("select"),
		delete: () => makeChain("select"),
		execute: () => Promise.resolve([{ updated: true }]),
	};
	vi.mocked(withActorScope).mockImplementation(((_o: string, cb: (tx: unknown) => unknown) => cb(tx)) as never);
	vi.mocked(withScope).mockImplementation(((_s: unknown, cb: (tx: unknown) => unknown) => cb(tx)) as never);
	vi.mocked(getServiceDb).mockReturnValue({} as never);
	return valuesSpy;
}

/** The snapshot's services, narrowed from the recorded DEPLOY job insert. */
function snapshotServices(valuesSpy: ReturnType<typeof setupDb>): Array<Record<string, unknown>> {
	const call = valuesSpy.mock.calls.find((c) => c[0] === jobs);
	const payload = call?.[1];
	if (typeof payload !== "object" || payload === null || !("config_snapshot" in payload)) {
		throw new Error("no DEPLOY job insert recorded");
	}
	const snap = payload.config_snapshot;
	if (typeof snap !== "object" || snap === null || !("services" in snap) || !Array.isArray(snap.services)) {
		throw new Error("the snapshot has no services");
	}
	return snap.services;
}

/** Runs the real buildConfigSnapshot over the given service rows and returns the services wire. */
async function snapshotOf(rows: unknown[]) {
	const select = new Map<unknown, Rows>([
		[
			projects,
			[
				{
					id: "p1",
					user_id: "user-1",
					org_id: "org-1",
					cloud_identity_id: "ci-1",
					project_name: "alethia-fixture",
					slug: "alethia-fixture",
					region: "nbg1",
					iac_version: "1.0.0",
				},
			],
		],
		[projectEnvironments, [{ id: "env-1", name: "fixture", stage: "development", status: "DRAFT", is_default: true, region: null }]],
		[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
		[
			projectCluster,
			[
				{
					cluster_version: "",
					instance_types: [],
					node_min_size: 1,
					node_max_size: 1,
					node_desired_size: 1,
					cluster_admins: [],
					provider_config: {},
				},
			],
		],
		[projectServices, rows],
	]);
	const valuesSpy = setupDb(select, new Map<unknown, Rows>([[jobs, [{ id: "job-1" }]]]));
	await provisionProject("p1", "plan-1");
	return snapshotServices(valuesSpy);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorize).mockResolvedValue({ userId: "user-1", orgId: "org-1", credential: "session" } as never);
	vi.mocked(requireOwner).mockResolvedValue("user-1" as never);
	vi.mocked(assertUsageAllowed).mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe("the stored service contract fields reach the config snapshot (#10798)", () => {
	it("the contract fixture declares every stored field", () => {
		const shapes = contractShapes();
		for (const key of STORED) expect(shapes.has(key), `contract.json has no service field ${key}`).toBe(true);
	});

	it("a saved value travels under the fixture's key with exactly the fixture shape", async () => {
		const shapes = contractShapes();
		const wire = await snapshotOf([apiRow, nightlyRow]);
		const byName = new Map(wire.map((s) => [s.name, s]));
		const seen = new Set<string>();
		for (const [name, row] of [
			["api", apiRow],
			["nightly", nightlyRow],
		] as const) {
			const svc = byName.get(name);
			expect(svc, `no ${name} on the wire`).toBeDefined();
			for (const key of STORED) {
				const stored = row[key];
				if (stored === null) {
					expect(svc, `${name}.${key} is NULL and must be omitted`).not.toHaveProperty(key);
					continue;
				}
				seen.add(key);
				const shape = shapes.get(key);
				if (!shape) throw new Error(`contract.json has no service field ${key}`);
				const emitted = svc?.[key];
				expect(emitted, `${name}.${key}`).toEqual(stored);
				expect(jsonType(emitted), `${name}.${key} type`).toBe(shape.type);
				if (shape.properties && typeof emitted === "object" && emitted !== null) {
					// The emitted object's keys ARE the Go struct's json tags, as the fixture records them.
					expect(Object.keys(emitted).sort(), `${name}.${key} properties`).toEqual(Object.keys(shape.properties).sort());
					for (const [prop, spec] of Object.entries(shape.properties)) {
						expect(jsonType(Object.entries(emitted).find(([k]) => k === prop)?.[1]), `${name}.${key}.${prop}`).toBe(spec.type);
					}
				}
			}
		}
		// Every stored field was exercised by at least one row — the oracle is not vacuous.
		expect([...seen].sort()).toEqual([...STORED].sort());
	});

	it("a service that sets none of them emits none of the keys", async () => {
		const [svc] = await snapshotOf([plainRow]);
		for (const key of STORED) expect(svc, `${key} is NULL and must be omitted`).not.toHaveProperty(key);
	});
});

describe("the design read strips a NULL contract column (#10798)", () => {
	const validForm = {
		project: {
			project_name: "my-project",
			environment_stage: "development" as const,
			region: "eu-west-1",
			cloud_identity_id: "660e8400-e29b-41d4-a716-446655440000",
			iac_version: "1.11.4",
		},
		network: { provision_network: true, cidr_block: "10.0.0.0/16", single_nat_gateway: true },
		cluster: {
			cluster_version: "1.32",
			provider_config: { enable_karpenter: true },
			instance_types: ["t3.medium"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
		},
		dns: { enabled: false },
		repositories: {},
	};
	/** A stored row as the design sees it: scope and bookkeeping columns dropped. */
	const designOf = ({ id: _i, project_id: _p, environment_id: _e, status: _s, status_message: _m, estimated_monthly_cost: _c, created_at: _a, updated_at: _u, resolved_image: _r, ...rest }: typeof plainRow) => rest;

	it("parses once the NULL columns are read as absent", () => {
		const service = withServiceContractFields(designOf(plainRow));
		for (const key of STORED) expect(service, `${key} must be absent`).not.toHaveProperty(key);
		expect(designSaveSchema.safeParse({ ...validForm, services: [service] }).success).toBe(true);
	});

	it("would be refused by the contract gate if a raw NULL reached it", () => {
		const parsed = designSaveSchema.safeParse({ ...validForm, services: [designOf(plainRow)] });
		expect(parsed.success).toBe(false);
	});

	it("keeps a set value and drops only the NULL ones", () => {
		expect(serviceContractFields({ ...unset, retries: 0, schedule: "@daily" })).toEqual({ retries: 0, schedule: "@daily" });
	});
});
