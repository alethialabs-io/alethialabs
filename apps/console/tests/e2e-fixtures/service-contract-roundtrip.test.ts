// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The offered service contract fields (#10808), end to end through the console's own code:
//
//   validate — the board's save schema (designSaveSchema, which MCP `apply_design_patch` and
//              `alethia project design apply` share) accepts a cron job with its schedule and retries,
//              and a deployment with split probes, a disruption budget and autoscale;
//   save     — the REAL component writer (writeComponents) inserts them into project_services;
//   read     — the inserted payload, as Postgres returns it (an unset column reads NULL), comes back
//              the way the design read returns it (NULL contract column → absent) and validates again;
//   snapshot — the REAL buildConfigSnapshot (via provisionProject) puts each on the runner's wire
//              under the Go json name (ProjectServiceConfig), with the value that was validated.
//
// The database half of "read" (columns, CHECKs, readEnvComponents) is
// tests/integration/service-contract-columns.test.ts, against real Postgres.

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
import { writeComponents } from "@/lib/projects/write-components";
import { designSaveSchema } from "@/lib/validations/project-form.schema";

/** The six offered fields, by their design key — which is also the Go json tag. */
const FIELDS = ["schedule", "retries", "readiness_probe", "liveness_probe", "disruption_budget", "autoscale"] as const;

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

/** Columns the design never carries: scope, status and the build's write-back. */
const BOOKKEEPING = new Set(["id", "project_id", "environment_id", "status", "status_message", "estimated_monthly_cost", "created_at", "updated_at", "resolved_image"]);

/** The exposure columns (#10685): raw here, mapped by the design read (designServiceExposure: NULL hostname left out). */
const EXPOSURE = new Set(["public", "hostname"]);

const image = { kind: "image" as const, image: "ghcr.io/acme/app:1.0.0" };
const probe = { type: "http" as const, path: "/ready", port: 8080, initial_delay_seconds: 5, period_seconds: 10, failure_threshold: 3 };
const services = [
	{
		name: "api",
		type: "deployment" as const,
		source: image,
		env: [],
		ports: [{ name: "http", container_port: 8080, protocol: "TCP" as const }],
		replicas: 2,
		readiness_probe: probe,
		liveness_probe: { type: "tcp" as const, port: 8080 },
		disruption_budget: { max_unavailable: 2 },
		autoscale: { min_replicas: 2, max_replicas: 6, cpu_target_percent: 70 },
	},
	{ name: "nightly", type: "cronjob" as const, source: image, env: [], ports: [], replicas: 1, schedule: "0 3 * * *", retries: 2 },
];

type Rows = unknown[];

/** A thenable drizzle-ish tx that records every `.values()` payload by table. */
function fakeTx(select: Map<unknown, Rows>, insert: Map<unknown, Rows>) {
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
			onConflictDoUpdate: () => c,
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
	return { tx, valuesSpy };
}

/** The recorded `.values()` payload for `table`, narrowed to an array of records. */
function payloadFor(valuesSpy: ReturnType<typeof fakeTx>["valuesSpy"], table: unknown): Array<Record<string, unknown>> {
	const payload = valuesSpy.mock.calls.find((c) => c[0] === table)?.[1];
	if (!Array.isArray(payload)) throw new Error("no array insert recorded for the table");
	return payload;
}

/** The snapshot's services, narrowed from the recorded DEPLOY job insert. */
function snapshotServices(valuesSpy: ReturnType<typeof fakeTx>["valuesSpy"]): Array<Record<string, unknown>> {
	const payload = valuesSpy.mock.calls.find((c) => c[0] === jobs)?.[1];
	if (typeof payload !== "object" || payload === null || !("config_snapshot" in payload)) throw new Error("no DEPLOY job insert");
	const snap = payload.config_snapshot;
	if (typeof snap !== "object" || snap === null || !("services" in snap) || !Array.isArray(snap.services)) {
		throw new Error("the snapshot has no services");
	}
	return snap.services;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorize).mockResolvedValue({ userId: "user-1", orgId: "org-1", credential: "session" } as never);
	vi.mocked(requireOwner).mockResolvedValue("user-1" as never);
	vi.mocked(assertUsageAllowed).mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe("the offered service contract fields round-trip (#10808)", () => {
	it("validate → save → read → snapshot keeps every value under its Go json name", async () => {
		// validate
		const parsed = designSaveSchema.safeParse({ ...validForm, services });
		expect(parsed.success, `${JSON.stringify(parsed.error?.issues)}`).toBe(true);
		if (!parsed.success) return;

		// save — the real writer
		const save = fakeTx(
			new Map(),
			new Map<unknown, Rows>([[projectServices, [{ id: "svc-api", name: "api" }, { id: "svc-nightly", name: "nightly" }]]]),
		);
		await writeComponents(save.tx as never, "p1", "env-1", parsed.data);
		const inserted = payloadFor(save.valuesSpy, projectServices);
		expect(inserted.map((r) => r.name)).toEqual(["api", "nightly"]);

		// read — as Postgres returns the rows: every contract column present, NULL where unset
		const nulls = Object.fromEntries(FIELDS.map((k) => [k, null]));
		const rows = inserted.map((r) => ({
			...nulls,
			build: null,
			resources: null,
			probe: null,
			resolved_image: null,
			cloud_identity_id: null,
			region: null,
			status: "PENDING",
			status_message: null,
			estimated_monthly_cost: null,
			created_at: "2027-01-01T00:00:00.000Z",
			updated_at: "2027-01-01T00:00:00.000Z",
			...r,
			id: `svc-${String(r.name)}`,
		}));
		// The design read drops the scope and bookkeeping columns and reads a NULL contract column as
		// absent (withServiceContractFields, unit-tested in tests/lib/projects/service-contract-columns.test.ts).
		// The rows here are untyped records, so the same rule is applied by key.
		const designAgain = rows.map((row) =>
			Object.fromEntries(
				Object.entries(row).filter(([key, value]) => !BOOKKEEPING.has(key) && !EXPOSURE.has(key) && !(value === null && FIELDS.some((f) => f === key))),
			),
		);
		const reparsed = designSaveSchema.safeParse({ ...validForm, services: designAgain });
		expect(reparsed.success, `${JSON.stringify(reparsed.error?.issues)}`).toBe(true);

		// snapshot — the real buildConfigSnapshot over the rows that were saved
		const run = fakeTx(
			new Map<unknown, Rows>([
				[projects, [{ id: "p1", user_id: "user-1", org_id: "org-1", cloud_identity_id: "ci-1", project_name: "rt", slug: "rt", region: "nbg1", iac_version: "1.0.0" }]],
				[projectEnvironments, [{ id: "env-1", name: "rt", stage: "development", status: "DRAFT", is_default: true, region: null }]],
				[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
				[projectCluster, [{ cluster_version: "", instance_types: [], node_min_size: 1, node_max_size: 1, node_desired_size: 1, cluster_admins: [], provider_config: {} }]],
				[projectServices, rows],
			]),
			new Map<unknown, Rows>([[jobs, [{ id: "job-1" }]]]),
		);
		vi.mocked(withActorScope).mockImplementation(((_o: string, cb: (tx: unknown) => unknown) => cb(run.tx)) as never);
		vi.mocked(withScope).mockImplementation(((_s: unknown, cb: (tx: unknown) => unknown) => cb(run.tx)) as never);
		vi.mocked(getServiceDb).mockReturnValue({} as never);
		await provisionProject("p1", "plan-1");
		const wire = new Map(snapshotServices(run.valuesSpy).map((s) => [s.name, s]));

		const expected: Record<string, Partial<Record<(typeof FIELDS)[number], unknown>>> = {
			api: {
				readiness_probe: probe,
				liveness_probe: { type: "tcp", port: 8080 },
				disruption_budget: { max_unavailable: 2 },
				autoscale: { min_replicas: 2, max_replicas: 6, cpu_target_percent: 70 },
			},
			nightly: { schedule: "0 3 * * *", retries: 2 },
		};
		for (const [name, fields] of Object.entries(expected)) {
			const svc = wire.get(name);
			expect(svc, `no ${name} on the wire`).toBeDefined();
			// Exactly the fields that were set, with their values; an unset one is absent, not null.
			const carried = Object.fromEntries(FIELDS.filter((key) => svc !== undefined && key in svc).map((key) => [key, svc?.[key]]));
			expect(carried, `${name}`).toEqual(fields);
		}
		expect(wire.get("nightly")?.type).toBe("cronjob");
	});
});
