// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the project CRUD/provision actions. We stub ONLY the seams:
// the PDP guard (authorize), the owner resolver (requireOwner), the usage gate, the scaler
// notifier, the authz hierarchy mirror, and a table-aware thenable drizzle chain wired through
// withActorScope. The pure helpers stay REAL — routing (slugify/pickFreeSlug + reserved slugs)
// and the cloud-provider converter (convertProjectConfig) — so the slug-collision logic and the
// provider-mapping warnings are genuinely exercised, not re-implemented here. Each test asserts
// the persisted .values()/.set() payloads, derived return shapes, and the branch outcomes.

import { listDeleteBlockers } from "@/lib/deletion/list";
import { claimPlacementNamespace } from "@/lib/projects/placement-namespace-claim";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => {
	const authorize = vi.fn();
	// `authorizeDeferred` answers what `authorize` answers (the same mocked outcome), but is its own
	// spy: create and delete record their allow AFTER the write (#6735), so the tests assert which.
	const authorizeDeferred = vi.fn((...args: Parameters<typeof authorize>) => authorize(...args));
	return { authorize, authorizeDeferred, authorizeRead: vi.fn(), currentActor: vi.fn() };
});
vi.mock("@/lib/authz/activity", () => ({
	recordAllowed: vi.fn(),
	recordActivity: vi.fn(),
	enforceDecision: vi.fn(),
}));
// The org binding reads the projects table on the service role; its own behaviour is integration-
// tested (tests/integration/console-project-bound.test.ts). Here it is a seam whose ORDER is asserted.
vi.mock("@/lib/promotions/org-binding", () => ({ assertProjectInActorOrg: vi.fn() }));
// The delete-blocker list (#6927) is its own unit (tests/lib/deletion/); a seam here.
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: vi.fn(async () => []) }));
vi.mock("@/lib/db", () => ({
	withActorScope: vi.fn(),
	withScope: vi.fn(),
	getServiceDb: vi.fn(),
}));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
// The namespace claim (#6551) is its own unit (lock + host/sibling namespace reads); a seam here,
// answering "free" unless a test says otherwise.
vi.mock("@/lib/projects/placement-namespace-claim", () => ({
	claimPlacementNamespace: vi.fn(async () => null),
}));
// The environments domain's canonical list read (#7895): `getEnvConsistency` reads its environments
// through it (lazily imported) instead of selecting them itself.
vi.mock("@/lib/rpc/procedures/environments", () => ({ projectEnvironmentsFor: vi.fn(async () => []) }));
// `readDuplicateTargets` lives with the other projects reads in lib/rpc/procedures/projects.ts
// (#6131); that module also serves the import flow, whose git-account and model readers are not
// this file's subject and would otherwise load Better Auth and the AI SDK here.
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: vi.fn() }));
vi.mock("@/lib/scanner/infer", () => ({ inferStack: vi.fn() }));
vi.mock("@/lib/auth/owner", () => ({ requireOwner: vi.fn() }));
// `UsageLimitError` stays REAL: `refusalAsValue` decides by `instanceof`, so a stand-in class would
// prove only that the test agrees with itself.
vi.mock("@/lib/billing/usage-guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/usage-guard")>()),
	assertUsageAllowed: vi.fn(),
}));
vi.mock("@/lib/authz/tuple-sync", () => ({ mirrorHierarchyEdge: vi.fn() }));
// The reviewed-plan READ is mocked (its rule is unit-tested in tests/lib/approvals/plan-binding.test.ts
// and run against real Postgres in tests/integration/plan-binding.test.ts); `configurationHashOf` and
// `PlanBindingError` stay REAL, so the stamped hash and the refusal type are the production ones.
vi.mock("@/lib/approvals/plan-binding", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/approvals/plan-binding")>();
	return {
		...actual,
		resolveReviewedPlan: vi.fn(async (_tx: unknown, target: { planJobId?: string | null }) => {
			if (!target.planJobId) throw new actual.PlanBindingError("plan_required", "A deploy applies a reviewed plan.");
			return { planJobId: target.planJobId, planSha256: "a".repeat(64) };
		}),
	};
});
// The queue gate stays REAL (every test here runs it), but is overridable per test: #10688 drives an
// approval refusal through the real action to prove a refused deploy records no "asked to deploy" row.
vi.mock("@/lib/approvals/gate", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/approvals/gate")>();
	return { ...actual, authorizeApply: vi.fn(actual.authorizeApply) };
});
// The live-tenant READ is mocked (its SQL is exercised against real Postgres in
// tests/integration/destroy-fabric-tenants.test.ts); the tree ordering and the refusal error stay
// REAL. Default: no tenants — every pre-#5249 destroy test is about an environment nobody shares.
vi.mock("@/lib/queries/destroy-tree", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/queries/destroy-tree")>();
	return { ...actual, readLiveFabricTenants: vi.fn(async () => []) };
});
// SPIED, not replaced. UNSUPPORTED_KINDS_BY_PROVIDER is EMPTY since #3228 — Hetzner was the last
// cloud refusing a kind, and nosql was its last entry — so `blocked.size > 0` is now false for
// every real provider and the fail-closed kind gate never executes in production. A gate with no
// live case is a gate nothing proves, and deleting its test would have retired the wiring silently.
// So the module stays REAL (importOriginal) and only the lookup is overridable, per test, which
// exercises the gate exactly as a future exclusion would.
vi.mock("@/lib/cloud-providers/unsupported-kinds", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/cloud-providers/unsupported-kinds")>();
	return { ...actual, unsupportedKindsFor: vi.fn(actual.unsupportedKindsFor) };
});

import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { configurationHashOf, PlanBindingError, resolveReviewedPlan } from "@/lib/approvals/plan-binding";
import { ProjectNameTakenError } from "@/lib/queries/projects";
import { projectEnvironmentsFor } from "@/lib/rpc/procedures/environments";
import { readDuplicateTargets } from "@/lib/rpc/procedures/projects";
import {
	type DestroyTreeSubject,
	FabricHasLiveTenantsError,
	readLiveFabricTenants,
} from "@/lib/queries/destroy-tree";
import {
	addEnvironment,
	buildProject,
	duplicateEnvironment,
	queueDriftDetection,
	tryDestroyProject,
	tryPlanProject,
	tryProvisionProject,
	tryQueueDriftDetection,
	createProject,
	deleteEnvironment,
	deleteProject,
	destroyProject,
	duplicateProjectForProvider,
	getProject,
	getEnvConsistency,
	getProjectAsFormData,
	getProjectEnvironments,
	getProjects,
	getProjectsList,
	planProject,
	reconcileEnvironmentComponents,
	provisionProject,
	setAutoHeal,
	tryCreateProject,
	tryDuplicateProjectForProvider,
	updateProjectDesign,
	updateProjectName,
} from "@/app/server/actions/projects";
import { consoleCreateKey, createRequestHash } from "@/lib/projects/request-hash";
import { webhookCaConsumersForTemplate } from "@/lib/addons/webhook-ca-consumers";
import { PROJECT_NAME_MAX_LENGTH } from "@/lib/validations/project-form.schema";
import { ActionRefusal } from "@/lib/actions/result";
import { requireOwner } from "@/lib/auth/owner";
import { ForbiddenError } from "@/lib/authz/types";
import { authorize, authorizeDeferred, authorizeRead, currentActor } from "@/lib/authz/guard";
import { recordAllowed } from "@/lib/authz/activity";
import { authorizeApply } from "@/lib/approvals/gate";
import { ApplyAuthorizationError } from "@/lib/approvals/refusal";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";
import { mirrorHierarchyEdge } from "@/lib/authz/tuple-sync";
import { assertUsageAllowed, UsageLimitError } from "@/lib/billing/usage-guard";
import { unsupportedKindsFor } from "@/lib/cloud-providers/unsupported-kinds";
import { CloudNotOfferedError, withHiddenClouds } from "@/lib/cloud-providers/availability";
import { hideCloudInCatalog } from "@/tests/support/hidden-provisionable-cloud";
import { CredentialKnobRefusedError } from "@/lib/cloud-providers/credential-knobs";
import { CloudIdentityRefusedError } from "@/lib/cloud-providers/design-identities";
import { getServiceDb, withActorScope, withScope } from "@/lib/db";
import {
	auditLog,
	cloudIdentities,
	jobs,
	projectCaches,
	projectCluster,
	projectContainerRegistries,
	projectDatabases,
	projectDns,
	projectEnvironments,
	projectFabrics,
	projectIacSources,
	projectNetwork,
	projectNosqlTables,
	projectQueues,
	projectRepositories,
	projectSecrets,
	projectServices,
	projectStorageBuckets,
	projectTopics,
	projects,
	resourceHierarchy,
	runners,
	serviceBindingInjections,
	serviceBindings,
} from "@/lib/db/schema";
import { notifyScaler } from "@/lib/scaler";
import type { ServiceBinding } from "@/types/jsonb.types";

/**
 * Convert the ServiceBinding[] these tests author into the service_bindings + injection child rows the
 * reader reconstructs from — bindings moved off the parent JSONB into those tables (#1426). Mirrors the
 * writer (`insertServiceBindings`); `ordinal` = array index on both levels. The mock tx ignores WHERE
 * clauses, so seeding these under [serviceBindings]/[serviceBindingInjections] drives the reconstruction.
 */
function bindingChildRows(serviceId: string, bindings: ServiceBinding[]) {
	const sbRows: Record<string, unknown>[] = [];
	const injRows: Record<string, unknown>[] = [];
	bindings.forEach((b, i) => {
		const id = `${serviceId}-b${i}`;
		sbRows.push({
			id,
			service_id: serviceId,
			chart_workload_id: null,
			target_kind: b.target.kind,
			target_name: b.target.name,
			target_address: b.target.address ?? null,
			output_endpoint: b.target.output_keys?.endpoint ?? null,
			output_port: b.target.output_keys?.port ?? null,
			output_credential_secret: b.target.output_keys?.credential_secret ?? null,
			ordinal: i,
		});
		b.inject.forEach((inj, j) =>
			injRows.push({ binding_id: id, env: inj.env, from_facet: inj.from, ordinal: j }),
		);
	});
	return { sbRows, injRows };
}

/**
 * Stubs getServiceDb so the defense-in-depth assigned-runner lookup
 * (assertRunnerInOrg → select org_id from runners) resolves to `runnerOrgId`.
 * Passing the caller's org (default "org-1") makes the runner in-org; a different
 * value simulates a cross-org assignment.
 */
function mockRunnerLookup(runnerOrgId: string | null = "org-1") {
	vi.mocked(getServiceDb).mockReturnValue({
		select: () => ({
			from: (t: unknown) => ({
				where: () => ({
					limit: () =>
						Promise.resolve(
							t === runners && runnerOrgId !== null
								? [{ org_id: runnerOrgId }]
								: [],
						),
				}),
			}),
		}),
	} as never);
}

type Rows = unknown[];
/** A function resolver receives the query's WHERE (when one was given), so a fixture that must
 *  answer differently per row asked for — the cascade's per-tenant snapshots — can. */
type RowsResolver = Rows | ((where?: unknown) => Rows);

/**
 * Builds a table-aware, thenable drizzle-ish tx and wires it through withActorScope.
 * Every builder returns the chain; awaiting a SELECT resolves to `cfg.select.get(table)`
 * and a returning INSERT to `cfg.insert.get(table)` (a function value is called fresh each
 * time, which lets a single table answer differently across sequential queries). Records the
 * `.values()` / `.set()` payloads keyed by their table plus insert/update/delete spies.
 */
function setupDb(cfg: {
	select?: Map<unknown, RowsResolver>;
	insert?: Map<unknown, RowsResolver>;
	/** Per-table result for `tx.update(...)`. A resolver that THROWS models a constraint violation
	 *  on the write — the only way to reach a catch branch that maps a driver error. */
	update?: Map<unknown, RowsResolver>;
	default?: Rows;
	/** Result of the env-status CAS RPC (set_env_status via tx.execute). true = env moved. */
	envCasUpdated?: boolean;
}) {
	const valuesSpy = vi.fn<(table: unknown, payload: unknown) => void>();
	const setSpy = vi.fn<(table: unknown, payload: unknown) => void>();
	const insertSpy = vi.fn<(table: unknown) => void>();
	const updateSpy = vi.fn<(table: unknown) => void>();
	const deleteSpy = vi.fn<(table: unknown) => void>();
	const executeSpy = vi.fn<(query: unknown) => void>();
	const envCasUpdated = cfg.envCasUpdated ?? true;
	const def = cfg.default ?? [];

	const resolve = (
		map: Map<unknown, RowsResolver> | undefined,
		table: unknown,
		where?: unknown,
	): Rows => {
		const v = map?.get(table);
		if (typeof v === "function") return v(where);
		// The design-identity check reads `cloud_identities` before a create or a design save. A test
		// that seeds no identity rows is about something else, so it gets a usable identity rather
		// than a refusal; a test about the identity seeds `[cloudIdentities]` itself.
		if (v === undefined && table === cloudIdentities && cfg.default === undefined) {
			return [{ id: "ci-1", provider: "aws" }];
		}
		return v ?? def;
	};

	function makeChain(
		op: "select" | "insert" | "update" | "delete",
		table?: unknown,
	) {
		let from = table;
		let whereArg: unknown;
		const c: Record<string, unknown> = {};
		Object.assign(c, {
			from: (t: unknown) => {
				from = t;
				return c;
			},
			leftJoin: () => c,
			innerJoin: () => c,
			where: (w: unknown) => {
				whereArg = w;
				return c;
			},
			limit: () => c,
			orderBy: () => c,
			onConflictDoNothing: () => c,
			onConflictDoUpdate: () => c,
			returning: () => c,
			values: (payload: unknown) => {
				valuesSpy(from, payload);
				return c;
			},
			set: (payload: unknown) => {
				setSpy(from, payload);
				return c;
			},
			then: (res: (v: Rows) => void) =>
				res(
					op === "insert"
						? resolve(cfg.insert, from)
						: op === "select"
							? resolve(cfg.select, from, whereArg)
							: op === "update"
								? resolve(cfg.update, from, whereArg)
								: def,
				),
		});
		return c;
	}

	const tx = {
		select: () => makeChain("select"),
		insert: (t: unknown) => {
			insertSpy(t);
			return makeChain("insert", t);
		},
		update: (t: unknown) => {
			updateSpy(t);
			return makeChain("update", t);
		},
		delete: (t: unknown) => {
			deleteSpy(t);
			return makeChain("delete", t);
		},
		// The enqueue paths route env→QUEUED through the set_env_status CAS (tx.execute).
		execute: (query: unknown) => {
			executeSpy(query);
			return Promise.resolve([{ updated: envCasUpdated }]);
		},
	};

	vi.mocked(withActorScope).mockImplementation(((
		_owner: string,
		cb: (tx: unknown) => unknown,
	) => cb(tx)) as never);
	// createProject scopes to the ACTIVE ORG via withScope({ownerId, orgId}); wire it the same way.
	vi.mocked(withScope).mockImplementation(((
		_scope: unknown,
		cb: (tx: unknown) => unknown,
	) => cb(tx)) as never);
	return { tx, valuesSpy, setSpy, insertSpy, updateSpy, deleteSpy, executeSpy };
}

/** Pulls the single `.values()` payload recorded against a given schema table. */
function valuesFor(
	spy: ReturnType<typeof vi.fn>,
	table: unknown,
): Record<string, unknown> {
	const call = spy.mock.calls.find((c) => c[0] === table);
	if (!call) throw new Error("no values() recorded for table");
	return call[1] as Record<string, unknown>;
}

function valueRowsFor(
	spy: ReturnType<typeof vi.fn>,
	table: unknown,
): Record<string, unknown>[] {
	const call = spy.mock.calls.find((c) => c[0] === table);
	if (!call) throw new Error("no values() recorded for table");
	const rows = call[1];
	if (!Array.isArray(rows))
		throw new Error("values() payload was not an array");
	return rows as Record<string, unknown>[];
}

/** A create screen attempt id. */
const ATTEMPT = "0f8fad5b-d9cb-469f-a165-70867728950e";

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorize).mockResolvedValue({
		userId: "user-1",
		orgId: "org-1",
		credential: "session",
	} as never);
	vi.mocked(authorizeRead).mockResolvedValue({
		userId: "user-1",
		orgId: "org-1",
		credential: "session",
	} as never);
	vi.mocked(assertProjectInActorOrg).mockResolvedValue(undefined);
	vi.mocked(currentActor).mockResolvedValue({
		userId: "user-1",
		orgId: "org-1",
		credential: "session",
	} as never);
	vi.mocked(requireOwner).mockResolvedValue("user-1" as never);
	vi.mocked(assertUsageAllowed).mockResolvedValue(undefined as never);
	// Default: any client-supplied assigned runner belongs to the caller's org.
	mockRunnerLookup("org-1");
});

// ============================================================
// createProject
// ============================================================

describe("createProject", () => {
	const baseInput = {
		project: {
			project_name: "My App",
			environment_stage: "production",
			region: "us-east-1",
			cloud_identity_id: "ci-1",
			iac_version: "1.9.5",
		},
		network: {
			provision_network: true,
			cidr_block: "10.0.0.0/16",
			single_nat_gateway: true,
		},
		cluster: {
			cluster_version: "1.31",
			instance_types: ["m5.large"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
			cluster_admins: [],
			provider_config: {},
		},
		dns: { enabled: false },
		repositories: { apps_destination_repo: "git@x" },
		databases: [{ name: "db1", engine: "postgres" }],
		secrets: [{ name: "s1" }],
	};

	it("derives a collision-free slug, seeds the default env + hierarchy edge, persists components, and audits", async () => {
		const { valuesSpy, insertSpy } = setupDb({
			// An existing project already owns the SLUG "my-app" — but is named something else, so
			// the create is a slug collision (de-duplicated to `my-app-2`) and NOT a name
			// collision (which #3145 now refuses outright). The row carries `project_name`
			// because insertProjectWithDefaultFabric selects it: a fixture missing a column the
			// query asks for is not a smaller version of the wire shape, it is a different one,
			// and the production code reading it crashed rather than being "leniently" typed.
			select: new Map([[projects, [{ slug: "my-app", project_name: "Some Other Project" }]]]),
			insert: new Map<unknown, RowsResolver>([
				[
					projects,
					[{ id: "p1", org_id: "org-1", slug: "my-app-2", user_id: "user-1", project_name: "My App" }],
				],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});

		const r = await createProject(baseInput as never);

		expect(authorizeDeferred).toHaveBeenCalledWith("create", { type: "project" });
		// #6735: recorded AFTER the insert, so the row carries the new project's id AND its name — the
		// "created a project" line used to be nameless even while the project existed.
		expect(recordAllowed).toHaveBeenCalledWith(
			expect.anything(),
			"create",
			{ type: "project", id: "p1" },
			{ resourceName: baseInput.project.project_name.trim() },
		);

		// pickFreeSlug bumped the collision to "my-app-2"; environment_stage is destructured OUT
		// of the projects row (it seeds the env, it is not a project column).
		const projVals = valuesFor(valuesSpy, projects);
		expect(projVals).toMatchObject({
			slug: "my-app-2",
			user_id: "user-1",
			// Stamped to the ACTIVE ORG (actor.orgId), not the creating user — the whole point of the
			// fix. Here orgId ("org-1") ≠ userId ("user-1"), the EE case where the old code mis-scoped
			// the project (org_id = user_id) and hid it from its own creator.
			org_id: "org-1",
			region: "us-east-1",
			cloud_identity_id: "ci-1",
			iac_version: "1.9.5",
		});
		expect(projVals).not.toHaveProperty("environment_stage");

		expect(valuesFor(valuesSpy, projectFabrics)).toEqual({
			project_id: "p1",
			user_id: "user-1",
			org_id: "org-1",
			name: "production",
			cloud_identity_id: "ci-1",
			region: "us-east-1",
			status: "DRAFT",
		});

		// default + preview environments are seeded with explicit placement.
		expect(valueRowsFor(valuesSpy, projectEnvironments)).toEqual([
			{
				project_id: "p1",
				user_id: "user-1",
				org_id: "org-1",
				name: "production",
				stage: "production",
				status: "DRAFT",
				is_default: true,
				region: "us-east-1",
				fabric_id: "fabric-1",
				placement_mode: "dedicated",
			},
			{
				project_id: "p1",
				user_id: "user-1",
				org_id: "org-1",
				name: "preview",
				stage: "development",
				status: "DRAFT",
				is_default: false,
				region: "us-east-1",
				fabric_id: "fabric-1",
				placement_mode: "namespace",
				namespace: "preview",
			},
		]);

		// authz hierarchy edge project → org (both the DB row and the FGA mirror). Parent is the ORG
		// (actor.orgId), so the org's grants flow down to the project — pointing it at the creating
		// user would strand the project under a phantom org.
		expect(valuesFor(valuesSpy, resourceHierarchy)).toEqual({
			child_type: "project",
			child_id: "p1",
			parent_type: "org",
			parent_id: "org-1",
		});
		expect(mirrorHierarchyEdge).toHaveBeenCalledWith(
			"project",
			"p1",
			"org",
			"org-1",
		);

		// singleton + collection components are scoped to the new project id
		expect(valuesFor(valuesSpy, projectNetwork)).toMatchObject({
			project_id: "p1",
			provision_network: true,
		});
		expect(valuesFor(valuesSpy, projectDatabases)).toEqual([
			{
				project_id: "p1",
				environment_id: "env-1",
				name: "db1",
				engine: "postgres",
			},
		]);
		expect(valuesFor(valuesSpy, projectSecrets)).toEqual([
			{ project_id: "p1", environment_id: "env-1", name: "s1" },
		]);

		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({
			project_id: "p1",
			user_id: "user-1",
			action: "CREATED",
			changes: { project_name: "My App", environment: "production" },
		});

		expect(insertSpy).toHaveBeenCalledWith(projects);
		expect(r).toEqual({
			project: {
				id: "p1",
				org_id: "org-1",
				slug: "my-app-2",
				user_id: "user-1",
				project_name: "My App",
			},
		});
	});

	it("skips reserved project-child slugs (settings → settings-2)", async () => {
		const { valuesSpy } = setupDb({
			select: new Map([[projects, []]]), // no existing projects, the reservation alone collides
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p2", org_id: "org-1" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});

		await createProject({
			...baseInput,
			project: { ...baseInput.project, project_name: "Settings" },
			databases: [],
			secrets: [],
		} as never);

		expect(valuesFor(valuesSpy, projects).slug).toBe("settings-2");
	});

	it("throws when the project insert returns nothing", async () => {
		setupDb({
			select: new Map([[projects, []]]),
			insert: new Map([[projects, []]]),
		});
		await expect(createProject(baseInput as never)).rejects.toThrow(
			/Failed to create project/,
		);
	});

	it("throws when the Fabric insert returns nothing", async () => {
		setupDb({
			select: new Map([[projects, []]]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1" }]],
				[projectFabrics, []],
			]),
		});
		await expect(createProject(baseInput as never)).rejects.toThrow(
			/Failed to create default Fabric/,
		);
	});

	it("throws when either required environment insert row is missing", async () => {
		setupDb({
			select: new Map([[projects, []]]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }]],
			]),
		});
		await expect(createProject(baseInput as never)).rejects.toThrow(
			/Failed to create project environments/,
		);
	});

	it("propagates the guard rejection without touching the db", async () => {
		vi.mocked(authorize).mockRejectedValueOnce(new Error("forbidden"));
		setupDb({});
		await expect(createProject(baseInput as never)).rejects.toThrow(
			/forbidden/,
		);
		expect(withActorScope).not.toHaveBeenCalled();
	});

	// ── #4644: the action parses its input, and does it AFTER the guard ──
	//
	// Before this, `createProject` re-parsed NOTHING. `projects.project_name` is an unbounded
	// `text()` column and the three `project_name` rules lived only in the Configure form, so the
	// action id was reachable with a name no schema had seen.

	it.each([
		["", "A project name is required"],
		["   ", "A project name is required"],
		["!!!", "Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address."],
		["支付", "Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address."],
		["a\u202Eb", "Remove the invisible or control characters from the name."],
		["x".repeat(101), "Project name must be 100 characters or fewer"],
	])(
		"refuses %j server-side with the sentence the form shows, writing nothing",
		async (project_name, message) => {
			const { insertSpy } = setupDb({});
			await expect(
				createProject({
					...baseInput,
					project: { ...baseInput.project, project_name },
				} as never),
			).rejects.toThrow(message);
			// The refusal is decided before any write — `withScope` runs the transaction body.
			expect(insertSpy).not.toHaveBeenCalled();
		},
	);

	// THE ORDERING IS THE SECURITY PROPERTY. `authorize` must answer first, or the action becomes an
	// input oracle: POST a name with no session and learn from the reply whether it is too long,
	// unslugifiable or empty. Asserted by giving it BOTH problems at once — a forbidden caller and a
	// name that breaks a rule — and requiring the GUARD's error, not the validator's.
	it("asks the guard BEFORE the validator, so a refused caller never gets the rule's answer", async () => {
		vi.mocked(authorize).mockRejectedValue(new Error("forbidden"));
		setupDb({});
		// ONE call, both assertions off the SAME error — `mockRejectedValueOnce` is spent by the
		// first invocation, so a second `createProject(...)` here would run under a RESOLVED guard
		// and reach the validator legitimately. That is the shape this test exists to detect, so it
		// must not be the shape the test itself has.
		const err = await createProject({
			...baseInput,
			project: { ...baseInput.project, project_name: "x".repeat(400) },
		} as never).catch((e: unknown) => e);
		if (!(err instanceof Error))
			throw new Error(`expected a rejection, got ${String(err)}`);
		expect(err.message).toMatch(/forbidden/);
		// Not merely "some error": the validator's sentence must be ABSENT. Flip the two lines in
		// `createProject` and this is the assertion that goes red.
		expect(err.message).not.toMatch(/characters or fewer/);
	});

	it("stores the name TRIMMED, so ' api' and 'api' cannot both exist under the case-insensitive index", async () => {
		const { valuesSpy } = setupDb({
			select: new Map([[projects, []]]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});
		await createProject({
			...baseInput,
			project: { ...baseInput.project, project_name: "  Padded  " },
			databases: [],
			secrets: [],
		} as never);
		expect(valuesFor(valuesSpy, projects).project_name).toBe("Padded");
		// The audit row records what was STORED, not what was typed.
		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({
			changes: { project_name: "Padded" },
		});
	});
});

// ============================================================
// tryCreateProject — #4644's user-facing half
// ============================================================
//
// A `throw` out of a `"use server"` export is redacted to a `digest` in a production build, so the
// sentence `createProject` writes never reaches the screen. This wrapper returns it instead.

describe("tryCreateProject", () => {
	const baseInput = {
		project: {
			project_name: "My App",
			environment_stage: "production",
			region: "us-east-1",
			cloud_identity_id: "ci-1",
			iac_version: "1.9.5",
		},
		network: { provision_network: true, cidr_block: "10.0.0.0/16" },
		cluster: {
			cluster_version: "1.31",
			instance_types: ["m5.large"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
			cluster_admins: [],
			provider_config: {},
		},
		dns: { enabled: false },
		repositories: { apps_destination_repo: "git@x" },
		databases: [],
		secrets: [],
	};

	it("returns the project on the happy path", async () => {
		setupDb({
			select: new Map([[projects, []]]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1", slug: "my-app" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});
		const res = await tryCreateProject(baseInput as never);
		expect(res).toEqual({
			ok: true,
			project: { id: "p1", org_id: "org-1", slug: "my-app" },
		});
	});

	it("RETURNS the name-rule refusal as a readable sentence instead of throwing", async () => {
		setupDb({});
		const res = await tryCreateProject({
			...baseInput,
			project: { ...baseInput.project, project_name: "x".repeat(101) },
		} as never);
		expect(res).toEqual({
			ok: false,
			error: "Project name must be 100 characters or fewer",
		});
	});

	// The defect #4644 names, end to end: the user typed a name a teammate already holds.
	it("RETURNS the duplicate-name refusal, naming the name", async () => {
		setupDb({
			select: new Map([
				[projects, [{ slug: "other", project_name: "My App" }]],
			]),
		});
		const res = await tryCreateProject(baseInput as never);
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("unreachable");
		expect(res.error).toMatch(/A project named "My App" already exists/);
		expect(res.error).toMatch(/without regard to case/);
	});

	// THE WRAPPER MUST NOT ASK ANYTHING BEFORE `createProject` DOES. A validation run here would sit
	// above `authorize` — this wrapper is its own POST-addressable action id — and answer a caller
	// who never cleared the guard. Same construction as the `createProject` ordering test: both
	// problems at once, and the GUARD must be the one that answers.
	it("makes no statement about the input before the guard has run", async () => {
		// `mockRejectedValue`, not `…Once`: the top-level `beforeEach` uses `vi.clearAllMocks()`,
		// which clears CALLS but not a queued one-shot. A wrapper that answers before the guard
		// never consumes a `…Once`, so it would leak a rejection into the NEXT test and report the
		// regression somewhere other than here. A persistent implementation is replaced by the next
		// `beforeEach`'s `mockResolvedValue`.
		vi.mocked(authorize).mockRejectedValue(new Error("forbidden"));
		setupDb({});
		await expect(
			tryCreateProject({
				...baseInput,
				project: { ...baseInput.project, project_name: "" },
			} as never),
		).rejects.toThrow(/forbidden/);
		// The guard was REACHED. Without this, a wrapper that pre-validated and returned
		// `{ ok: false }` would fail only on the `rejects` line, which reads as "it didn't throw"
		// rather than "it answered a caller who never cleared authz".
		expect(authorizeDeferred).toHaveBeenCalledWith("create", { type: "project" });
	});

	// A person who may not create projects is told so as a value with a code, not a digest: the
	// form shows it above its button. The sentence names neither the PDP's reason nor the resource.
	it("RETURNS a permission refusal with the forbidden code, after the guard ran", async () => {
		vi.mocked(authorize).mockRejectedValue(new ForbiddenError("create", { type: "project" }, "no_relation"));
		setupDb({});
		const res = await tryCreateProject(baseInput as never);
		expect(res).toEqual({
			ok: false,
			code: "forbidden",
			error: "You can't create projects in this organization. Ask an owner or an admin for access.",
		});
		expect(authorizeDeferred).toHaveBeenCalledWith("create", { type: "project" });
	});

	it("RETURNS a lapsed plan as the read_only code, whose fix is billing", async () => {
		vi.mocked(authorize).mockRejectedValue(
			new ForbiddenError("create", { type: "project" }, "plan_lapsed_read_only"),
		);
		setupDb({});
		const res = await tryCreateProject(baseInput as never);
		expect(res).toMatchObject({ ok: false, code: "read_only" });
	});

	// A limited credential is told which fix applies — a credential with the scope — not to ask an admin.
	it("RETURNS a token without the create scope as the scope code, naming the scope", async () => {
		vi.mocked(authorize).mockRejectedValue(
			new ForbiddenError("create", { type: "project" }, "insufficient_scope"),
		);
		setupDb({});
		const res = await tryCreateProject(baseInput as never);
		expect(res).toMatchObject({ ok: false, code: "scope" });
		expect(res.ok ? "" : res.error).toContain("design scope");
	});

	it("RETURNS a token limited to a project list as the scope code", async () => {
		vi.mocked(authorize).mockRejectedValue(
			new ForbiddenError("create", { type: "project" }, "project_not_permitted"),
		);
		setupDb({});
		const res = await tryCreateProject(baseInput as never);
		expect(res).toMatchObject({ ok: false, code: "scope" });
		expect(res.ok ? "" : res.error).toContain("limited to a list of projects");
	});

	// Only the create guard's refusal is advice. A ForbiddenError about anything else, raised further
	// down the create, is a defect and is not reworded as "ask an owner".
	it("RETHROWS a ForbiddenError that is not the create guard's", async () => {
		vi.mocked(authorize).mockRejectedValue(new ForbiddenError("edit", { type: "cloud_identity", id: "ci-1" }));
		setupDb({});
		await expect(tryCreateProject(baseInput as never)).rejects.toBeInstanceOf(ForbiddenError);
	});

	it("records the creator's credential, the surface and a sent key on the CREATED row", async () => {
		const { valuesSpy } = setupDb({
			select: new Map([[projects, []]]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1", slug: "my-app" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});
		// A value shaped like a stored digest is still only the caller's key: the server binds it to the
		// organization and the person and hashes the design itself, so it is never stored as sent.
		const sent = "a".repeat(64);
		await tryCreateProject(baseInput as never, { idempotencyKey: sent });
		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({
			action: "CREATED",
			changes: {
				credential: "session",
				surface: "console",
				idempotency_key: consoleCreateKey("org-1", "user-1", sent),
				request_sha256: createRequestHash(baseInput),
			},
		});
		expect(valuesFor(valuesSpy, projects)).toMatchObject({
			create_key_sha256: consoleCreateKey("org-1", "user-1", sent),
			create_request_sha256: createRequestHash(baseInput),
		});
	});

	// An ignored key would turn the caller's retry into a second create, answered "name taken".
	it.each([["empty", ""], ["over 200 characters", "k".repeat(201)]])(
		"REFUSES a key that is %s with key_invalid, writing nothing",
		async (_label, sent) => {
			const { valuesSpy } = setupDb({ select: new Map([[projects, []]]) });
			expect(await tryCreateProject(baseInput as never, { idempotencyKey: sent })).toEqual({
				ok: false,
				code: "key_invalid",
				error: "An idempotency key must be 1 to 200 characters.",
			});
			expect(valuesSpy).not.toHaveBeenCalled();
		},
	);

	// A caller the guard refuses learns nothing about its key: it gets the guard's refusal, not key_invalid.
	it("asks the guard before it answers anything about the key", async () => {
		vi.mocked(authorize).mockRejectedValue(new ForbiddenError("create", { type: "project" }));
		setupDb({});
		expect(await tryCreateProject(baseInput as never, { idempotencyKey: "" })).toMatchObject({
			ok: false,
			code: "forbidden",
		});
	});

	// The retry after a lost answer: the attempt already made a project, so the same project comes
	// back and nothing is written.
	it("answers a repeated attempt with the project it made, writing nothing", async () => {
		const made = { id: "p-made", org_id: "org-1", slug: "my-app" };
		const { valuesSpy } = setupDb({
			// The project that carries this attempt's key (lib/projects/create.ts reads it first).
			select: new Map<unknown, RowsResolver>([
				[projects, [{ project: made, requestSha256: createRequestHash(baseInput), envId: "env-1", stage: "production" }]],
			]),
		});
		const res = await tryCreateProject(baseInput as never, { idempotencyKey: ATTEMPT });
		expect(res).toEqual({ ok: true, project: made });
		expect(valuesSpy.mock.calls.some((c) => c[0] === projects || c[0] === auditLog)).toBe(false);
	});

	it("refuses the same attempt with different values, writing nothing", async () => {
		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ project: { id: "p-made" }, requestSha256: "c".repeat(64), envId: "env-1", stage: "production" }]],
			]),
		});
		const res = await tryCreateProject(baseInput as never, { idempotencyKey: ATTEMPT });
		expect(res).toMatchObject({ ok: false, code: "attempt_changed" });
		expect(valuesSpy.mock.calls.some((c) => c[0] === projects)).toBe(false);
	});

	// An unexpected failure is a DEFECT, not advice. Turning it into `{ ok: false, error }` would
	// render a stack-shaped sentence as though the user could act on it — worse than the digest.
	it("RETHROWS anything that is not a refusal", async () => {
		setupDb({
			select: new Map([[projects, []]]),
			insert: new Map([[projects, []]]), // insert returns nothing → "Failed to create project"
		});
		await expect(tryCreateProject(baseInput as never)).rejects.toThrow(
			/Failed to create project/,
		);
	});
});

// ============================================================
// getProjectsList
// ============================================================

describe("getProjectsList", () => {
	it("surfaces each project's default-env name/status, defaulting when the env join is null", async () => {
		setupDb({
			select: new Map([
				[
					projects,
					[
						{
							project: { id: "p1", project_name: "A" },
							env_name: "prod",
							env_status: "DEPLOYED",
						},
						{
							project: { id: "p2", project_name: "B" },
							env_name: null,
							env_status: null,
						},
					],
				],
			]),
		});

		const r = await getProjectsList();
		expect(authorize).toHaveBeenCalledWith("view", { type: "project" });
		expect(r.projects).toEqual([
			{
				id: "p1",
				project_name: "A",
				environment_stage: "prod",
				status: "DEPLOYED",
			},
			{
				id: "p2",
				project_name: "B",
				environment_stage: "development",
				status: "DRAFT",
			},
		]);
	});
});

// ============================================================
// getProject
// ============================================================

describe("getProject", () => {
	const fullSelect = () =>
		new Map<unknown, RowsResolver>([
			[
				projects,
				[
					{
						id: "p1",
						org_id: "org-1",
						cloud_identity_id: "ci-1",
						region: "us-east-1",
						iac_version: "1.9.5",
						project_name: "My App",
						slug: "my-app",
					},
				],
			],
			[
				projectNetwork,
				[{ provision_network: true, cidr_block: "10.0.0.0/16" }],
			],
			[
				projectCluster,
				[{ cluster_version: "1.31", instance_types: ["m5.large"] }],
			],
			[projectDns, [{ enabled: false }]],
			[projectRepositories, [{ apps_destination_repo: "git@x" }]],
			[projectDatabases, [{ name: "db1", engine: "postgres" }]],
			[
				projectSecrets,
				[{ name: "s1", generate: true, length: 32, special_chars: true }],
			],
			[
				projectEnvironments,
				[
					{
						id: "env-1",
						name: "production",
						stage: "production",
						status: "DEPLOYED",
						is_default: true,
					},
				],
			],
			[cloudIdentities, [{ provider: "gcp" }]],
		]);

	it("assembles the project + components and resolves the cloud provider from the identity", async () => {
		setupDb({ select: fullSelect() });
		const r = await getProject("p1");

		expect(authorize).toHaveBeenCalledWith("view", {
			type: "project",
			id: "p1",
		});
		expect(r.project.environment_stage).toBe("production");
		expect(r.project.status).toBe("DEPLOYED");
		expect(r.project.default_environment_id).toBe("env-1");
		expect(r.cloudProvider).toBe("gcp");
		expect(r.components.databases).toEqual([
			{ name: "db1", engine: "postgres" },
		]);
		expect(r.components.network).toMatchObject({ provision_network: true });
		expect(r.environments).toHaveLength(1);
	});

	it("calls notFound() when the project row is missing", async () => {
		setupDb({ select: new Map([[projects, []]]) });
		// A stale/deleted id on this render loader → Next notFound() (digest NEXT_HTTP_ERROR_FALLBACK),
		// not a captured Error.
		await expect(getProject("missing")).rejects.toThrow(
			/NEXT_HTTP_ERROR_FALLBACK/,
		);
	});

	it("defaults the cloud provider to aws when no identity is linked (no identity query)", async () => {
		const m = fullSelect();
		m.set(projects, [
			{
				id: "p1",
				org_id: "org-1",
				cloud_identity_id: null,
				region: "x",
				iac_version: "1",
			},
		]);
		m.set(cloudIdentities, () => {
			throw new Error("cloud identity must NOT be queried when none is linked");
		});
		setupDb({ select: m });
		const r = await getProject("p1");
		expect(r.cloudProvider).toBe("aws");
		expect(r.clusterCloudProvider).toBe("aws");
	});

	it("a cluster without its own identity is on the project's cloud, with no second lookup (#5361)", async () => {
		const m = fullSelect();
		let lookups = 0;
		m.set(cloudIdentities, () => {
			lookups++;
			return [{ provider: "aws" }];
		});
		setupDb({ select: m });
		const r = await getProject("p1");
		expect(r.clusterCloudProvider).toBe("aws");
		expect(lookups).toBe(1);
	});

	it("a cluster on its own gcp identity in an aws project resolves to gcp (#5361)", async () => {
		const m = fullSelect();
		m.set(projectCluster, [
			{ cluster_version: "1.31", instance_types: [], cloud_identity_id: "ci-gcp" },
		]);
		// The mock ignores WHERE: the first lookup is the project's identity, the second the cluster's.
		const seq: Rows[] = [[{ provider: "aws" }], [{ provider: "gcp" }]];
		let call = 0;
		m.set(cloudIdentities, () => seq[call++] ?? []);
		setupDb({ select: m });
		const r = await getProject("p1");
		expect(r.cloudProvider).toBe("aws");
		expect(r.clusterCloudProvider).toBe("gcp");
	});
});

// ============================================================
// getProjectAsFormData — W2 resolved_image strip (contract-lock #591)
// ============================================================

describe("getProjectAsFormData — resolved_image strip", () => {
	// getProjectAsFormData delegates to getProject for the component rows, then re-reads the
	// identity to resolve the provider — so the select map needs the project, its environment,
	// the identity, and the seeded service. Everything else defaults to [].
	const selectWithService = (serviceRow: Record<string, unknown>) =>
		new Map<unknown, RowsResolver>([
			[
				projects,
				[
					{
						id: "p1",
						org_id: "org-1",
						cloud_identity_id: "ci-1",
						region: "us-east-1",
						iac_version: "1.9.5",
						project_name: "My App",
						slug: "my-app",
					},
				],
			],
			[
				projectEnvironments,
				[
					{
						id: "env-1",
						name: "production",
						status: "DEPLOYED",
						is_default: true,
					},
				],
			],
			[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
			[projectServices, [serviceRow]],
		]);

	it("strips the build-output resolved_image from the design/form view, keeping the design fields", async () => {
		setupDb({
			select: selectWithService({
				name: "api",
				type: "deployment",
				source: {
					kind: "repo",
					repo_url: "https://github.com/acme/api",
					path: "apps/api",
				},
				build: { dockerfile: "apps/api/Dockerfile", context: "apps/api" },
				env: [],
				ports: [],
				replicas: 2,
				resources: null,
				probe: null,
				// The build write-back — provisioned state, must never surface as design input.
				resolved_image:
					"111122223333.dkr.ecr.us-east-1.amazonaws.com/acme-api@sha256:deadbeef",
			}),
		});

		const { formData } = await getProjectAsFormData("p1");

		expect(formData.services).toHaveLength(1);
		const svc = formData.services[0];
		// The digest is provisioned output, not user-editable design — it must not round-trip
		// into the form (otherwise the canvas would show a build artifact as configuration).
		expect(svc).not.toHaveProperty("resolved_image");
		// …but every real design field survives.
		expect(svc.name).toBe("api");
		expect(svc.type).toBe("deployment");
		expect(svc.source).toEqual({
			kind: "repo",
			repo_url: "https://github.com/acme/api",
			path: "apps/api",
		});
		expect(svc.build).toEqual({
			dockerfile: "apps/api/Dockerfile",
			context: "apps/api",
		});
		expect(svc.replicas).toBe(2);
	});

	it("round-trips a service's W3 bindings into the design/form view (bindings ARE design input)", async () => {
		// Unlike resolved_image (a build OUTPUT, stripped), bindings are the user's declared
		// service→infra edges — they must survive into the form so the canvas can re-render them.
		const bindings: ServiceBinding[] = [
			{
				target: { kind: "database", name: "orders-db" },
				inject: [
					{ env: "DATABASE_HOST", from: "endpoint" },
					{ env: "DATABASE_PASSWORD", from: "password" },
				],
			},
		];
		const { sbRows, injRows } = bindingChildRows("svc-api", bindings);
		const select = selectWithService({
			id: "svc-api",
			name: "api",
			type: "deployment",
			source: {
				kind: "repo",
				repo_url: "https://github.com/acme/api",
				path: ".",
			},
			env: [],
			ports: [],
			replicas: 2,
			resources: null,
			probe: null,
			resolved_image: null,
		});
		select.set(serviceBindings, sbRows);
		select.set(serviceBindingInjections, injRows);
		setupDb({ select });

		const { formData } = await getProjectAsFormData("p1");
		// Reconstructed from the child tables (JSONB dropped, #1426) — must round-trip byte-identically.
		expect(formData.services[0].bindings).toEqual(bindings);
	});
});

// ============================================================
// getProjectAsFormData — the secret store round-trips (#1412)
// ============================================================

describe("getProjectAsFormData — secrets provider round-trip", () => {
	// REGRESSION: this mapping used to emit only {name, generate, length, special_chars}, dropping
	// `provider` and `provider_config`. updateProjectDesign reconciles components delete-then-insert,
	// so the very next canvas deploy re-inserted every secret WITHOUT its store — the environment
	// silently fell back to the cluster's native secret manager and every binding to a Vault-backed
	// secret went unsatisfiable, with nothing reported. Same shape as the chart-repo wipe (#1301).
	it("carries provider + provider_config into the design/form view so a deploy can't wipe them", async () => {
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[
					projects,
					[
						{
							id: "p1",
							org_id: "org-1",
							cloud_identity_id: "ci-1",
							region: "us-east-1",
							iac_version: "1.9.5",
							project_name: "My App",
							slug: "my-app",
						},
					],
				],
				[
					projectEnvironments,
					[{ id: "env-1", name: "production", status: "DEPLOYED", is_default: true }],
				],
				[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
				[
					projectSecrets,
					[
						{
							name: "stripe-key",
							generate: false,
							length: 32,
							special_chars: true,
							provider: "vault",
							provider_config: { mount_path: "secret", kv_version: "2" },
						},
					],
				],
			]),
		});

		const { formData } = await getProjectAsFormData("p1");

		expect(formData.secrets).toHaveLength(1);
		expect(formData.secrets[0]).toEqual(
			expect.objectContaining({
				name: "stripe-key",
				provider: "vault",
				provider_config: { mount_path: "secret", kv_version: "2" },
			}),
		);
	});

	// A native secret has no provider at all; it must round-trip as absent rather than as a string,
	// since "" and "native" are both the cluster's own store and only NULL is the column's sentinel.
	it("leaves a native secret's provider undefined", async () => {
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[
					projects,
					[
						{
							id: "p1",
							org_id: "org-1",
							cloud_identity_id: "ci-1",
							region: "us-east-1",
							iac_version: "1.9.5",
							project_name: "My App",
							slug: "my-app",
						},
					],
				],
				[
					projectEnvironments,
					[{ id: "env-1", name: "production", status: "DEPLOYED", is_default: true }],
				],
				[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
				[
					projectSecrets,
					[{ name: "api-key", generate: true, length: 32, special_chars: true, provider: null }],
				],
			]),
		});

		const { formData } = await getProjectAsFormData("p1");
		expect(formData.secrets[0].provider).toBeUndefined();
	});
});


// ============================================================
// planProject / provisionProject (exercise buildConfigSnapshot)
// ============================================================

/** A select map sufficient for buildConfigSnapshot to succeed against a verified aws identity. */
function snapshotSelect(overrides?: Map<unknown, RowsResolver>) {
	const m = new Map<unknown, RowsResolver>([
		[
			projects,
			[
				{
					id: "p1",
					org_id: "org-1",
					cloud_identity_id: "ci-1",
					region: "us-east-1",
				},
			],
		],
		[
			projectEnvironments,
			[
				{
					id: "env-1",
					name: "production",
					stage: "production",
					status: "DRAFT",
					is_default: true,
					region: null,
					// A backfilled `dedicated` env owns its Fabric 1:1 (#836). BYO-IaC (#839) resolves
					// its source by this Fabric, so the default fixture carries it.
					fabric_id: "fab-1",
					placement_mode: "dedicated",
				},
			],
		],
		[projectFabrics, [{ id: "fab-1", project_id: "p1", name: "production" }]],
		[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
	]);
	if (overrides) for (const [k, v] of overrides) m.set(k, v);
	return m;
}

// #837: placement-aware dispatch — buildConfigSnapshot carries the Fabric + placement destination
// so the #838 provisioner can route (per-Fabric tofu state + ArgoCD Application destination).
describe("placement-aware dispatch (#837)", () => {
	it("a dedicated env carries its Fabric identity + a null namespace, keeping the state path byte-identical", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectEnvironments,
						[
							{
								id: "env-1",
								name: "production",
								stage: "production",
								status: "DRAFT",
								is_default: true,
								region: null,
								fabric_id: "fab-1",
								placement_mode: "dedicated",
								namespace: null,
							},
						],
					],
					[
						projectFabrics,
						[{ id: "fab-1", project_id: "p1", name: "production" }],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot).toMatchObject({
			fabric_id: "fab-1",
			// A backfilled dedicated env: fabric name == env name, so `fabric_name` (the per-Fabric
			// state key #838 re-keys onto) and `environment_stage` agree → state path is unchanged.
			fabric_name: "production",
			environment_stage: "production",
			placement_mode: "dedicated",
			namespace: null,
		});
		expect(snapshot).not.toHaveProperty("placement_host_namespaces");
	});

	it("a namespace-placed env routes onto its shared Fabric and derives the destination namespace from the env name", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectEnvironments,
						[
							{
								id: "env-9",
								name: "PR 123 Preview",
								stage: "development",
								status: "DRAFT",
								is_default: true,
								region: null,
								fabric_id: "fab-shared",
								placement_mode: "namespace",
								namespace: null,
							},
						],
					],
					[
						projectFabrics,
						[{ id: "fab-shared", project_id: "p1", name: "shared-dev" }],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot).toMatchObject({
			fabric_id: "fab-shared",
			// On a SHARED Fabric the tofu state keys on the Fabric, not the env → fabric_name != env name.
			fabric_name: "shared-dev",
			placement_mode: "namespace",
			// The ArgoCD destination namespace, derived as an RFC-1123 slug of the env name.
			namespace: "pr-123-preview",
			// #6551: the host's own namespaces, computed (here: none) — the runner refuses without it.
			placement_host_namespaces: [],
		});
	});

	it("an explicit env namespace overrides the derived one", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectEnvironments,
						[
							{
								id: "env-9",
								name: "staging",
								stage: "staging",
								status: "DRAFT",
								is_default: true,
								region: null,
								fabric_id: "fab-shared",
								placement_mode: "vcluster",
								namespace: "team-a",
							},
						],
					],
					[
						projectFabrics,
						[{ id: "fab-shared", project_id: "p1", name: "shared-dev" }],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot).toMatchObject({
			placement_mode: "vcluster",
			namespace: "team-a",
		});
		// #6551: only a `namespace` placement carries the host's namespaces.
		expect(snapshot).not.toHaveProperty("placement_host_namespaces");
	});

	it("falls back to the env identity when the Fabric link is not backfilled yet (back-compat)", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectEnvironments,
						[
							{
								id: "env-1",
								name: "production",
								stage: "production",
								status: "DRAFT",
								is_default: true,
								region: null,
								fabric_id: null,
								placement_mode: "dedicated",
								namespace: null,
							},
						],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot).toMatchObject({
			fabric_id: null,
			fabric_name: "production",
			namespace: null,
		});
	});
});

// #1810: the DNS singleton is hand-enumerated, and both canvas switches were missing from that
// list — so they were dropped before any provider was asked, on all five clouds. The switches are
// emitted ONLY when on, like network.subnet_ids, so an absent key means off and the byte-locked
// t2_config_snapshot fixtures stay green.
describe("buildConfigSnapshot — DNS switches (#1810)", () => {
	/** Run planProject against a single DNS row and return the frozen `dns` snapshot object. */
	async function dnsSnapshot(row: Record<string, unknown>) {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([[projectDns, [row]]]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await planProject("p1");
		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		return snapshot.dns as Record<string, unknown>;
	}

	it("carries managed_certificate and waf_enabled when the user turns them on", async () => {
		const dns = await dnsSnapshot({
			enabled: true,
			domain_name: "example.com",
			managed_certificate: true,
			waf_enabled: true,
		});
		expect(dns).toMatchObject({
			enabled: true,
			domain_name: "example.com",
			managed_certificate: true,
			waf_enabled: true,
		});
	});

	it("omits both keys entirely when they are off, so the snapshot bytes do not move", async () => {
		const dns = await dnsSnapshot({
			enabled: true,
			domain_name: "example.com",
			managed_certificate: false,
			waf_enabled: false,
		});
		expect(dns).not.toHaveProperty("managed_certificate");
		expect(dns).not.toHaveProperty("waf_enabled");
	});

	it("omits both keys when the columns are null (a row written before the switches existed)", async () => {
		const dns = await dnsSnapshot({
			enabled: true,
			domain_name: "example.com",
			managed_certificate: null,
			waf_enabled: null,
		});
		expect(dns).not.toHaveProperty("managed_certificate");
		expect(dns).not.toHaveProperty("waf_enabled");
	});

	it("carries each switch independently", async () => {
		const dns = await dnsSnapshot({
			enabled: true,
			domain_name: "example.com",
			managed_certificate: true,
			waf_enabled: false,
		});
		expect(dns).toMatchObject({ managed_certificate: true });
		expect(dns).not.toHaveProperty("waf_enabled");
	});
});

// #5267: node_size was dead config end to end — the canvas edited it, the card showed it, and the
// snapshot never carried it, so the Go resolver (resolve.go) never saw it. Emitted only when set,
// like the DNS switches above, so the byte-locked t2_config_snapshot fixtures do not move.
describe("buildConfigSnapshot — node_size (#5267)", () => {
	/** Run planProject against a single cluster row and return the frozen `cluster` snapshot. */
	async function clusterSnapshot(row: Record<string, unknown>) {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([[projectCluster, [row]]]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await planProject("p1");
		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		return snapshot.cluster as Record<string, unknown>;
	}

	it("carries node_size beside an empty instance_types, the shape Go resolves", async () => {
		const cluster = await clusterSnapshot({
			instance_types: [],
			node_size: { vcpu: 4, memory_gb: 16 },
		});
		expect(cluster.node_size).toEqual({ vcpu: 4, memory_gb: 16 });
		expect(cluster.instance_types).toEqual([]);
	});

	it("omits the key when the row has no size, so the snapshot bytes do not move", async () => {
		const cluster = await clusterSnapshot({
			instance_types: ["t3.large"],
			node_size: null,
		});
		expect(cluster).not.toHaveProperty("node_size");
		expect(cluster.instance_types).toEqual(["t3.large"]);
	});
});

describe("getProjectAsFormData — node_size round-trip (#5267)", () => {
	const clusterSelect = (clusterRow: Record<string, unknown>) =>
		new Map<unknown, RowsResolver>([
			[
				projects,
				[
					{
						id: "p1",
						org_id: "org-1",
						cloud_identity_id: "ci-1",
						region: "us-east-1",
						iac_version: "1.9.5",
						project_name: "My App",
						slug: "my-app",
					},
				],
			],
			[
				projectEnvironments,
				[{ id: "env-1", name: "production", status: "DEPLOYED", is_default: true }],
			],
			[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
			[projectCluster, [clusterRow]],
		]);

	// REGRESSION: the load dropped node_size, and updateProjectDesign reconciles delete-then-insert —
	// so the first canvas save after a reload re-inserted the cluster WITHOUT the size the user set.
	it("carries node_size so a canvas save cannot wipe it", async () => {
		setupDb({
			select: clusterSelect({
				cluster_version: "1.33",
				instance_types: [],
				node_size: { vcpu: 2, memory_gb: 8 },
			}),
		});
		const { formData } = await getProjectAsFormData("p1");
		expect(formData.cluster.node_size).toEqual({ vcpu: 2, memory_gb: 8 });
		expect(formData.cluster.instance_types).toEqual([]);
	});

	it("leaves node_size absent for a row that has none", async () => {
		setupDb({
			select: clusterSelect({ cluster_version: "1.33", instance_types: ["t3.large"], node_size: null }),
		});
		const { formData } = await getProjectAsFormData("p1");
		expect(formData.cluster.node_size).toBeUndefined();
	});
});

// #5266: the node pool's capacity type. Carried only when set — Go reads it omitempty and an absent
// key means the template default — and loaded back, because a canvas save is delete-then-insert and
// would otherwise drop the `spot` migration 0156 pinned onto running aws clusters.
describe("capacity_type carriage (#5266)", () => {
	/** Run planProject against a single cluster row and return the frozen `cluster` snapshot. */
	async function clusterSnapshot(row: Record<string, unknown>) {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(new Map<unknown, RowsResolver>([[projectCluster, [row]]])),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await planProject("p1");
		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<string, unknown>;
		return snapshot.cluster as Record<string, unknown>;
	}

	it("carries a set capacity type onto the snapshot", async () => {
		const cluster = await clusterSnapshot({ instance_types: ["m5a.4xlarge"], capacity_type: "spot" });
		expect(cluster.capacity_type).toBe("spot");
	});

	it("omits the key when unset, so the snapshot bytes do not move", async () => {
		const cluster = await clusterSnapshot({ instance_types: ["t3.large"], capacity_type: null });
		expect(cluster).not.toHaveProperty("capacity_type");
	});

	it("loads it back into the canvas form, so a save cannot wipe it", async () => {
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[
					projects,
					[
						{
							id: "p1",
							org_id: "org-1",
							cloud_identity_id: "ci-1",
							region: "us-east-1",
							iac_version: "1.9.5",
							project_name: "My App",
							slug: "my-app",
						},
					],
				],
				[projectEnvironments, [{ id: "env-1", name: "production", status: "DEPLOYED", is_default: true }]],
				[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
				[projectCluster, [{ cluster_version: "1.33", instance_types: ["m5a.4xlarge"], capacity_type: "spot" }]],
			]),
		});
		const { formData } = await getProjectAsFormData("p1");
		expect(formData.cluster.capacity_type).toBe("spot");
	});
});

// #2568: the cluster cloud's own DNS may refuse the TLD outright — hetzner answers a `.io` zone
// create with "unsupported tld" (422). #2570 added the gate; these are the two conditions it has
// to get right, neither of which had a test.
describe("buildConfigSnapshot - the hetzner TLD gate (#2568)", () => {
	/** snapshotSelect with a hetzner cloud identity and one DNS row. */
	function hetznerWithDns(row: Record<string, unknown>) {
		return snapshotSelect(
			new Map<unknown, RowsResolver>([
				[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
				[projectDns, [row]],
			]),
		);
	}

	it("refuses a .io zone hetzner would answer with a 422, and names the remedy", async () => {
		setupDb({
			select: hetznerWithDns({ enabled: true, domain_name: "app.example.io" }),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await expect(planProject("p1")).rejects.toThrow(/will not host a \.io zone/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	// MIRRORS THE EMITTER. `hcloud_zone.this` counts on `cloud_dns_enabled && dns_provider ==
	// "native"`, and the runner emits `cloud_dns_enabled = DNS.Enabled && DNS.ZoneID == ""`
	// (hetzner_provider.go:209). A project that BRINGS a zone id therefore creates no zone at all,
	// so the 422 is unreachable and refusing it would block a config that applies cleanly.
	it("allows the same domain when an existing zone id means no zone is ever created", async () => {
		const { valuesSpy } = setupDb({
			select: hetznerWithDns({
				enabled: true,
				domain_name: "app.example.io",
				zone_id: "zone-abc",
			}),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await planProject("p1");
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "PLAN" });
	});

	// A connected provider hosts the zone instead, so the cloud's own restriction never applies.
	it("allows it when a connected DNS provider hosts the zone", async () => {
		const { valuesSpy } = setupDb({
			select: hetznerWithDns({
				enabled: true,
				domain_name: "app.example.io",
				provider: "cloudflare",
			}),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await planProject("p1");
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "PLAN" });
	});

	// ONLY ON THE PATHS THAT CREATE. The `.io`-on-hetzner project that produced #2568 already
	// exists, half-applied — it is the reason the gate was written. Throwing on the shared
	// `buildConfigSnapshot` would leave its owner holding cloud resources they cannot tear down
	// from the console. Refusing to create MORE of a broken config is the point; refusing to
	// remove one is not.
	it("does NOT block the teardown of a project already broken this way", async () => {
		const { valuesSpy } = setupDb({
			select: hetznerWithDns({ enabled: true, domain_name: "app.example.io" }),
			insert: new Map([[jobs, [{ id: "job-9" }]]]),
		});
		await destroyProject("p1");
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "DESTROY" });
	});
});

describe("planProject", () => {
	it("freezes a config snapshot, queues a PLAN job, flips the env to QUEUED, and notifies the scaler", async () => {
		const { valuesSpy, executeSpy } = setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		const r = await planProject("p1", "runner-9");

		expect(authorize).toHaveBeenCalledWith("plan", {
			type: "project",
			id: "p1",
		});
		expect(assertUsageAllowed).toHaveBeenCalledWith("org-1");

		const jobVals = valuesFor(valuesSpy, jobs);
		expect(jobVals).toMatchObject({
			user_id: "user-1",
			project_id: "p1",
			environment_id: "env-1",
			cloud_identity_id: "ci-1",
			job_type: "PLAN",
			status: "QUEUED",
			assigned_runner_id: "runner-9",
		});
		// the snapshot carries the resolved provider + the env name as the frozen wire key
		expect(jobVals.config_snapshot).toMatchObject({
			provider: "aws",
			environment_stage: "production",
			region: "us-east-1",
		});
		// A fresh W3C traceparent is minted at enqueue (the correlation-trace root).
		expect(jobVals.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

		// The env→QUEUED write now routes through the set_env_status CAS (tx.execute).
		expect(executeSpy).toHaveBeenCalled();
		expect(notifyScaler).toHaveBeenCalledTimes(1);
		expect(r).toEqual({ jobId: "job-1" });
	});

	it("rejects (defense-in-depth) a client-supplied runner owned by another org", async () => {
		const { valuesSpy, insertSpy } = setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		mockRunnerLookup("org-OTHER"); // runner-9 belongs to a different org than actor (org-1)

		await expect(planProject("p1", "runner-9")).rejects.toThrow(/Forbidden/);
		// Fail closed BEFORE the job is inserted — no orphaned/unclaimable row.
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
		expect(() => valuesFor(valuesSpy, jobs)).toThrow();
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("rejects (defense-in-depth) a non-existent client-supplied runner id", async () => {
		setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		mockRunnerLookup(null); // no such runner → same rejection, no disclosure

		await expect(planProject("p1", "runner-nope")).rejects.toThrow(/Forbidden/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("emits storage_buckets and container_registries in the snapshot with resolved placement", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectStorageBuckets,
						[
							{
								name: "assets",
								versioning: true,
								encryption_enabled: true,
								public_access: false,
								cloud_identity_id: null,
								region: null,
							},
						],
					],
					[
						projectContainerRegistries,
						[
							{
								name: "apps",
								provider: null,
								cloud_identity_id: null,
								region: null,
							},
						],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		// Buckets ride the snapshot (they were previously never selected — the known gap).
		expect(snapshot.storage_buckets).toEqual([
			expect.objectContaining({
				name: "assets",
				versioning: true,
				cloud_provider: "aws",
				cloud_identity_id: "ci-1",
				region: "us-east-1",
			}),
		]);
		// Registries keep being emitted alongside.
		expect(snapshot.container_registries).toEqual([
			expect.objectContaining({
				name: "apps",
				cloud_provider: "aws",
				cloud_identity_id: "ci-1",
				region: "us-east-1",
			}),
		]);
	});

	it("keeps a service's resolved_image in the deploy snapshot (the runner substitutes it) — W2 #591", async () => {
		// The complement of the getProjectAsFormData strip: resolved_image is stripped from the
		// DESIGN view but MUST survive into the runner-facing snapshot, otherwise the manifest
		// renderer has no digest to substitute and falls back to `:latest` — the W2 regression.
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectServices,
						[
							{
								name: "api",
								type: "deployment",
								source: {
									kind: "repo",
									repo_url: "https://github.com/acme/api",
									path: ".",
								},
								build: { dockerfile: "Dockerfile", context: "." },
								env: [],
								ports: [],
								replicas: 2,
								resources: null,
								probe: null,
								cloud_identity_id: null,
								region: null,
								resolved_image:
									"111122223333.dkr.ecr.us-east-1.amazonaws.com/acme-api@sha256:deadbeef",
							},
						],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot.services).toEqual([
			expect.objectContaining({
				name: "api",
				cloud_provider: "aws",
				resolved_image:
					"111122223333.dkr.ecr.us-east-1.amazonaws.com/acme-api@sha256:deadbeef",
			}),
		]);
	});

	it("carries a service's W3 bindings into the deploy snapshot when the target exists — #615", async () => {
		const bindings: ServiceBinding[] = [
			{
				target: { kind: "database", name: "orders-db" },
				inject: [{ env: "DATABASE_HOST", from: "endpoint" }],
			},
		];
		const { sbRows, injRows } = bindingChildRows("svc-api", bindings);
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[projectDatabases, [{ name: "orders-db", engine: "postgres" }]],
					[
						projectServices,
						[
							{
								id: "svc-api",
								name: "api",
								type: "deployment",
								source: {
									kind: "repo",
									repo_url: "https://github.com/acme/api",
									path: ".",
								},
								env: [],
								ports: [],
								replicas: 2,
								cloud_identity_id: null,
								region: null,
							},
						],
					],
					[serviceBindings, sbRows],
					[serviceBindingInjections, injRows],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await planProject("p1");

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot.services).toEqual([
			expect.objectContaining({ name: "api", bindings }),
		]);
	});

	it("fails closed when a service binds to a resource that does not exist in the env — #615", async () => {
		// The fail-closed target gate: a dangling {kind,name} would reach the runner and fail to
		// resolve at deploy (no endpoint/secret to inject). Catch it at snapshot build, loudly.
		const bindings: ServiceBinding[] = [
			{
				target: { kind: "database", name: "ghost-db" },
				inject: [{ env: "DATABASE_HOST", from: "endpoint" }],
			},
		];
		const { sbRows, injRows } = bindingChildRows("svc-api", bindings);
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					// No projectDatabases seeded → the binding target "ghost-db" does not exist.
					[
						projectServices,
						[
							{
								id: "svc-api",
								name: "api",
								type: "deployment",
								source: {
									kind: "repo",
									repo_url: "https://github.com/acme/api",
									path: ".",
								},
								env: [],
								ports: [],
								replicas: 2,
								cloud_identity_id: null,
								region: null,
							},
						],
					],
					// The gate now reads bindings from the child table (JSONB dropped, #1426).
					[serviceBindings, sbRows],
					[serviceBindingInjections, injRows],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		await expect(planProject("p1")).rejects.toThrow(
			/binds to database "ghost-db", which does not exist/,
		);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("rejects (no job, no scaler) when the project has no linked cloud identity", async () => {
		setupDb({
			select: snapshotSelect(
				new Map([
					[
						projects,
						[
							{
								id: "p1",
								org_id: "org-1",
								cloud_identity_id: null,
								region: "x",
							},
						],
					],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(/No cloud account linked/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("rejects when the linked identity row is missing (unverified)", async () => {
		setupDb({ select: snapshotSelect(new Map([[cloudIdentities, []]])) });
		await expect(planProject("p1")).rejects.toThrow(/not verified/);
	});

	it("enforces the cross-cloud placement gate on a CORE resource", async () => {
		setupDb({
			select: snapshotSelect(
				new Map([
					[projectDatabases, [{ name: "db1", cloud_identity_id: "ci-OTHER" }]],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(
			/Cross-cloud database "db1"/,
		);
	});

	it("fails closed on a non-postgres database on hetzner (no silent chart drop)", async () => {
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[
						projectDatabases,
						[
							{
								name: "orders",
								engine_family: "mysql",
								cloud_identity_id: null,
							},
						],
					],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(
			/MySQL databases can't be provisioned on Hetzner/,
		);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	// ── Fail-closed keyless gate (#1510) ────────────────────────────────────
	// The canvas disables the IAM-auth toggle on these cells, but the canvas is not a boundary: the
	// CLI writes `iam_auth` on any cloud, an AI-composed graph can carry it, and legacy rows predate
	// the gate. Before this the database was simply handed a PASSWORD — no error, nothing in the UI,
	// and the operator's explicit "no password" silently reversed.
	it.each([
		["hetzner", "postgres", /CloudNativePG/],
		["alibaba", "postgres", /control plane/],
		["alibaba", "mysql", /control plane/],
	])(
		"fails closed on iam_auth for %s × %s (never a silent password)",
		async (provider, engine_family, reason) => {
			setupDb({
				select: snapshotSelect(
					new Map<unknown, RowsResolver>([
						[cloudIdentities, [{ id: "ci-1", provider }]],
						[
							projectDatabases,
							[
								{
									name: "orders",
									engine_family,
									iam_auth: true,
									cloud_identity_id: null,
								},
							],
						],
					]),
				),
			});
			await expect(planProject("p1")).rejects.toThrow(reason);
			await expect(planProject("p1")).rejects.toThrow(/Turn IAM authentication off/);
			expect(notifyScaler).not.toHaveBeenCalled();
		},
	);

	it("lets iam_auth through on a cell the renderer can build", async () => {
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projectDatabases,
						[
							{
								name: "orders",
								engine_family: "mysql",
								iam_auth: true,
								cloud_identity_id: null,
							},
						],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		// aws × mysql is live, so the gate must be silent — a gate that also blocks the cells it is
		// meant to permit is just the old bug wearing an error message.
		await expect(planProject("p1")).resolves.toEqual({ jobId: "job-1" });
	});

	it("queues a hetzner job when databases are postgres (or legacy NULL family)", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[
						projectDatabases,
						[
							{
								name: "pg",
								engine_family: "postgres",
								cloud_identity_id: null,
							},
							{ name: "legacy", engine_family: null, cloud_identity_id: null },
						],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		const r = await planProject("p1");
		expect(r).toEqual({ jobId: "job-1" });
		// Both databases ride the snapshot as in-cluster CNPG addons (operator + 2 clusters).
		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as {
			addons: { id: string }[];
		};
		const addonIds = snapshot.addons.map((a) => a.id);
		expect(addonIds).toEqual(
			expect.arrayContaining(["cnpg-operator", "db-pg", "db-legacy"]),
		);
	});

	it("rejects when network provisioning is off but no existing network is selected", async () => {
		setupDb({
			select: snapshotSelect(
				new Map([
					[projectNetwork, [{ provision_network: false, network_id: null }]],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(/no VPC selected/);
	});

	// ── Fail-closed unsupported-KIND gate (buildConfigSnapshot) ─────────────
	// A Hetzner topic is no longer refused: the kind maps to an in-cluster NATS release, so it
	// passes the unsupported-kind gate exactly as `queue` and `database` do.
	//
	// This asserts what it can and says so. The gate used to throw BEFORE the snapshot read any of
	// the other component tables, so this fixture never had to mock them; now that topic gets
	// through, the snapshot runs on and fails on a row the fixture does not provide. Rejecting for
	// SOME other reason is therefore expected here — what matters, and what would regress if the
	// kind were re-refused, is that it is no longer THIS reason. The fail-closed gate itself still
	// has direct coverage from the sibling below, which injects an exclusion — no cloud refuses any
	// kind today, so an injected one is the only way left to exercise the gate at all.
	it("no longer fails closed on a Hetzner topic — the kind is carried in-cluster by NATS", async () => {
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[projectTopics, [{ name: "events", cloud_identity_id: null }]],
				]),
			),
		});
		await expect(planProject("p1")).rejects.not.toThrow(
			/Component "events" \(topic\) can't be provisioned on Hetzner/,
		);
	});

	it("fails closed on a kind the target cloud cannot back", async () => {
		// The gate has NO live case any more: every cloud backs all 19 kinds (#3228). It is still
		// load-bearing — a cloud-switch or an AI-composed graph can put a hidden kind on the canvas
		// and the snapshot mapper would drop it silently, reporting SUCCESS without the component —
		// so the exclusion is injected rather than the test deleted.
		//
		// `Once`, so nothing leaks into the next test: the gate reads the lookup exactly once.
		vi.mocked(unsupportedKindsFor).mockReturnValueOnce(["nosql"]);
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[projectNosqlTables, [{ name: "sessions", cloud_identity_id: null }]],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(
			/Component "sessions" \(nosql\) can't be provisioned on Hetzner/,
		);
	});

	it("plans a Hetzner nosql table now that ScyllaDB carries it", async () => {
		// The other direction, and the one the test above used to stand in for. Without it, the
		// injected exclusion could pass while the REAL lookup still refused nosql on Hetzner and
		// nobody would know — the suite would be proving its own mock.
		expect(unsupportedKindsFor("hetzner")).not.toContain("nosql");
	});

	// #2431 turned this around: a Hetzner registry is DELIVERED as an in-cluster Harbor (a minted
	// pull robot plus a Talos containerd mirror), so the unsupported-kind gate must no longer fire
	// for it. The gate still fires for topic/nosql/secret — asserted above and below.
	//
	// This asserts the GATE, not a whole successful plan: the fixture is deliberately minimal
	// (identity + one registry) because it used to fail fast at the gate, and completing it into a
	// full project would be testing the planner rather than the thing that changed.
	it("no longer refuses a Hetzner container registry — it is delivered in-cluster", async () => {
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[
						projectContainerRegistries,
						[{ name: "apps", cloud_identity_id: null }],
					],
				]),
			),
		});
		await expect(planProject("p1")).rejects.not.toThrow(
			/Component "apps" \(registry\) can't be provisioned on Hetzner/,
		);
	});

	it("queues a Hetzner job when only supported kinds are present (cluster/network/db-pg/cache/queue/dns)", async () => {
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[
						projectNetwork,
						[{ provision_network: true, cloud_identity_id: null }],
					],
					[projectCluster, [{ cloud_identity_id: null }]],
					[projectDns, [{ enabled: true, domain_name: "example.com" }]],
					[
						projectDatabases,
						[
							{
								name: "pg",
								engine_family: "postgres",
								cloud_identity_id: null,
							},
						],
					],
					[projectCaches, [{ name: "cache", cloud_identity_id: null }]],
					[projectQueues, [{ name: "queue", cloud_identity_id: null }]],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		const r = await planProject("p1");
		expect(r).toEqual({ jobId: "job-1" });
	});

	// Hetzner has NO cloud secret store, so `secret` was gated shut here — the component would
	// otherwise be SILENTLY DROPPED while the deploy reported SUCCESS. #2432 delivers the kind
	// in-cluster instead, so the assertion INVERTS: the deploy must now be planned, and the snapshot
	// must actually carry the Vault that will hold the secret. A test that only checked the throw
	// was gone would pass just as well if the mapping had been forgotten entirely.
	it("plans a secret component on hetzner and carries the Vault that holds it", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, [{ id: "ci-1", provider: "hetzner" }]],
					[
						projectNetwork,
						[{ provision_network: true, cloud_identity_id: null }],
					],
					[projectCluster, [{ cloud_identity_id: null }]],
					[projectSecrets, [{ name: "api-key", cloud_identity_id: null }]],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		const r = await planProject("p1");
		expect(r).toEqual({ jobId: "job-1" });

		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		const addons = Array.isArray(snapshot.addons) ? snapshot.addons : [];
		const charts = addons.map((a) =>
			typeof a === "object" && a !== null && "chart" in a ? a.chart : undefined,
		);
		expect(charts).toContain("vault");
	});

	it("passes a managed cloud (aws) with topic/nosql/registry — supported there", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					// aws is the default identity in snapshotSelect
					[projectTopics, [{ name: "events", cloud_identity_id: null }]],
					[projectNosqlTables, [{ name: "sessions", cloud_identity_id: null }]],
					[
						projectContainerRegistries,
						[{ name: "apps", cloud_identity_id: null }],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		const r = await planProject("p1");
		expect(r).toEqual({ jobId: "job-1" });
		const snapshot = valuesFor(valuesSpy, jobs).config_snapshot as Record<
			string,
			unknown
		>;
		expect(snapshot.provider).toBe("aws");
	});

	it("targets an explicit environment, rejecting when it does not belong to the project", async () => {
		setupDb({ select: snapshotSelect(new Map([[projectEnvironments, []]])) });
		await expect(planProject("p1", null, "env-x")).rejects.toThrow(
			/Environment not found/,
		);
	});

	it("rejects when the project has no default environment", async () => {
		setupDb({ select: snapshotSelect(new Map([[projectEnvironments, []]])) });
		await expect(planProject("p1")).rejects.toThrow(/no default environment/);
	});
});

// ============================================================
// BYO IaC (E3) — snapshot branch + queue gating
// ============================================================

describe("planProject — BYO IaC source", () => {
	const OLD_FLAG = process.env.ALETHIA_BYO_IAC_ENABLED;
	const scannedIacRow = {
		id: "iac-1",
		project_id: "p1",
		environment_id: "env-1",
		repo_url: "https://github.com/acme/infra.git",
		ref: "main",
		path: "stacks/prod",
		commit_sha: "deadbeef",
		var_values: { env: "prod" },
		enabled: true,
		scan_status: "done",
	};

	beforeEach(() => {
		process.env.ALETHIA_BYO_IAC_ENABLED = "true";
	});
	afterEach(() => {
		if (OLD_FLAG === undefined) delete process.env.ALETHIA_BYO_IAC_ENABLED;
		else process.env.ALETHIA_BYO_IAC_ENABLED = OLD_FLAG;
	});

	it("snapshots iac_source with the pinned sha and SKIPS the template-model gates", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[projectIacSources, [scannedIacRow]],
					// Both template gates would throw for a template env — they must be skipped:
					// a cross-cloud CORE resource + provisioning off with no network selected.
					[projectDatabases, [{ name: "db1", cloud_identity_id: "ci-OTHER" }]],
					[projectNetwork, [{ provision_network: false, network_id: null }]],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});

		const r = await planProject("p1");
		expect(r).toEqual({ jobId: "job-1" });
		const jobVals = valuesFor(valuesSpy, jobs);
		expect(jobVals.config_snapshot).toMatchObject({
			iac_source: {
				repo_url: "https://github.com/acme/infra.git",
				ref: "main",
				path: "stacks/prod",
				commit_sha: "deadbeef",
				var_values: { env: "prod" },
			},
		});
	});

	it("rejects queueing while the source is unscanned (no pinned commit)", async () => {
		setupDb({
			select: snapshotSelect(
				new Map([
					[
						projectIacSources,
						[{ ...scannedIacRow, commit_sha: null, scan_status: "unscanned" }],
					],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(/hasn't passed a scan/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("rejects a scanned-but-unpinned source (defense in depth)", async () => {
		setupDb({
			select: snapshotSelect(
				new Map([
					[projectIacSources, [{ ...scannedIacRow, commit_sha: null }]],
				]),
			),
		});
		await expect(planProject("p1")).rejects.toThrow(/hasn't passed a scan/);
	});

	it("rejects when the flag is off but a row exists (defense in depth)", async () => {
		delete process.env.ALETHIA_BYO_IAC_ENABLED;
		setupDb({
			select: snapshotSelect(new Map([[projectIacSources, [scannedIacRow]]])),
		});
		await expect(planProject("p1")).rejects.toThrow(/disabled/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});
});

// #5445 — the console's job buttons call the `try*` wrappers, which RETURN a refusal the user can act
// on. The gates below are the ones the issue's review listed (projects.ts 1066/1078/1297/1336/1418/
// 1600) plus the typed refusals that share their path. On the old code `tryPlanProject` did not exist
// and the console called `planProject`, which REJECTED with each of these — a digest in production.
describe("try* job actions — a refusal is a value", () => {
	/** The no-linked-cloud-account project, the commonest refusal a first deploy meets. */
	const noCloudAccount = () =>
		snapshotSelect(
			new Map([
				[
					projects,
					[{ id: "p1", org_id: "org-1", cloud_identity_id: null, region: "x" }],
				],
			]),
		);

	it("returns the no-cloud-account gate's sentence from plan, deploy, destroy and drift", async () => {
		for (const run of [
			() => tryPlanProject("p1"),
			() => tryProvisionProject("p1"),
			() => tryDestroyProject("p1"),
			() => tryQueueDriftDetection("p1"),
		]) {
			setupDb({ select: noCloudAccount() });
			await expect(run()).resolves.toEqual({
				ok: false,
				error: "No cloud account linked to this project. Go to Connectors to connect.",
			});
		}
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("returns the unverified-identity gate's sentence", async () => {
		setupDb({ select: snapshotSelect(new Map([[cloudIdentities, []]])) });
		await expect(tryPlanProject("p1")).resolves.toEqual({
			ok: false,
			error: "Cloud account is not verified. Go to Connectors to verify.",
		});
	});

	it("returns the in-flight conflict (the env refused its CAS) instead of throwing it", async () => {
		setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
			envCasUpdated: false,
		});
		await expect(tryPlanProject("p1")).resolves.toEqual({
			ok: false,
			error: expect.stringMatching(/a job may already be in progress/),
		});
	});

	it("returns a usage-cap refusal, which names the way out", async () => {
		vi.mocked(assertUsageAllowed).mockRejectedValueOnce(
			new UsageLimitError("Free plan limit reached — upgrade to keep deploying.", true),
		);
		setupDb({ select: snapshotSelect() });
		await expect(tryProvisionProject("p1")).resolves.toEqual({
			ok: false,
			error: "Free plan limit reached — upgrade to keep deploying.",
		});
	});

	it("passes a queued job through, with ok: true beside the action's own fields", async () => {
		setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await expect(tryPlanProject("p1", "runner-9")).resolves.toEqual({
			ok: true,
			jobId: "job-1",
		});
	});

	it("still THROWS a failure the user cannot act on — an unknown environment id is not advice", async () => {
		setupDb({
			select: snapshotSelect(new Map([[projectEnvironments, []]])),
		});
		await expect(tryPlanProject("p1", null, "env-gone")).rejects.toThrow(
			/Environment not found for this project/,
		);
	});

	it("leaves planProject itself THROWING, which is what POST /api/jobs relies on", async () => {
		setupDb({ select: noCloudAccount() });
		await expect(planProject("p1")).rejects.toThrow(/No cloud account linked/);
	});
});

describe("provisionProject", () => {
	it("queues a DEPLOY job chained to a plan, audits PROVISIONED, and notifies the scaler", async () => {
		const { valuesSpy, executeSpy } = setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-7" }]]]),
		});

		const r = await provisionProject("p1", "plan-3", "runner-2");

		expect(authorize).toHaveBeenCalledWith("deploy", {
			type: "project",
			id: "p1",
		});
		const jobVals = valuesFor(valuesSpy, jobs);
		expect(jobVals).toMatchObject({
			job_type: "DEPLOY",
			plan_job_id: "plan-3",
			plan_sha256: "a".repeat(64),
			assigned_runner_id: "runner-2",
			environment_id: "env-1",
			status: "QUEUED",
		});
		// The DEPLOY carries the hash of the snapshot it applies, the value the plan was checked against.
		expect(resolveReviewedPlan).toHaveBeenCalledWith(expect.anything(), {
			projectId: "p1",
			environmentId: "env-1",
			planJobId: "plan-3",
			configurationHash: configurationHashOf(jobVals.config_snapshot),
		});
		expect(jobVals.configuration_hash).toBe(configurationHashOf(jobVals.config_snapshot));
		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({
			project_id: "p1",
			user_id: "user-1",
			action: "PROVISIONED",
			changes: { job_id: "job-7", environment_id: "env-1" },
		});
		// The env→QUEUED write now routes through the set_env_status CAS (tx.execute).
		expect(executeSpy).toHaveBeenCalled();
		expect(notifyScaler).toHaveBeenCalledTimes(1);
		expect(r).toEqual({ jobId: "job-7" });
	});

	it("refuses a deploy that names no plan, before anything is inserted (decision M23)", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-8" }]]]),
		});

		await expect(provisionProject("p1")).rejects.toBeInstanceOf(PlanBindingError);
		expect(() => valuesFor(valuesSpy, jobs)).toThrow(/no values/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});
});

describe("planProject — configuration hash", () => {
	it("stamps the hash of the snapshot it plans from, the value a deploy of this plan is checked against", async () => {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(),
			insert: new Map([[jobs, [{ id: "job-9" }]]]),
		});

		await planProject("p1");

		const jobVals = valuesFor(valuesSpy, jobs);
		expect(jobVals).toMatchObject({ job_type: "PLAN" });
		expect(jobVals.configuration_hash).toBe(configurationHashOf(jobVals.config_snapshot));
	});
});

describe("destroyProject — BYO IaC source", () => {
	const OLD_FLAG = process.env.ALETHIA_BYO_IAC_ENABLED;
	// A source that DEPLOYED successfully (deployed_commit_sha set), then had a later re-scan FAIL
	// (commit_sha cleared, scan_status back off "done"). It must still be destroyable.
	const deployedIacRow = {
		id: "iac-1",
		project_id: "p1",
		environment_id: "env-1",
		repo_url: "https://github.com/acme/infra.git",
		ref: "main",
		path: "stacks/prod",
		commit_sha: null,
		deployed_commit_sha: "cafed00d",
		var_values: { env: "prod" },
		enabled: true,
		scan_status: "failed",
	};

	beforeEach(() => {
		process.env.ALETHIA_BYO_IAC_ENABLED = "true";
	});
	afterEach(() => {
		if (OLD_FLAG === undefined) delete process.env.ALETHIA_BYO_IAC_ENABLED;
		else process.env.ALETHIA_BYO_IAC_ENABLED = OLD_FLAG;
	});

	it("allows DESTROY after a deploy even when a later re-scan failed — snapshot pins deployed_commit_sha", async () => {
		const { valuesSpy, executeSpy } = setupDb({
			select: snapshotSelect(new Map([[projectIacSources, [deployedIacRow]]])),
			insert: new Map([[jobs, [{ id: "job-9" }]]]),
		});

		const r = await destroyProject("p1");
		expect(r).toEqual({
			jobId: "job-9",
			jobs: [{ jobId: "job-9", environmentId: "env-1", name: "production" }],
		});
		const jobVals = valuesFor(valuesSpy, jobs);
		expect(jobVals).toMatchObject({ job_type: "DESTROY", status: "QUEUED" });
		// Destroy tears down the module that CREATED the state, not the failed fresh scan.
		expect(jobVals.config_snapshot).toMatchObject({
			iac_source: { commit_sha: "cafed00d" },
		});
		// The env→QUEUED write now routes through the set_env_status CAS (tx.execute).
		expect(executeSpy).toHaveBeenCalled();
		expect(notifyScaler).toHaveBeenCalledTimes(1);
	});

	it("rejects DESTROY when the source was never deployed (no deployed_commit_sha)", async () => {
		setupDb({
			select: snapshotSelect(
				new Map([
					[
						projectIacSources,
						[
							{
								...deployedIacRow,
								deployed_commit_sha: null,
								scan_status: "unscanned",
							},
						],
					],
				]),
			),
		});
		await expect(destroyProject("p1")).rejects.toThrow(/no deployed IaC state/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});
});

// ============================================================
// destroyProject — environments placed on the target's Fabric (#5249)
// ============================================================

describe("destroyProject — a Fabric owner with live tenants (#5249)", () => {
	// prod is `dedicated` and owns fab-1; dev-1 (namespace) and staging (vcluster) are placed on it.
	const envRow = (
		id: string,
		name: string,
		placement: "dedicated" | "namespace" | "vcluster",
		status: string,
	) => ({
		id,
		project_id: "p1",
		name,
		stage: "production",
		status,
		is_default: id === "env-prod",
		region: null,
		fabric_id: "fab-1",
		placement_mode: placement,
		namespace: placement === "dedicated" ? null : name,
	});
	const prod = envRow("env-prod", "prod", "dedicated", "ACTIVE");
	const dev1 = envRow("env-dev1", "dev-1", "namespace", "ACTIVE");
	const staging = envRow("env-staging", "staging", "vcluster", "FAILED");
	const ENVS = [prod, dev1, staging];

	const subject = (r: ReturnType<typeof envRow>): DestroyTreeSubject => ({
		id: r.id,
		name: r.name,
		project_id: r.project_id,
		fabric_id: r.fabric_id,
		placement_mode: r.placement_mode,
		status: r.status as DestroyTreeSubject["status"],
	});

	/**
	 * projectEnvironments answers by the id the query ASKED for (the mock ignores WHERE otherwise), so
	 * each per-tenant snapshot really resolves that tenant — falling back to the default env (prod)
	 * for the "no id given" lookup.
	 */
	const envsByWhere = (where?: unknown): unknown[] => {
		const params =
			where instanceof SQL ? new PgDialect().sqlToQuery(where).params : [];
		const hit = ENVS.find((e) => params.includes(e.id));
		return [hit ?? prod];
	};

	/** A select map for a destroy of the prod tree; jobs ids come out in insert order. */
	function setupTree() {
		let n = 0;
		return setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([[projectEnvironments, envsByWhere]]),
			),
			insert: new Map<unknown, RowsResolver>([
				[jobs, () => [{ id: `job-${++n}` }]],
			]),
		});
	}

	afterEach(() => {
		vi.mocked(readLiveFabricTenants).mockImplementation(async () => []);
	});

	// ── THE DEFECT ──────────────────────────────────────────────────────────────────────────────────
	it("REFUSES to destroy a dedicated env whose Fabric still hosts live tenants, naming each one", async () => {
		vi.mocked(readLiveFabricTenants).mockImplementation(async () => [
			subject(dev1),
			subject(staging),
		]);
		const { insertSpy, executeSpy } = setupTree();

		const err = await destroyProject("p1", "env-prod").then(
			() => null,
			(e: unknown) => e,
		);

		expect(err).toBeInstanceOf(FabricHasLiveTenantsError);
		const msg = err instanceof Error ? err.message : "";
		expect(msg).toContain('"prod"');
		expect(msg).toContain("dev-1 (namespace, ACTIVE)");
		expect(msg).toContain("staging (vcluster, FAILED)");
		expect(msg).toMatch(/destroy them first/i);
		expect(msg).toMatch(/cascade/);
		// Nothing was queued, no env moved, nothing audited, nobody woken.
		expect(insertSpy).not.toHaveBeenCalled();
		expect(executeSpy).not.toHaveBeenCalled();
		expect(notifyScaler).not.toHaveBeenCalled();
		// The tenants were asked about the env that is actually being destroyed.
		expect(vi.mocked(readLiveFabricTenants).mock.calls[0]?.[1]).toMatchObject({
			id: "env-prod",
			placement_mode: "dedicated",
			fabric_id: "fab-1",
		});
	});

	it("ALLOWS the destroy when no tenant is live — DRAFT and DESTROYED tenants are not read as live", async () => {
		// readLiveFabricTenants is what excludes DRAFT/DESTROYED (pinned against real Postgres in the
		// integration suite); here it answers "none", and the plain single-job path runs.
		const { valuesSpy } = setupTree();
		const r = await destroyProject("p1", "env-prod");
		expect(r).toEqual({
			jobId: "job-1",
			jobs: [{ jobId: "job-1", environmentId: "env-prod", name: "prod" }],
		});
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({
			job_type: "DESTROY",
			environment_id: "env-prod",
		});
	});

	it("never blocks a NON-dedicated target — the real read answers no tenants for a namespace env", async () => {
		const actual = await vi.importActual<typeof import("@/lib/queries/destroy-tree")>(
			"@/lib/queries/destroy-tree",
		);
		// Use the REAL read: for a namespace/vcluster target it must return [] without even querying,
		// however many environments share the Fabric.
		vi.mocked(readLiveFabricTenants).mockImplementation(actual.readLiveFabricTenants);
		const { valuesSpy } = setupTree();
		const r = await destroyProject("p1", "env-dev1");
		expect(r.jobs).toEqual([{ jobId: "job-1", environmentId: "env-dev1", name: "dev-1" }]);
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ environment_id: "env-dev1" });
	});

	// ── CASCADE ─────────────────────────────────────────────────────────────────────────────────────
	it("with cascade, queues N+1 DESTROY jobs in ONE transaction — tenants first, owner last — each audited", async () => {
		vi.mocked(readLiveFabricTenants).mockImplementation(async () => [
			subject(staging),
			subject(dev1),
		]);
		const { tx, valuesSpy, executeSpy } = setupTree();
		// Record WHICH withScope call each write lands in, to prove the tree is one transaction.
		const writeScopes: number[] = [];
		let scopeN = 0;
		vi.mocked(withScope).mockImplementation(((
			_scope: unknown,
			cb: (t: unknown) => unknown,
		) => {
			const mine = ++scopeN;
			return cb({
				...tx,
				insert: (t: unknown) => {
					writeScopes.push(mine);
					return tx.insert(t);
				},
				execute: (q: unknown) => {
					writeScopes.push(mine);
					return tx.execute(q);
				},
			});
		}) as never);

		const r = await destroyProject("p1", "env-prod", null, { cascade: true });

		// The owner is the RETURNED job (what a pre-cascade caller waits on), and last in the tree.
		expect(r.jobId).toBe("job-3");
		expect(r.jobs).toEqual([
			{ jobId: "job-1", environmentId: "env-staging", name: "staging" },
			{ jobId: "job-2", environmentId: "env-dev1", name: "dev-1" },
			{ jobId: "job-3", environmentId: "env-prod", name: "prod" },
		]);

		const jobRows = valuesSpy.mock.calls
			.filter((c) => c[0] === jobs)
			.map((c) => c[1] as Record<string, unknown>);
		expect(jobRows.map((j) => j.environment_id)).toEqual([
			"env-staging",
			"env-dev1",
			"env-prod",
		]);
		for (const j of jobRows) expect(j).toMatchObject({ job_type: "DESTROY", status: "QUEUED" });

		// Every queued env moved through the CAS, and every job has an audit row naming the cascade.
		expect(executeSpy).toHaveBeenCalledTimes(3);
		const audits = valuesSpy.mock.calls
			.filter((c) => c[0] === auditLog)
			.map((c) => c[1] as Record<string, unknown>);
		expect(audits).toHaveLength(3);
		for (const a of audits) {
			expect(a).toMatchObject({
				action: "DESTROYED",
				changes: {
					cascade_of: "env-prod",
					cascade_tenants: ["env-staging", "env-dev1"],
				},
			});
		}
		// ONE transaction: all 3 jobs, 3 CAS moves and 3 audit rows were written inside the same
		// withScope call. And ONE scaler wake.
		expect(writeScopes).toHaveLength(9);
		expect(new Set(writeScopes).size).toBe(1);
		expect(notifyScaler).toHaveBeenCalledTimes(1);
	});

	it("with cascade, rolls the WHOLE tree back when one env refuses its CAS — never half a cascade", async () => {
		vi.mocked(readLiveFabricTenants).mockImplementation(async () => [subject(dev1)]);
		let n = 0;
		setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([[projectEnvironments, envsByWhere]]),
			),
			insert: new Map<unknown, RowsResolver>([[jobs, () => [{ id: `job-${++n}` }]]]),
			envCasUpdated: false,
		});
		await expect(
			destroyProject("p1", "env-prod", null, { cascade: true }),
		).rejects.toThrow(/not in a valid state/);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("with cascade, does not queue a second DESTROY for a tenant whose destroy is already in flight", async () => {
		vi.mocked(readLiveFabricTenants).mockImplementation(async () => [
			subject(dev1),
			subject(staging),
		]);
		let n = 0;
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[projectEnvironments, envsByWhere],
					// staging already has a DESTROY queued/running — the owner will wait for it at claim.
					[jobs, [{ environment_id: "env-staging" }]],
				]),
			),
			insert: new Map<unknown, RowsResolver>([[jobs, () => [{ id: `job-${++n}` }]]]),
		});
		const r = await destroyProject("p1", "env-prod", null, { cascade: true });
		expect(r.jobs.map((j) => j.name)).toEqual(["dev-1", "prod"]);
		const queuedEnvs = valuesSpy.mock.calls
			.filter((c) => c[0] === jobs)
			.map((c) => (c[1] as Record<string, unknown>).environment_id);
		expect(queuedEnvs).toEqual(["env-dev1", "env-prod"]);
	});

	it("authorizes `destroy` on the project before reading anything", async () => {
		vi.mocked(authorize).mockRejectedValueOnce(new Error("forbidden"));
		setupTree();
		await expect(
			destroyProject("p1", "env-prod", null, { cascade: true }),
		).rejects.toThrow("forbidden");
		expect(authorize).toHaveBeenCalledWith("destroy", { type: "project", id: "p1" });
		expect(readLiveFabricTenants).not.toHaveBeenCalled();
	});
});

// getDestroyTree moved to the canvas's GET procedures as readDestroyTree (#6119):
// tests/lib/rpc/canvas-destroy-tree.test.ts.

// ============================================================
// deleteProject
// ============================================================

describe("deleteProject", () => {
	it("authorizes destroy, deletes the project row (CASCADE), and returns success", async () => {
		const { deleteSpy } = setupDb({});
		const r = await deleteProject("p1");
		expect(authorizeDeferred).toHaveBeenCalledWith("destroy", {
			type: "project",
			id: "p1",
		});
		expect(deleteSpy).toHaveBeenCalledWith(projects);
		// `{ ok: true }`, not `{ success: true }` — one discriminant across all three actions, so a
		// form narrows the same way everywhere (#4644).
		expect(r).toEqual({ ok: true });
	});

	// #4644: this refusal used to be a `throw new Error(...)`, redacted to a digest in a production
	// build. The Danger Zone then closed its dialog and said nothing the user could act on.
	it("RETURNS the blocked-delete refusal instead of throwing, and deletes nothing", async () => {
		const { deleteSpy } = setupDb({});
		vi.mocked(listDeleteBlockers).mockResolvedValueOnce([
			{
				kind: "environment",
				ref: "shop/prod",
				projectId: "p1",
				projectName: "shop",
				projectSlug: "shop",
				environmentId: "e1",
				environmentName: "prod",
				status: "ACTIVE",
				resources: 47,
				cloudIdentityId: null,
				resolve: ["destroy", "release"],
			},
		]);
		const r = await deleteProject("p1");
		expect(r).toEqual({
			ok: false,
			error: "shop/prod blocks deleting this project. Destroy or release it first.",
		});
		expect(deleteSpy).not.toHaveBeenCalled();
		// A refused delete is not a deletion, so nothing says one happened.
		expect(recordAllowed).not.toHaveBeenCalled();
	});

	// #6735: the deletion row must still name the project once the project is gone, so the name is
	// the one the DELETE itself returned, and the row is written only after the delete succeeded.
	it("records the deletion AFTER the delete, keeping the project's name", async () => {
		// `default` answers every query here: the env read (no status → nothing live) and the
		// delete's `returning`, which is the name as it was at the delete.
		setupDb({ default: [{ name: "qa-20261116-proj" }] });
		const r = await deleteProject("p1");
		expect(r).toEqual({ ok: true });
		expect(recordAllowed).toHaveBeenCalledTimes(1);
		expect(recordAllowed).toHaveBeenCalledWith(
			expect.anything(),
			"destroy",
			{ type: "project", id: "p1" },
			{ resourceName: "qa-20261116-proj" },
		);
	});
});

// ============================================================
// updateProjectName — the RENAME half of #3145's uniqueness guarantee
// ============================================================
//
// The rename path had no test at all, while create had several. That asymmetry is the defect:
// #3145's promise is "project names are unique per org", and a rename is the other way to break it
// — the one that takes a name a teammate is already using rather than minting a new collision.

describe("updateProjectName", () => {
	it("REFUSES a name another project in the org already holds", async () => {
		setupDb({
			select: new Map<unknown, RowsResolver>([
				// 1. the project being renamed, 2. the case-insensitive clash probe finds a rival
				[projects, (() => { let n = 0; return () => (n++ === 0 ? [{ org_id: "org-1" }] : [{ id: "other" }]); })()],
			]),
		});
		// RETURNED, not thrown (#4644) — but it must still be the SAME sentence
		// `ProjectNameTakenError` writes, or create and rename start disagreeing again.
		const r = await updateProjectName("p1", "Taken");
		expect(r).toEqual({
			ok: false,
			error: new ProjectNameTakenError("Taken").message,
		});
	});

	it("...and allows a name only this project holds — re-saving must not collide with itself", async () => {
		const { setSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				// The clash probe excludes `ne(projects.id, projectId)`, so it comes back empty.
				[projects, (() => { let n = 0; return () => (n++ === 0 ? [{ org_id: "org-1" }] : []); })()],
			]),
			default: [{ project_name: "Renamed" }],
		});
		expect(await updateProjectName("p1", "Renamed")).toEqual({ ok: true, project_name: "Renamed" });
		expect(setSpy).toHaveBeenCalledWith(projects, expect.objectContaining({ project_name: "Renamed" }));
	});

	// An older project (no resource name) names its objects from its display name, so renaming it to
	// `Bob S API` would move them onto `bob-s-api`, which a newer project already uses as its address.
	it("REFUSES renaming an older project onto a newer project's address", async () => {
		const reads = [[{ org_id: "org-1", resource_name: null }], [], [{ resource_name: "bob-s-api" }]];
		setupDb({
			select: new Map<unknown, RowsResolver>([[projects, (() => { let n = 0; return () => reads[n++] ?? []; })()]]),
		});
		expect(await updateProjectName("p1", "Bob S API")).toEqual({
			ok: false,
			error: "Another project already uses the address bob-s-api. Choose another name.",
		});
	});

	it("...and does not ask that of a newer project, whose objects keep its address whatever its name", async () => {
		const reads = [[{ org_id: "org-1", resource_name: "shop" }], [], [{ resource_name: "bob-s-api" }]];
		setupDb({
			select: new Map<unknown, RowsResolver>([[projects, (() => { let n = 0; return () => reads[n++] ?? []; })()]]),
			default: [{ project_name: "Bob S API" }],
		});
		expect(await updateProjectName("p1", "Bob S API")).toEqual({ ok: true, project_name: "Bob S API" });
	});

	// THE PRE-CHECK IS OPTIMISTIC; THE INDEX IS THE AUTHORITY. Two concurrent renames both read an
	// empty clash probe at READ COMMITTED and both proceed — the loser gets a 23505, and mapping it
	// here is what makes the race and the ordinary case give the user the same message instead of a
	// raw Postgres error.
	it("maps a 23505 the pre-check could not see onto the same friendly error", async () => {
		const violation = Object.assign(new Error("Failed query: update projects"), {
			cause: { code: "23505", constraint_name: "projects_org_id_project_name_key" },
		});
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, (() => { let n = 0; return () => (n++ === 0 ? [{ org_id: "org-1" }] : []); })()],
			]),
			update: new Map<unknown, RowsResolver>([[projects, () => { throw violation; }]]),
		});
		const r = await updateProjectName("p1", "Racy");
		expect(r).toEqual({
			ok: false,
			error: new ProjectNameTakenError("Racy").message,
		});
	});

	// #4644's second half on this path: the rename field applied two of the three `project_name`
	// rules and the create path applied none, so `!!!` was refusable on one screen and storable on
	// the other. Both now ask `projectNameProblem`, which reads the schema.
	it.each([
		["", "A project name is required"],
		["   ", "A project name is required"],
		["!!!", "Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address."],
		["支付", "Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address."],
		["a\u202Eb", "Remove the invisible or control characters from the name."],
		["x".repeat(101), "Project name must be 100 characters or fewer"],
	])("REFUSES %j with the same sentence the create path gives", async (name, error) => {
		const { setSpy } = setupDb({});
		expect(await updateProjectName("p1", name)).toEqual({ ok: false, error });
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("asks the guard before the name rule, so a refused caller gets the guard's answer", async () => {
		vi.mocked(authorize).mockRejectedValue(new Error("forbidden"));
		setupDb({});
		await expect(updateProjectName("p1", "")).rejects.toThrow(/forbidden/);
		expect(authorize).toHaveBeenCalledWith("edit", {
			type: "project",
			id: "p1",
		});
	});

	// The null-org branch mirrors the INDEX rather than being tidier than it: a btree unique treats
	// NULLs as DISTINCT, so a row with no org is not constrained by that index and pre-checking it
	// would refuse a rename Postgres would accept.
	it("skips the friendly pre-check when the row carries no org, because the index does too", async () => {
		const { setSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([[projects, () => [{ org_id: null }]]]),
			default: [{ project_name: "Orphan" }],
		});
		expect(await updateProjectName("p1", "Orphan")).toEqual({ ok: true, project_name: "Orphan" });
		expect(setSpy).toHaveBeenCalledWith(projects, expect.objectContaining({ project_name: "Orphan" }));
	});
});

// ============================================================
// getProjectAsFormData
// ============================================================

describe("getProjectAsFormData", () => {
	const formSelect = () =>
		new Map<unknown, RowsResolver>([
			[
				projects,
				[
					{
						id: "p1",
						org_id: "org-1",
						cloud_identity_id: "ci-1",
						region: "us-east-1",
						iac_version: "1.9.5",
						project_name: "My App",
					},
				],
			],
			[
				projectNetwork,
				[
					{
						provision_network: true,
						cidr_block: "10.0.0.0/16",
						single_nat_gateway: true,
					},
				],
			],
			[
				projectCluster,
				[
					{
						cluster_version: "1.31",
						instance_types: ["m5.large"],
						provider_config: {},
					},
				],
			],
			[projectDns, [{ enabled: false }]],
			[
				projectRepositories,
				[{ apps_destination_repo: "git@x", apps_path: "overlays/dev" }],
			],
			[
				projectDatabases,
				[
					{
						name: "db1",
						engine: "postgres",
						min_capacity: 0.5,
						max_capacity: 4,
					},
				],
			],
			[
				projectSecrets,
				[{ name: "s1", generate: true, length: 32, special_chars: true }],
			],
			[
				projectEnvironments,
				[
					{
						id: "env-1",
						name: "production",
						stage: "production",
						status: "DRAFT",
						is_default: true,
					},
				],
			],
			[cloudIdentities, [{ provider: "gcp" }]],
		]);

	it("maps the stored project into ProjectFormData with the resolved provider", async () => {
		setupDb({ select: formSelect() });
		const { formData, provider } = await getProjectAsFormData("p1");

		expect(provider).toBe("gcp");
		expect(formData.project).toMatchObject({
			project_name: "My App",
			environment_stage: "production",
			region: "us-east-1",
			cloud_identity_id: "ci-1",
			iac_version: "1.9.5",
		});
		expect(formData.databases).toEqual([
			{
				name: "db1",
				engine: "postgres",
				min_capacity: 0.5,
				max_capacity: 4,
				engine_version: undefined,
				port: undefined,
				backup_retention_days: undefined,
				iam_auth: undefined,
			},
		]);
		expect(formData.secrets[0]).toMatchObject({
			name: "s1",
			special_chars: true,
			length: 32,
		});
		expect(formData.cluster).toMatchObject({
			instance_types: ["m5.large"],
			cluster_version: "1.31",
		});
	});

	// #1767 — the DB → form direction, which the config-snapshot tests cannot see. This is the
	// path a clone, a duplicate-environment and EVERY canvas edit-page load run through: the
	// mapper builds `repositories` field by field, so a column it forgets is silently dropped and
	// then written back as empty by the next save. `toEqual` (not `toMatchObject`) so a future
	// column added to the table and forgotten here fails rather than passing unnoticed.
	it("round-trips repositories.apps_path out of the DB — the clone/edit hydration path", async () => {
		setupDb({ select: formSelect() });
		const { formData } = await getProjectAsFormData("p1");

		expect(formData.repositories).toEqual({
			apps_destination_repo: "git@x",
			apps_path: "overlays/dev",
		});
	});

	it("leaves apps_path undefined when the stored row has none", async () => {
		const m = formSelect();
		m.set(projectRepositories, [{ apps_destination_repo: "git@x", apps_path: null }]);
		setupDb({ select: m });
		const { formData } = await getProjectAsFormData("p1");

		expect(formData.repositories.apps_path).toBeUndefined();
	});

	it("throws when the linked identity cannot be resolved", async () => {
		const m = formSelect();
		m.set(cloudIdentities, []); // both getProject's lookup and the form lookup return nothing
		setupDb({ select: m });
		await expect(getProjectAsFormData("p1")).rejects.toThrow(
			/Cloud identity not found/,
		);
	});
});

// ============================================================
// getProjectAsFormData — the DNS connector round-trips (#1412)
// ============================================================

describe("getProjectAsFormData — dns provider round-trip", () => {
	const dnsSelect = (dnsRow: Record<string, unknown>) =>
		new Map<unknown, RowsResolver>([
			[
				projects,
				[
					{
						id: "p1",
						org_id: "org-1",
						cloud_identity_id: "ci-1",
						region: "us-east-1",
						iac_version: "1.9.5",
						project_name: "My App",
						slug: "my-app",
					},
				],
			],
			[
				projectEnvironments,
				[{ id: "env-1", name: "production", status: "DEPLOYED", is_default: true }],
			],
			[cloudIdentities, [{ id: "ci-1", provider: "aws" }]],
			[projectDns, [dnsRow]],
		]);

	// REGRESSION: this mapping carried provider_config but dropped `provider`. Because
	// updateProjectDesign reconciles delete-then-insert, a canvas save re-inserted the Cloudflare
	// knobs with NO slug — and that fails OPEN: DNSProvider() (argocd/infra_facts.go) sees an empty
	// connector and silently reverts to the cloud's native DNS. The deploy looks healthy while
	// ignoring the provider the user chose.
	it("carries the DNS connector so a canvas save can't revert to cloud-native DNS", async () => {
		setupDb({
			select: dnsSelect({
				enabled: true,
				provider: "cloudflare",
				domain_name: "acme.io",
				zone_id: "zone-123",
				provider_config: { proxied: true },
			}),
		});

		const { formData } = await getProjectAsFormData("p1");

		expect(formData.dns).toEqual(
			expect.objectContaining({
				enabled: true,
				provider: "cloudflare",
				domain_name: "acme.io",
				zone_id: "zone-123",
				provider_config: { proxied: true },
			}),
		);
	});

	// Cloud-native DNS has no connector; it must round-trip as absent, not as a string, since only
	// NULL / "native" mean "the cluster cloud's own DNS".
	it("leaves cloud-native DNS without a provider", async () => {
		setupDb({ select: dnsSelect({ enabled: true, domain_name: "acme.io", provider: null }) });
		const { formData } = await getProjectAsFormData("p1");
		expect(formData.dns.provider).toBeUndefined();
	});
});


// ============================================================
// duplicateProjectForProvider (real convertProjectConfig)
// ============================================================

describe("duplicateProjectForProvider", () => {
	it("converts an aws project to gcp, overrides region/identity, creates the clone, and returns warnings", async () => {
		// cloud_identities is queried 3x: getProject's provider lookup (aws), the form lookup (aws),
		// then the duplicate's TARGET lookup (gcp). projects is queried as the getProject row, then
		// as createProject's slug-collision list — sequence both with function resolvers.
		let ciCall = 0;
		const ciSeq: Rows[] = [
			[{ provider: "aws" }],
			[{ provider: "aws" }],
			[{ provider: "gcp" }],
		];
		let projCall = 0;
		const projSeq: Rows[] = [
			[
				{
					id: "p1",
					org_id: "org-1",
					cloud_identity_id: "ci-src",
					region: "us-east-1",
					iac_version: "1.9.5",
					project_name: "My App",
				},
			],
			// The org's project names, read to derive a free name for the clone. THE SOURCE PROJECT
			// IS IN THIS LIST, because it is in the org being duplicated within — the shape
			// production always has, and the one an earlier fixture here did not.
			[{ project_name: "My App" }],
			// createProject's existing-project list: slug + project_name, the two columns
			// insertProjectWithDefaultFabric selects (#3145). It carries the SOURCE project's own
			// name for the same reason. An earlier version of this fixture said "Some Other
			// Project" — a shape that cannot occur — and that is why it went green while the
			// cross-cloud duplicate threw `ProjectNameTakenError` on every single attempt.
			[{ slug: "my-app", project_name: "My App" }],
		];

		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, () => projSeq[projCall++] ?? []],
				[cloudIdentities, () => ciSeq[ciCall++] ?? [{ provider: "gcp" }]],
				[
					projectNetwork,
					[
						{
							provision_network: true,
							cidr_block: "10.0.0.0/16",
							single_nat_gateway: true,
						},
					],
				],
				[
					projectCluster,
					[
						{
							cluster_version: "1.31",
							instance_types: ["m5.large"],
							provider_config: {},
						},
					],
				],
				[projectDns, [{ enabled: false }]],
				[projectRepositories, [{ apps_destination_repo: "git@x" }]],
				[
					projectDatabases,
					[
						{
							name: "db1",
							engine: "postgres",
							min_capacity: 0.5,
							max_capacity: 4,
						},
					],
				],
				[projectSecrets, []],
				[projectCaches, []],
				[
					projectEnvironments,
					[
						{
							id: "env-1",
							name: "production",
							status: "DRAFT",
							is_default: true,
						},
					],
				],
			]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "new-proj", slug: "new-proj", org_id: "org-1" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});

		const r = await duplicateProjectForProvider(
			"p1",
			"ci-target",
			"europe-west1",
		);

		expect(authorizeDeferred).toHaveBeenCalledWith("create", { type: "project" });
		expect(r.newProjectId).toBe("new-proj");
		expect(r.newProjectSlug).toBe("new-proj");
		// the real converter always emits at least the cluster k8s-version info note cross-provider
		expect(r.warnings.length).toBeGreaterThan(0);
		expect(r.warnings.some((w) => w.component === "Cluster")).toBe(true);

		// the clone was persisted with the TARGET region + identity (post-conversion overrides)
		const projVals = valuesFor(valuesSpy, projects);
		expect(projVals).toMatchObject({
			region: "europe-west1",
			cloud_identity_id: "ci-target",
			user_id: "user-1",
		});
		// AND WITH A NAME THE ORG DOES NOT ALREADY HOLD. `convertProjectConfig` never touches
		// `project_name` and the dialog has no name field, so without a derived name this is the
		// source project's own name in the source project's own org — which #3145's uniqueness
		// check refuses, making the duplicate fail 100% of the time.
		expect(projVals).toMatchObject({ project_name: "My App (gcp)" });
	});

	it("throws when the target cloud identity is missing", async () => {
		let ciCall = 0;
		const ciSeq: Rows[] = [[{ provider: "aws" }], [{ provider: "aws" }], []]; // target lookup empty
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[
					projects,
					[
						{
							id: "p1",
							org_id: "org-1",
							cloud_identity_id: "ci-src",
							region: "us-east-1",
							iac_version: "1",
						},
					],
				],
				[cloudIdentities, () => ciSeq[ciCall++] ?? []],
				[
					projectEnvironments,
					[{ id: "env-1", name: "production", is_default: true }],
				],
			]),
		});
		await expect(
			duplicateProjectForProvider("p1", "ci-missing", "europe-west1"),
		).rejects.toThrow(/Target cloud identity not found/);
	});
});

// ============================================================
// #4162 — the name a cross-cloud clone gets, and the length that made the feature unreachable
// ============================================================

/**
 * The same aws→gcp duplicate fixture the suite above uses, with the SOURCE NAME as a parameter.
 *
 * Extracted because #4162's subject is a length: every assertion below differs from its neighbour
 * only in how long the source project's own name is, and a fixture that hard-codes "My App" cannot
 * express that. `takenNames` and createProject's existing-project list both carry the source row,
 * which is the shape production always has (see the first test's comment).
 *
 * @param sourceName the source project's display name
 * @returns setupDb's spies, for asserting the persisted `.values()` payload
 */
function duplicateFixture(sourceName: string) {
	let ciCall = 0;
	const ciSeq: Rows[] = [
		[{ provider: "aws" }],
		[{ provider: "aws" }],
		[{ provider: "gcp" }],
	];
	let projCall = 0;
	const projSeq: Rows[] = [
		[
			{
				id: "p1",
				org_id: "org-1",
				cloud_identity_id: "ci-src",
				region: "us-east-1",
				iac_version: "1.9.5",
				project_name: sourceName,
			},
		],
		[{ project_name: sourceName }],
		[{ slug: "src", project_name: sourceName }],
	];
	return setupDb({
		select: new Map<unknown, RowsResolver>([
			[projects, () => projSeq[projCall++] ?? []],
			[cloudIdentities, () => ciSeq[ciCall++] ?? [{ provider: "gcp" }]],
			[
				projectNetwork,
				[
					{
						provision_network: true,
						cidr_block: "10.0.0.0/16",
						single_nat_gateway: true,
					},
				],
			],
			[
				projectCluster,
				[
					{
						cluster_version: "1.31",
						instance_types: ["m5.large"],
						provider_config: {},
					},
				],
			],
			[projectDns, [{ enabled: false }]],
			[projectRepositories, [{ apps_destination_repo: "git@x" }]],
			[projectDatabases, []],
			[projectSecrets, []],
			[projectCaches, []],
			[
				projectEnvironments,
				[{ id: "env-1", name: "production", status: "DRAFT", is_default: true }],
			],
		]),
		insert: new Map<unknown, RowsResolver>([
			[projects, [{ id: "new-proj", slug: "new-proj", org_id: "org-1" }]],
			[projectFabrics, [{ id: "fabric-1" }]],
			[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
		]),
	});
}

/** The cap sentence `projectNameProblem` writes — interpolated, never typed, like the action does. */
const TOO_LONG = `Project name must be ${PROJECT_NAME_MAX_LENGTH} characters or fewer`;

describe("duplicateProjectForProvider — the clone's name (#4162)", () => {
	// THE REGRESSION, STATED AS A MEASUREMENT. #4738 gave `createProject` the name rule the action
	// had never applied — its own header says it "applied NONE of them" against an unbounded
	// `text()` column. The derived name is `${source} (${target})`, so the suffix is 6 characters
	// for gcp and the cap is 100: a source project of 95 characters produces 101 and is refused.
	// Before #4738 the same duplicate SUCCEEDED and persisted a 101-character name.
	//
	// 95 is therefore the exact aws/gcp threshold; it is 93 for azure (" (azure)") and 91 for
	// alibaba/hetzner (" (alibaba)"), and two lower in each case once `pickFreeProjectName` adds
	// " 2" for a collision. The names between there and PROJECT_NAME_MAX_LENGTH are legal to CREATE
	// and legal to RENAME to — so this is a project the console lets you have and cannot duplicate.
	it(`refuses a source name of 95 characters onto gcp — the derived name is over the cap`, () => {
		const atThreshold = "a".repeat(95);
		expect(`${atThreshold} (gcp)`.length).toBe(PROJECT_NAME_MAX_LENGTH + 1);
		duplicateFixture(atThreshold);
		return expect(
			duplicateProjectForProvider("p1", "ci-target", "europe-west1"),
		).rejects.toThrow(TOO_LONG);
	});

	it("still duplicates a source name of 94 characters — the bound is exact, not approximate", async () => {
		const underThreshold = "a".repeat(94);
		const { valuesSpy } = duplicateFixture(underThreshold);
		await duplicateProjectForProvider("p1", "ci-target", "europe-west1");
		expect(valuesFor(valuesSpy, projects)).toMatchObject({
			project_name: `${underThreshold} (gcp)`,
		});
	});

	// THE FIX. The name is a PARAMETER, so the dialog's field is what decides — which is the only
	// remedy available for the case above: no derivation can shorten a name nobody was asked about.
	it("persists the caller's name instead of the derivation when one is given", async () => {
		const { valuesSpy } = duplicateFixture("a".repeat(95));
		await duplicateProjectForProvider(
			"p1",
			"ci-target",
			"europe-west1",
			"Renamed for GCP",
		);
		expect(valuesFor(valuesSpy, projects)).toMatchObject({
			project_name: "Renamed for GCP",
		});
	});

	// The API does not depend on the dialog: a caller with no name field — the action is a
	// POST-addressable id of its own — still gets the derived default.
	it("falls back to the derivation when the name is absent", async () => {
		const { valuesSpy } = duplicateFixture("My App");
		await duplicateProjectForProvider("p1", "ci-target", "europe-west1");
		expect(valuesFor(valuesSpy, projects)).toMatchObject({
			project_name: "My App (gcp)",
		});
	});

	// The caller's name is not exempt from the rule — `createProject` parses every name it is
	// handed, after its `authorize`, and the action asks nothing ahead of it.
	it("refuses the caller's name when IT breaks the rule", () => {
		duplicateFixture("My App");
		return expect(
			duplicateProjectForProvider(
				"p1",
				"ci-target",
				"europe-west1",
				"b".repeat(PROJECT_NAME_MAX_LENGTH + 1),
			),
		).rejects.toThrow(TOO_LONG);
	});
});

describe("tryDuplicateProjectForProvider", () => {
	// #4644 ON THE DUPLICATE SCREEN. The dialog is a `"use client"` component, so a throw out of
	// this `"use server"` module is redacted to an opaque `digest` in a production build — which is
	// what the module comment above `createProject` used to DENY, calling the duplicate path
	// "IN-PROCESS. No action boundary, no redaction". The refusal has to come back as a value or
	// the name field the user is now offered has nothing to tell them.
	it("returns the cap sentence instead of throwing it", async () => {
		duplicateFixture("a".repeat(95));
		const res = await tryDuplicateProjectForProvider(
			"p1",
			"ci-target",
			"europe-west1",
		);
		expect(res).toEqual({ ok: false, error: TOO_LONG, field: "project_name" });
	});

	it("returns the taken-name sentence when the org already holds it", async () => {
		duplicateFixture("My App");
		vi.mocked(withScope).mockImplementation((() => {
			throw new ProjectNameTakenError("My App (gcp)");
		}) as never);
		const res = await tryDuplicateProjectForProvider(
			"p1",
			"ci-target",
			"europe-west1",
		);
		expect(res).toMatchObject({ ok: false });
		expect(res).toHaveProperty(
			"error",
			expect.stringContaining('A project named "My App (gcp)" already exists'),
		);
	});

	it("returns the clone on success", async () => {
		duplicateFixture("My App");
		const res = await tryDuplicateProjectForProvider(
			"p1",
			"ci-target",
			"europe-west1",
			"Fresh",
		);
		expect(res).toMatchObject({
			ok: true,
			newProjectId: "new-proj",
			newProjectSlug: "new-proj",
		});
	});

	// An unexpected error is a defect, not advice: rendering its text as though the user could act
	// on it is worse than the digest it would replace.
	it("rethrows anything that is not a name refusal", async () => {
		duplicateFixture("My App");
		vi.mocked(withScope).mockImplementation((() => {
			throw new Error("the database fell over");
		}) as never);
		await expect(
			tryDuplicateProjectForProvider("p1", "ci-target", "europe-west1"),
		).rejects.toThrow("the database fell over");
	});
});

describe("readDuplicateTargets (the duplicate dialog's read, moved from getProjectDuplicateSummary in #6131)", () => {
	// The dialog pre-fills its name field from THIS, so the default it shows and the default the
	// action falls back to are one derivation rather than two. Keyed by target cloud because the
	// suffix names that cloud.
	it("suggests a per-cloud default name the org does not already hold", async () => {
		let projCall = 0;
		const projSeq: Rows[] = [
			[
				{
					id: "p1",
					org_id: "org-1",
					cloud_identity_id: "ci-src",
					region: "us-east-1",
					iac_version: "1.9.5",
					project_name: "My App",
				},
			],
			// The org's names — "My App (gcp)" is ALREADY TAKEN, so the gcp suggestion must skip to
			// " 2" while every other cloud is untouched. A fixture where nothing collides cannot
			// tell a real de-duplication from a bare string concatenation.
			[{ project_name: "My App" }, { project_name: "My App (gcp)" }],
		];
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, () => projSeq[projCall++] ?? []],
				[cloudIdentities, [{ provider: "aws" }]],
				[projectNetwork, [{ provision_network: true, cidr_block: "10.0.0.0/16" }]],
				[projectCluster, [{ cluster_version: "1.31", instance_types: ["m5.large"] }]],
				[projectDns, [{ enabled: true }]],
				[projectRepositories, [{ apps_destination_repo: "git@x" }]],
				[projectDatabases, []],
				[projectSecrets, []],
				[projectCaches, []],
				[
					projectEnvironments,
					[{ id: "env-1", name: "production", is_default: true }],
				],
			]),
		});

		const summary = await readDuplicateTargets("p1");
		expect(summary.provider).toBe("aws");
		expect(summary.projectName).toBe("My App");
		expect(summary.categories).toContain("dns");
		expect(summary.suggestedNames).toEqual({
			aws: "My App (aws)",
			gcp: "My App (gcp) 2",
			azure: "My App (azure)",
			hetzner: "My App (hetzner)",
			alibaba: "My App (alibaba)",
		});
	});
});

// ============================================================
// Environments
// ============================================================

describe("getProjectEnvironments", () => {
	it("returns the project's environments", async () => {
		setupDb({
			select: new Map([
				[
					projectEnvironments,
					[
						{ id: "env-1", name: "production", is_default: true },
						{ id: "env-2", name: "staging", is_default: false },
					],
				],
			]),
		});
		const r = await getProjectEnvironments("p1");
		// The read variant: quiet on allow, recorded on refusal (a live-refetched read).
		expect(authorizeRead).toHaveBeenCalledWith("view", {
			type: "project",
			id: "p1",
		});
		expect(authorize).not.toHaveBeenCalled();
		expect(r.environments).toHaveLength(2);
		expect(r.environments[1]).toMatchObject({ id: "env-2", name: "staging" });
	});
});

describe("getEnvConsistency", () => {
	/** The actor the `view` check answers with — what the canonical read must be asked as. */
	const CHECKED = { userId: "user-1", orgId: "org-checked", credential: "session" as const };

	/** One row of the canonical environments read, as `projectEnvironmentsFor` answers it. */
	type CanonicalRow = Awaited<ReturnType<typeof projectEnvironmentsFor>>[number];

	/** One row of the canonical environments read; the test names what it is about. */
	function canonicalEnv(over: Pick<CanonicalRow, "id" | "name" | "stage" | "is_default">): CanonicalRow {
		const at = new Date("2026-10-01T00:00:00Z");
		return {
			project_id: "p1",
			fabric_id: null,
			placement_mode: "dedicated",
			status: "ACTIVE",
			released_at: null,
			byo_admission_enforce: false,
			auto_heal: false,
			deployed_config_hash: null,
			last_deployed_at: null,
			created_at: at,
			updated_at: at,
			...over,
		};
	}

	it("uses the read check, never the recording one", async () => {
		setupDb({ select: new Map([[projectEnvironments, []]]) });
		const r = await getEnvConsistency("p1");
		expect(r).toEqual({ envs: [], rows: [] });
		expect(authorizeRead).toHaveBeenCalledWith("view", { type: "project", id: "p1" });
		expect(authorize).not.toHaveBeenCalled();
	});

	it("reads its environments through the canonical read, as the checked actor, AFTER the check (#7895)", async () => {
		setupDb({ select: new Map([[projectEnvironments, []]]) });
		const order: string[] = [];
		vi.mocked(authorizeRead).mockImplementationOnce(async () => {
			order.push("check");
			return CHECKED;
		});
		vi.mocked(projectEnvironmentsFor).mockImplementationOnce(async () => {
			order.push("list");
			return [
				canonicalEnv({ id: "env-b", name: "prod", stage: "production", is_default: false }),
				canonicalEnv({ id: "env-a", name: "dev", stage: "development", is_default: true }),
			];
		});
		const r = await getEnvConsistency("p1");
		expect(order).toEqual(["check", "list"]);
		expect(projectEnvironmentsFor).toHaveBeenCalledWith(CHECKED, "p1");
		// The default first, then the canonical (oldest-first) order.
		expect(r.envs).toEqual([
			{ id: "env-a", name: "dev", stage: "development" },
			{ id: "env-b", name: "prod", stage: "production" },
		]);
	});
});

describe("addEnvironment", () => {
	it("slugifies the name, inherits the org, and derives is_default rather than hard-coding it", async () => {
		const { valuesSpy } = setupDb({
			select: new Map([[projects, [{ org_id: "org-1" }]]]),
			insert: new Map([
				[projectEnvironments, [{ id: "env-2", name: "my-staging" }]],
			]),
		});

		const r = await addEnvironment("p1", {
			name: "My Staging!",
			stage: "staging",
			region: null,
			placement: "dedicated",
		});

		expect(authorize).toHaveBeenCalledWith("edit", {
			type: "project",
			id: "p1",
		});
		const { is_default: isDefault, ...literals } = valuesFor(
			valuesSpy,
			projectEnvironments,
		);
		expect(literals).toEqual({
			project_id: "p1",
			user_id: "user-1",
			org_id: "org-1",
			name: "my-staging",
			stage: "staging",
			status: "DRAFT",
			region: null,
			// A cluster of its own: no Fabric yet — the provisioner creates it, as for the CLI.
			fabric_id: null,
			placement_mode: "dedicated",
		});

		// `is_default` IS NO LONGER A LITERAL `false`, and asserting the rendered predicate is the
		// point rather than pedantry (#4127). `project_environments_one_default_check` refuses a
		// commit in which a project has environments and none is the default, and a project can
		// legitimately hold zero environments — so a hard-coded `false` made THIS action, the only
		// one that could repair such a project, the one insert the database rejects. Asserting
		// merely "some SQL object" would pass for any expression at all, including the wrong one.
		if (!(isDefault instanceof SQL)) {
			throw new Error("addEnvironment no longer derives is_default in SQL");
		}
		const rendered = new PgDialect().sqlToQuery(isDefault);
		expect(rendered.sql).toContain("NOT EXISTS");
		expect(rendered.sql).toContain("is_default");
		// Scoped to THIS project — a predicate that forgot the parameter would be true whenever any
		// project anywhere still lacked a default.
		expect(rendered.params).toEqual(["p1"]);

		expect(r).toEqual({
			ok: true,
			environment: { id: "env-2", name: "my-staging" },
		});
	});

	// SL ledger D17: the console used to take no placement, so every environment it added was
	// `dedicated` — a whole new cluster. Now it is chosen, and saying nothing means the placement that
	// WORKS for the project: a namespace on the cluster it already has, else a cluster of its own.
	const PRODUCTION_ON_FABRIC = { name: "production", is_default: true, fabric_id: "fabric-1", placement_mode: "dedicated" };

	it("places on the default environment's cluster in its own namespace when no placement is given", async () => {
		let envReads = 0;
		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ org_id: "org-1" }]],
				// "is the name taken?" → no; then the project's environments, for the host cluster.
				[projectEnvironments, () => (++envReads === 1 ? [] : [PRODUCTION_ON_FABRIC])],
			]),
			insert: new Map([[projectEnvironments, [{ id: "env-2", name: "qa" }]]]),
		});
		const r = await addEnvironment("p1", { name: "qa", stage: "development" });
		expect(r).toMatchObject({ ok: true });
		expect(vi.mocked(claimPlacementNamespace)).toHaveBeenCalledWith(expect.anything(), "p1", "fabric-1", "qa");
		expect(valuesFor(valuesSpy, projectEnvironments)).toMatchObject({
			fabric_id: "fabric-1",
			placement_mode: "namespace",
		});
	});

	// The real-data look (#10761): every seeded project's environments were `dedicated` with no
	// Fabric, and the namespace default was refused on all of them.
	it("gives a project with no cluster to share a cluster of its own when no placement is given", async () => {
		let envReads = 0;
		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ org_id: "org-1" }]],
				[projectEnvironments, () => (++envReads === 1 ? [] : [{ ...PRODUCTION_ON_FABRIC, fabric_id: null }])],
			]),
			insert: new Map([[projectEnvironments, [{ id: "env-2", name: "qa" }]]]),
		});
		await expect(addEnvironment("p1", { name: "qa", stage: "development" })).resolves.toMatchObject({ ok: true });
		expect(vi.mocked(claimPlacementNamespace)).not.toHaveBeenCalled();
		expect(valuesFor(valuesSpy, projectEnvironments)).toMatchObject({
			fabric_id: null,
			placement_mode: "dedicated",
		});
	});

	it("refuses an explicit namespace placement on a project with no cluster, about Runs on, and inserts nothing", async () => {
		let envReads = 0;
		const { insertSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ org_id: "org-1" }]],
				[projectEnvironments, () => (++envReads === 1 ? [] : [{ ...PRODUCTION_ON_FABRIC, fabric_id: null }])],
			]),
		});
		await expect(
			addEnvironment("p1", { name: "qa", stage: "development", placement: "namespace" }),
		).resolves.toEqual({
			ok: false,
			field: "placement",
			error: "This project has no shared cluster yet, so a namespace has nowhere to run. Choose \u201cIts own cluster\u201d.",
		});
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("refuses a namespace the shared cluster already uses, with the claim's sentence, and inserts nothing", async () => {
		vi.mocked(claimPlacementNamespace).mockResolvedValueOnce("Namespace “qa” is already used.");
		let envReads = 0;
		const { insertSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ org_id: "org-1" }]],
				[projectEnvironments, () => (++envReads === 1 ? [] : [PRODUCTION_ON_FABRIC])],
			]),
		});
		await expect(addEnvironment("p1", { name: "qa", stage: "development" })).resolves.toEqual({
			ok: false,
			field: "placement",
			error: "Namespace “qa” is already used.",
		});
		expect(insertSpy).not.toHaveBeenCalled();
	});

	// #5445: every refusal below is RETURNED. They used to be thrown, and `"use server"` in a
	// production build replaces a thrown message with a digest — so the new-environment dialog
	// toasted a digest for a name the user only had to retype. `resolves` is the assertion that
	// matters: on the old code each of these REJECTED.
	it("refuses a name that slugifies to empty (before any db work), as a value", async () => {
		setupDb({});
		await expect(
			addEnvironment("p1", { name: "!!!", stage: "staging" }),
		).resolves.toEqual({
			ok: false,
			error: expect.stringMatching(/at least one letter or number/),
		});
		expect(withActorScope).not.toHaveBeenCalled();
	});

	it("refuses a name a console route would shadow, as a value", async () => {
		// The SHARED env-name rule (lib/validations/names.ts), which `project env add` on the CLI
		// route now applies too — the two used to disagree about `Prod`, and only this path knew
		// that `settings` is unreachable forever.
		setupDb({});
		await expect(
			addEnvironment("p1", { name: "Settings", stage: "staging" }),
		).resolves.toEqual({
			ok: false,
			error: expect.stringMatching(/reserved by the console/),
		});
		expect(withActorScope).not.toHaveBeenCalled();
	});

	it("refuses a name the project already has, naming it, and inserts nothing", async () => {
		const { insertSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ org_id: "org-1" }]],
				[projectEnvironments, [{ id: "env-1" }]],
			]),
		});
		const r = await addEnvironment("p1", { name: "Staging", stage: "staging" });
		expect(r).toEqual({
			ok: false,
			error: 'This project already has an environment named "staging". Choose another name.',
		});
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("maps the loser of a concurrent add (a raw 23505 on the name key) onto the same refusal", async () => {
		// What drizzle actually throws: a wrapper whose `cause` carries the driver's code + constraint.
		const raced = new Error("Failed query: insert into project_environments …", {
			cause: Object.assign(new Error("duplicate key value"), {
				code: "23505",
				constraint_name: "project_environments_project_id_name_key",
			}),
		});
		setupDb({
			select: new Map([[projects, [{ org_id: "org-1" }]]]),
			insert: new Map<unknown, RowsResolver>([
				[
					projectEnvironments,
					() => {
						throw raced;
					},
				],
			]),
		});
		await expect(
			addEnvironment("p1", { name: "stg", stage: "staging" }),
		).resolves.toEqual({
			ok: false,
			error: 'This project already has an environment named "stg". Choose another name.',
		});
	});

	it("still THROWS a failure the user cannot fix (an unrelated driver error is not advice)", async () => {
		setupDb({
			select: new Map([[projects, [{ org_id: "org-1" }]]]),
			insert: new Map<unknown, RowsResolver>([
				[
					projectEnvironments,
					() => {
						throw new Error("connection reset");
					},
				],
			]),
		});
		await expect(
			addEnvironment("p1", { name: "stg", stage: "staging" }),
		).rejects.toThrow("connection reset");
	});

	it("calls notFound() when the project is missing", async () => {
		setupDb({ select: new Map([[projects, []]]) });
		// A stale/deleted id → Next notFound() (digest NEXT_HTTP_ERROR_FALLBACK), not a captured Error.
		await expect(
			addEnvironment("p1", { name: "stg", stage: "staging" }),
		).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK/);
	});
});

describe("duplicateEnvironment — refusals are values (#5445)", () => {
	it("refuses a name the env-name rule rejects before reading the base", async () => {
		setupDb({});
		await expect(duplicateEnvironment("p1", "env-1", "settings")).resolves.toEqual({
			ok: false,
			error: expect.stringMatching(/reserved by the console/),
		});
		expect(withActorScope).not.toHaveBeenCalled();
	});

	it("refuses a name the project already has, and copies nothing", async () => {
		// Every projectEnvironments read answers with a row: the base exists AND the name is taken.
		const { insertSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[
					projectEnvironments,
					[{ id: "env-1", org_id: "org-1", stage: "staging", region: null }],
				],
			]),
		});
		const r = await duplicateEnvironment("p1", "env-1", "Prod");
		expect(r).toEqual({
			ok: false,
			error: 'This project already has an environment named "prod". Choose another name.',
		});
		expect(insertSpy).not.toHaveBeenCalledWith(projectEnvironments);
	});
});

describe("environment writes bind the project to the addressed organization first", () => {
	const writes: [string, () => Promise<unknown>][] = [
		["addEnvironment", () => addEnvironment("p1", { name: "qa", stage: "development" })],
		["duplicateEnvironment", () => duplicateEnvironment("p1", "env-1", "qa")],
		["setAutoHeal", () => setAutoHeal("p1", "env-1", true)],
	];

	it.each(writes)("%s refuses before the PDP is asked or anything is written", async (_name, call) => {
		const { insertSpy, updateSpy, deleteSpy } = setupDb({});
		// Not `…Once`: a write that skipped the binding would leave a queued once-value for the NEXT
		// test to consume. `beforeEach` resets this default.
		vi.mocked(assertProjectInActorOrg).mockRejectedValue(new Error("Project not found."));
		await expect(call()).rejects.toThrow("Project not found.");
		expect(assertProjectInActorOrg).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-1" }), "p1");
		expect(authorize).not.toHaveBeenCalled();
		expect(insertSpy).not.toHaveBeenCalled();
		expect(updateSpy).not.toHaveBeenCalled();
		expect(deleteSpy).not.toHaveBeenCalled();
	});
});

// On the mutation contract (#6800): every outcome is a returned `ActionResult`, never a throw.
describe("deleteEnvironment", () => {
	it("deletes a non-default environment and answers with its name", async () => {
		const { deleteSpy } = setupDb({
			select: new Map([
				[projectEnvironments, [{ id: "env-2", name: "qa", is_default: false, status: "DRAFT" }]],
			]),
		});
		const r = await deleteEnvironment({ projectId: "p1", environmentId: "env-2" });
		expect(deleteSpy).toHaveBeenCalledWith(projectEnvironments);
		expect(r).toEqual({ ok: true, data: { name: "qa" } });
	});

	it("returns a conflict for the default environment, and keeps the row", async () => {
		const { deleteSpy } = setupDb({
			select: new Map([
				[projectEnvironments, [{ id: "env-1", name: "dev", is_default: true, status: "DRAFT" }]],
			]),
		});
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-1" })).toEqual({
			ok: false,
			error: { kind: "conflict", message: "The project's default environment cannot be deleted." },
		});
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	it("returns not-found when the environment is not this project's", async () => {
		const { deleteSpy } = setupDb({ select: new Map([[projectEnvironments, []]]) });
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-x" })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Environment not found for this project." },
		});
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	it("returns the org binding's not-found before the PDP is asked or anything is written", async () => {
		const { insertSpy, updateSpy, deleteSpy } = setupDb({});
		// Not `…Once`, as in the binding tests above; `beforeEach` resets this default.
		vi.mocked(assertProjectInActorOrg).mockRejectedValue(
			new ActionRefusal("not-found", "Project not found."),
		);
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-2" })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Project not found." },
		});
		expect(assertProjectInActorOrg).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-1" }), "p1");
		expect(authorize).not.toHaveBeenCalled();
		expect(insertSpy).not.toHaveBeenCalled();
		expect(updateSpy).not.toHaveBeenCalled();
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	it("returns forbidden when the PDP refuses the edit, and writes nothing", async () => {
		const { deleteSpy } = setupDb({});
		vi.mocked(authorize).mockRejectedValue(new ForbiddenError("edit", { type: "project", id: "p1" }));
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-2" })).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	it("returns a validation result for an empty id, before anything is read", async () => {
		setupDb({});
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "" })).toMatchObject({
			ok: false,
			error: { kind: "validation" },
		});
		expect(assertProjectInActorOrg).not.toHaveBeenCalled();
	});
});

// ============================================================
// getProjects (flat)
// ============================================================

describe("getProjects", () => {
	it("maps joined rows into the derived shape with null fallbacks", async () => {
		setupDb({
			select: new Map([
				[
					projects,
					[
						{
							project: { id: "p1", project_name: "A" },
							cloud_provider: "aws",
							env_id: "e1",
							env_name: "prod",
							env_status: "DEPLOYED",
						},
						{
							project: { id: "p2", project_name: "B" },
							cloud_provider: null,
							env_id: null,
							env_name: null,
							env_status: null,
						},
					],
				],
			]),
		});

		const r = await getProjects();
		expect(authorize).toHaveBeenCalledWith("view", { type: "project" });
		expect(r[0]).toEqual({
			id: "p1",
			project_name: "A",
			cloud_provider: "aws",
			environment_stage: "prod",
			status: "DEPLOYED",
			default_environment_id: "e1",
		});
		expect(r[1]).toEqual({
			id: "p2",
			project_name: "B",
			cloud_provider: null,
			environment_stage: "development",
			status: "DRAFT",
			default_environment_id: null,
		});
	});
});

// ============================================================
// #4990 — the project-level webhook-CA marker
// ============================================================

// KServe is not a marketplace add-on: the AI Workloads starter ships it as its own ArgoCD
// Application, so no install spec can carry `requiresCertManager` for it. The PROJECT declares it
// instead, and these pin the whole console half of the carriage: the template sets it, create
// stores it (validated behind the guard), a canvas save cannot change it, a duplicate keeps it,
// and the deploy snapshot emits it only when non-empty. The Go half reads the key back
// (packages/core/argocd/cert_manager_test.go).
describe("webhook_ca_consumers — the project-level webhook-CA marker (#4990)", () => {
	const input = (webhook_ca_consumers?: unknown) => ({
		project: {
			project_name: "Inference",
			environment_stage: "production",
			region: "us-east-1",
			cloud_identity_id: "ci-1",
			iac_version: "1.11.4",
			...(webhook_ca_consumers === undefined ? {} : { webhook_ca_consumers }),
		},
		network: { provision_network: true, cidr_block: "10.0.0.0/16", single_nat_gateway: true },
		cluster: {
			cluster_version: "1.31",
			instance_types: ["m5.large"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
			cluster_admins: [],
			provider_config: {},
		},
		dns: { enabled: false },
		repositories: {},
	});

	/** Wires a create that succeeds, so the assertions are about the projects row alone. */
	function createDb() {
		return setupDb({
			select: new Map([[projects, []]]),
			insert: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1", slug: "inference", user_id: "user-1" }]],
				[projectFabrics, [{ id: "fabric-1" }]],
				[projectEnvironments, [{ id: "env-1" }, { id: "env-preview" }]],
			]),
		});
	}

	it("only the AI Workloads template declares a consumer", () => {
		expect(webhookCaConsumersForTemplate("ai")).toEqual(["kserve"]);
		expect(webhookCaConsumersForTemplate("standard")).toEqual([]);
		expect(webhookCaConsumersForTemplate("custom")).toEqual([]);
	});

	it("stores the marker the template set on the projects row", async () => {
		const { valuesSpy } = createDb();
		await createProject(input(webhookCaConsumersForTemplate("ai")) as never);
		expect(valuesFor(valuesSpy, projects)).toMatchObject({
			webhook_ca_consumers: ["kserve"],
		});
	});

	it("stores none when the caller sets nothing — every other create path is unchanged", async () => {
		const { valuesSpy } = createDb();
		await createProject(input() as never);
		expect(valuesFor(valuesSpy, projects)).toMatchObject({ webhook_ca_consumers: [] });
	});

	it("refuses a consumer nobody verified, after the guard and before any write", async () => {
		const { insertSpy } = createDb();
		await expect(createProject(input(["istio"]) as never)).rejects.toThrow();
		expect(authorizeDeferred).toHaveBeenCalledWith("create", { type: "project" });
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("a canvas save cannot clear or change the stored marker", async () => {
		const { setSpy } = setupDb({});
		await updateProjectDesign("p1", "env-1", input([]) as never);
		const call = setSpy.mock.calls.find((c) => c[0] === projects);
		expect(call?.[1]).not.toHaveProperty("webhook_ca_consumers");
	});

	it("a duplicate keeps the source project's marker", async () => {
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[
					projects,
					[
						{
							id: "p1",
							org_id: "org-1",
							project_name: "Inference",
							region: "us-east-1",
							iac_version: "1.11.4",
							cloud_identity_id: null,
							webhook_ca_consumers: ["kserve"],
						},
					],
				],
				[projectEnvironments, [{ id: "env-1", name: "production", stage: "production", status: "DRAFT", is_default: true }]],
			]),
		});
		const { formData } = await getProjectAsFormData("p1");
		expect(formData.project.webhook_ca_consumers).toEqual(["kserve"]);
	});

	/** Run planProject against a project row and return the frozen config snapshot. */
	async function snapshotFor(projectRow: Record<string, unknown>) {
		const { valuesSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[
						projects,
						[{ id: "p1", org_id: "org-1", cloud_identity_id: "ci-1", region: "us-east-1", ...projectRow }],
					],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await planProject("p1");
		return valuesFor(valuesSpy, jobs).config_snapshot as Record<string, unknown>;
	}

	it("emits the marker on the deploy snapshot for the runner", async () => {
		const snapshot = await snapshotFor({ webhook_ca_consumers: ["kserve"] });
		expect(snapshot.webhook_ca_consumers).toEqual(["kserve"]);
	});

	it("omits the key when the marker is empty or absent, so existing snapshot bytes do not move", async () => {
		expect(await snapshotFor({ webhook_ca_consumers: [] })).not.toHaveProperty(
			"webhook_ca_consumers",
		);
		expect(await snapshotFor({})).not.toHaveProperty("webhook_ca_consumers");
	});
});

// ============================================================
// #5565 — a credential in provider_config is refused at the write
// ============================================================

// The canvas offered `rds_extra_credentials` and a secret's `value`, and every project write action
// spread `provider_config` into the row as it came: a plaintext password in JSONB, copied into every
// config snapshot. Hiding the control is not a boundary — these are POST-addressable actions, and
// updateProjectDesign is also the CLI design route's write path — so the actions refuse the key
// themselves, before any row is deleted or written. A value already stored unchanged in the project
// is let through, so a project holding one from before keeps saving.
describe("a credential in provider_config is refused at the write (#5565)", () => {
	const CREDS = { username: "reporting", database: "orders", password: "hunter2" };
	const design = (dbConfig: Record<string, unknown>, secretConfig: Record<string, unknown> = {}) => ({
		project: {
			project_name: "Shop",
			environment_stage: "production",
			region: "us-east-1",
			cloud_identity_id: "ci-1",
			iac_version: "1.11.4",
		},
		network: { provision_network: true, cidr_block: "10.0.0.0/16", single_nat_gateway: true },
		cluster: {
			cluster_version: "1.31",
			instance_types: ["m5.large"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
			cluster_admins: [],
			provider_config: {},
		},
		dns: { enabled: false },
		repositories: {},
		databases: [{ name: "orders", engine: "postgres", provider_config: dbConfig }],
		secrets: [{ name: "api-key", provider_config: secretConfig }],
	});

	it("updateProjectDesign refuses a new rds_extra_credentials before touching a row", async () => {
		const { deleteSpy, insertSpy, setSpy } = setupDb({});
		const save = updateProjectDesign("p1", "env-1", design({ rds_extra_credentials: CREDS }) as never);
		await expect(save).rejects.toBeInstanceOf(CredentialKnobRefusedError);
		await expect(save).rejects.toThrow(/database "orders": rds_extra_credentials/);
		await expect(save).rejects.not.toThrow(/hunter2/);
		expect(deleteSpy).not.toHaveBeenCalled();
		expect(insertSpy).not.toHaveBeenCalled();
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("updateProjectDesign refuses a secret's value", async () => {
		const { insertSpy } = setupDb({});
		await expect(
			updateProjectDesign("p1", "env-1", design({}, { value: "s3cr3t" }) as never),
		).rejects.toThrow(/secret "api-key": value/);
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("updateProjectDesign keeps an unchanged value stored before #5565", async () => {
		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projectDatabases, [{ provider_config: { rds_extra_credentials: { ...CREDS } } }]],
			]),
		});
		await updateProjectDesign("p1", "env-1", design({ rds_extra_credentials: CREDS }) as never);
		expect(valueRowsFor(valuesSpy, projectDatabases)[0]?.provider_config).toEqual({
			rds_extra_credentials: CREDS,
		});
	});

	it("updateProjectDesign records a design-write key on its audit row, and only a SHA-256 hex", async () => {
		const key = "c".repeat(64);
		const { valuesSpy } = setupDb({});
		await updateProjectDesign("p1", "env-1", design({}) as never, { idempotencyKey: key });
		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({ action: "UPDATED", changes: { idempotency_key: key } });

		const second = setupDb({});
		await updateProjectDesign("p1", "env-1", design({}) as never, { idempotencyKey: "not-a-digest" });
		expect(valuesFor(second.valuesSpy, auditLog)).not.toHaveProperty("changes.idempotency_key");
	});

	// A design revision is counted per environment (lib/projects/design-revision.ts), but the
	// `projects` row is shared by every environment's design: a save that changes it must move every
	// environment's revision, or a stale patch to another environment would write it back.
	const STORED_PROJECT = {
		id: "p1",
		org_id: "org-1",
		project_name: "Shop",
		cloud_identity_id: "ci-1",
		iac_version: "1.11.4",
		region: "us-east-1",
	};

	it("updateProjectDesign attributes a save that leaves the project row as it was to its environment", async () => {
		const { valuesSpy } = setupDb({ select: new Map<unknown, RowsResolver>([[projects, [STORED_PROJECT]]]) });
		await updateProjectDesign("p1", "env-1", design({}) as never);
		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({ action: "UPDATED", changes: { environment_id: "env-1" } });
	});

	it("updateProjectDesign names no environment when the save changes the shared project row", async () => {
		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([[projects, [{ ...STORED_PROJECT, iac_version: "1.9.5" }]]]),
		});
		await updateProjectDesign("p1", "env-1", design({}) as never);
		expect(valuesFor(valuesSpy, auditLog)).toMatchObject({ action: "UPDATED" });
		expect(valuesFor(valuesSpy, auditLog)).not.toHaveProperty("changes.environment_id");
	});

	it("updateProjectDesign refuses a CHANGED value even when an older one is stored", async () => {
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[projectDatabases, [{ provider_config: { rds_extra_credentials: CREDS } }]],
			]),
		});
		await expect(
			updateProjectDesign(
				"p1",
				"env-1",
				design({ rds_extra_credentials: { ...CREDS, password: "hunter3" } }) as never,
			),
		).rejects.toBeInstanceOf(CredentialKnobRefusedError);
	});

	it("a design with no credential key saves as before", async () => {
		const { valuesSpy } = setupDb({});
		await updateProjectDesign("p1", "env-1", design({ rds_default_username: "svc" }) as never);
		expect(valueRowsFor(valuesSpy, projectDatabases)[0]?.provider_config).toEqual({
			rds_default_username: "svc",
		});
	});

	it("reconcileEnvironmentComponents (promotion) refuses it before the clear", async () => {
		const { deleteSpy } = setupDb({});
		await expect(
			reconcileEnvironmentComponents("p1", "env-1", design({ rds_extra_credentials: CREDS }) as never),
		).rejects.toBeInstanceOf(CredentialKnobRefusedError);
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	// A legacy secret value stored on the base env (before #5565) stays there, but duplicating the
	// environment must not multiply it: the new env's secret is written without it, and with
	// everything else it had. Remove the strip from duplicateEnvironment and this goes red — the
	// guard alone would grandfather the value and copy it in plaintext.
	it("duplicateEnvironment does not copy a legacy credential into the new environment", async () => {
		const envRow = { id: "env-1", org_id: "org-1", name: "production", stage: "production", status: "DRAFT", is_default: true, region: null };
		let envCall = 0;
		const { valuesSpy } = setupDb({
			select: new Map<unknown, RowsResolver>([
				[projects, [{ id: "p1", org_id: "org-1", project_name: "Shop", region: "us-east-1", iac_version: "1.11.4", cloud_identity_id: null }]],
				// getProject's env list, then the base env, then "is the new name taken?" → no; every other
				// read (the host cluster for the placement) sees the base, on its own cluster's Fabric.
				[projectEnvironments, () => (++envCall === 3 ? [] : [{ ...envRow, fabric_id: "fabric-1", placement_mode: "dedicated" }])],
				[
					projectSecrets,
					[
						{
							id: "s1",
							environment_id: "env-1",
							name: "api-key",
							generate: false,
							provider_config: { value: "legacy-s3cr3t", keepers: { rotate: "1" } },
						},
					],
				],
			]),
			insert: new Map<unknown, RowsResolver>([[projectEnvironments, [{ id: "env-2" }]]]),
		});
		await expect(duplicateEnvironment("p1", "env-1", "staging")).resolves.toMatchObject({ ok: true });
		expect(valuesFor(valuesSpy, projectEnvironments)).toMatchObject({
			fabric_id: "fabric-1",
			placement_mode: "namespace",
		});
		const copied = valueRowsFor(valuesSpy, projectSecrets);
		expect(copied[0]).toMatchObject({ name: "api-key", environment_id: "env-2", provider_config: { keepers: { rotate: "1" } } });
		expect(JSON.stringify(copied)).not.toContain("legacy-s3cr3t");
	});

	it("tryDuplicateProjectForProvider explains a refused credential instead of a digest", async () => {
		duplicateFixture("My App");
		vi.mocked(withScope).mockImplementation((() => {
			throw new CredentialKnobRefusedError("refused", 'database "orders": rds_extra_credentials');
		}) as never);
		const res = await tryDuplicateProjectForProvider("p1", "ci-target", "europe-west1");
		expect(res).toEqual({
			ok: false,
			error: expect.stringContaining('database "orders": rds_extra_credentials'),
			field: "form",
		});
		expect(res).toHaveProperty("error", expect.stringContaining("Remove the stored value"));
	});

	it("tryCreateProject returns the refusal as a value and writes nothing", async () => {
		const { insertSpy } = setupDb({ select: new Map([[projects, []]]) });
		const r = await tryCreateProject(design({ rds_extra_credentials: CREDS }) as never);
		expect(r).toEqual({ ok: false, error: expect.stringContaining("rds_extra_credentials") });
		expect(JSON.stringify(r)).not.toContain("hunter2");
		expect(insertSpy).not.toHaveBeenCalled();
	});
});

// ============================================================
// Which cloud identities a design write may name, and a job may carry
// ============================================================

// `projects.cloud_identity_id` and each component's are plain foreign keys, which ignore RLS. So the
// design writes check every id they store against the rule the console reads identities with: an
// `org` identity of the active org, or a PERSON's own `personal` one (lib/cloud-providers/
// design-identities.ts). A CLI service token reaches these actions through `runWithActor` with the
// MINTER as `userId`, and gets the org arm only. An id the project already stores passes unchanged.
//
// The fake `cloud_identities` table below answers a WHERE by its rendered parameters: a row is
// returned when its id is asked for and, for a scoped read, its tenancy values are too. It is a
// stand-in for the predicate, not a copy of it — the SQL itself is run against Postgres in
// tests/integration/identity-binding.test.ts.
describe("design writes name only cloud identities the caller may use", () => {
	interface IdentityRow {
		id: string;
		org_id: string;
		user_id: string;
		scope: "org" | "personal";
		provider: string;
	}
	const ORG_ID = "ci-org";
	const FOREIGN = "ci-foreign";
	const MINE = "ci-mine";
	const THEIRS = "ci-theirs";
	const IDENTITIES: IdentityRow[] = [
		{ id: ORG_ID, org_id: "org-1", user_id: "user-9", scope: "org", provider: "aws" },
		{ id: FOREIGN, org_id: "org-2", user_id: "user-7", scope: "org", provider: "aws" },
		{ id: MINE, org_id: "org-1", user_id: "user-1", scope: "personal", provider: "aws" },
		{ id: THEIRS, org_id: "org-1", user_id: "user-2", scope: "personal", provider: "aws" },
	];
	/** The fake table: see the block comment above. */
	const identityTable: RowsResolver = (where) => {
		const params = where instanceof SQL ? new PgDialect().sqlToQuery(where).params : [];
		const scoped = params.includes("org") || params.includes("personal");
		return IDENTITIES.filter(
			(r) =>
				params.includes(r.id) &&
				(!scoped ||
					(r.scope === "org"
						? params.includes("org") && params.includes(r.org_id)
						: params.includes("personal") && params.includes(r.user_id))),
		).map((r) => ({ id: r.id, provider: r.provider }));
	};
	const design = (projectIdentity: string, dbIdentity?: string) => ({
		project: {
			project_name: "Shop",
			environment_stage: "production",
			region: "us-east-1",
			cloud_identity_id: projectIdentity,
			iac_version: "1.11.4",
		},
		network: { provision_network: true, cidr_block: "10.0.0.0/16", single_nat_gateway: true },
		cluster: {
			cluster_version: "1.31",
			instance_types: ["m5.large"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
			cluster_admins: [],
			provider_config: {},
		},
		dns: { enabled: false },
		repositories: {},
		databases: [
			{ name: "orders", engine: "postgres", cloud_identity_id: dbIdentity ?? null },
		],
	});
	/** A db whose project row stores `stored` as its identity. */
	const db = (stored: string | null = ORG_ID) =>
		setupDb({
			select: new Map<unknown, RowsResolver>([
				[cloudIdentities, identityTable],
				[projects, [{ cloud_identity_id: stored }]],
			]),
		});
	const asServiceToken = () =>
		vi.mocked(authorize).mockResolvedValue({
			userId: "user-1",
			orgId: "org-1",
			credential: "service_token",
		} as never);

	it("refuses another org's identity before touching a row", async () => {
		const { deleteSpy, insertSpy, setSpy } = db();
		const save = updateProjectDesign("p1", "env-1", design(FOREIGN) as never);
		await expect(save).rejects.toBeInstanceOf(CloudIdentityRefusedError);
		await expect(save).rejects.toThrow(/\(project\)/);
		expect(deleteSpy).not.toHaveBeenCalled();
		expect(insertSpy).not.toHaveBeenCalled();
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("refuses another member's personal identity", async () => {
		const { setSpy } = db();
		await expect(
			updateProjectDesign("p1", "env-1", design(THEIRS) as never),
		).rejects.toBeInstanceOf(CloudIdentityRefusedError);
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("refuses it on a component, naming the component", async () => {
		db();
		await expect(
			updateProjectDesign("p1", "env-1", design(ORG_ID, THEIRS) as never),
		).rejects.toThrow(/databases "orders"/);
	});

	it("keeps an identity the project already stores, so an existing binding stays editable", async () => {
		const { setSpy } = db(THEIRS);
		await updateProjectDesign("p1", "env-1", design(THEIRS) as never);
		expect(setSpy).toHaveBeenCalledWith(
			projects,
			expect.objectContaining({ cloud_identity_id: THEIRS }),
		);
	});

	it("accepts the org's identity and the person's own personal one", async () => {
		const { setSpy } = db();
		await updateProjectDesign("p1", "env-1", design(MINE, ORG_ID) as never);
		expect(setSpy).toHaveBeenCalledWith(
			projects,
			expect.objectContaining({ cloud_identity_id: MINE }),
		);
	});

	it("refuses a service token its minter's personal identity", async () => {
		asServiceToken();
		const { setSpy } = db();
		const save = updateProjectDesign("p1", "env-1", design(MINE) as never);
		await expect(save).rejects.toThrow(/service token can use only/);
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("createProject refuses an identity the caller may not use, and tryCreateProject returns the sentence", async () => {
		const { insertSpy } = db();
		const r = await tryCreateProject(design(THEIRS) as never);
		expect(r).toEqual({ ok: false, error: expect.stringContaining("not available to you here") });
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("a service token's PLAN of a project bound to its minter's personal identity is refused", async () => {
		asServiceToken();
		const { insertSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, identityTable],
					[projects, [{ id: "p1", org_id: "org-1", cloud_identity_id: MINE, region: "us-east-1" }]],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await expect(planProject("p1")).rejects.toThrow(/personal cloud account, and a service token/);
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
	});

	it("the same PLAN by the person who owns the identity is queued", async () => {
		const { insertSpy } = setupDb({
			select: snapshotSelect(
				new Map<unknown, RowsResolver>([
					[cloudIdentities, identityTable],
					[projects, [{ id: "p1", org_id: "org-1", cloud_identity_id: MINE, region: "us-east-1" }]],
				]),
			),
			insert: new Map([[jobs, [{ id: "job-1" }]]]),
		});
		await expect(planProject("p1")).resolves.toEqual({ jobId: "job-1" });
		expect(insertSpy).toHaveBeenCalledWith(jobs);
	});
});

// ============================================================
// A project on a cloud this deployment does not offer (#6964)
// ============================================================

// #6811 made `assertProjectCloudOffered`; #6964 calls it from `buildConfigSnapshot` for the three
// job kinds that put something new on the project's cloud (plan, deploy, and a build, whose success
// chains a deploy). Everything else stays open for such a project, so both halves are pinned here:
// the refusals, and a drift check, a destroy and a destroy plan that still queue. The cloud is read
// from the stored account row (`cloudIdentities` below), never from the caller.
/**
 * The default snapshot environment, deployed: what the drift enqueue's footprint read answers for it
 * (`lastDeployedAt`, `tornDown`, `partial` are that read's columns; the snapshot read ignores them).
 */
const DEPLOYED_ENV = {
	id: "env-1",
	name: "production",
	stage: "production",
	status: "ACTIVE",
	is_default: true,
	region: null,
	fabric_id: "fab-1",
	placement_mode: "dedicated",
	lastDeployedAt: new Date("2026-12-20T00:00:00Z"),
	tornDown: false,
	partial: false,
};

// Beta-r3, 2026-12-21: drift checks on a destroyed environment were queued and every one FAILED (a
// refresh-only plan over the emptied state trips the template's own locals). A drift check with
// nothing deployed is refused with the reason, and no job is queued.
describe("queueDriftDetection on an environment with nothing deployed", () => {
	/** The snapshot fixture, with the environment's footprint read answering `env`. */
	const withEnv = (env: Record<string, unknown>) => {
		const select = snapshotSelect();
		select.set(projectEnvironments, [{ ...DEPLOYED_ENV, ...env }]);
		return select;
	};

	it("queues a check on a deployed environment", async () => {
		const { valuesSpy } = setupDb({ select: withEnv({}), insert: new Map([[jobs, [{ id: "job-d" }]]]) });
		await expect(queueDriftDetection("p1")).resolves.toEqual({ jobId: "job-d" });
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "DETECT_DRIFT" });
	});

	it("refuses a destroyed environment, even after a plan moved it back to DRAFT", async () => {
		const { insertSpy } = setupDb({
			select: withEnv({ status: "DRAFT", lastDeployedAt: null, tornDown: true }),
			insert: new Map([[jobs, [{ id: "job-d" }]]]),
		});
		await expect(tryQueueDriftDetection("p1")).resolves.toEqual({
			ok: false,
			error: expect.stringContaining("This environment was destroyed"),
		});
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
	});

	it("refuses one marked destroyed by hand (no DESTROY job)", async () => {
		const { insertSpy } = setupDb({
			select: withEnv({ status: "DESTROYED", lastDeployedAt: null }),
			insert: new Map([[jobs, [{ id: "x" }]]]),
		});
		await expect(queueDriftDetection("p1")).rejects.toThrow("This environment was destroyed");
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
	});

	it("refuses one never deployed, and one released", async () => {
		setupDb({ select: withEnv({ status: "DRAFT", lastDeployedAt: null }), insert: new Map([[jobs, [{ id: "x" }]]]) });
		await expect(tryQueueDriftDetection("p1")).resolves.toEqual({
			ok: false,
			error: expect.stringContaining("has not been deployed yet"),
		});
		setupDb({ select: withEnv({ status: "RELEASED" }), insert: new Map([[jobs, [{ id: "x" }]]]) });
		await expect(tryQueueDriftDetection("p1")).resolves.toEqual({
			ok: false,
			error: expect.stringContaining("was released"),
		});
	});

	it("still checks a deploy that stopped part-way: its resources may exist", async () => {
		const { valuesSpy } = setupDb({
			select: withEnv({ status: "FAILED", lastDeployedAt: null, partial: true }),
			insert: new Map([[jobs, [{ id: "job-p" }]]]),
		});
		await expect(queueDriftDetection("p1")).resolves.toEqual({ jobId: "job-p" });
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "DETECT_DRIFT" });
	});
});

describe("a project on a cloud this deployment does not offer (#6964)", () => {
	// No provisionable cloud is hidden in the real catalog since the founder's ruling of 2026-12-10,
	// so Alibaba is marked hidden for this block (tests/support/hidden-provisionable-cloud.ts).
	hideCloudInCatalog("alibaba");

	/** The snapshot fixture with the project's account on Alibaba, hidden for this block. */
	const onAlibaba = () =>
		snapshotSelect(
			new Map<unknown, RowsResolver>([[cloudIdentities, [{ id: "ci-1", provider: "alibaba" }]]]),
		);
	const REFUSAL = "Alibaba Cloud is not available in this release.";

	it("refuses a plan, and queues nothing", async () => {
		const { insertSpy } = setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-1" }]]]) });
		await expect(planProject("p1")).rejects.toBeInstanceOf(CloudNotOfferedError);
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("returns the refusal as a value to the console, naming the cloud", async () => {
		setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-1" }]]]) });
		await expect(tryPlanProject("p1")).resolves.toEqual({ ok: false, error: REFUSAL });
		await expect(tryProvisionProject("p1", "plan-3")).resolves.toEqual({ ok: false, error: REFUSAL });
	});

	it("refuses a deploy before its plan is even looked up", async () => {
		const { insertSpy } = setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-7" }]]]) });
		await expect(provisionProject("p1", "plan-3")).rejects.toBeInstanceOf(CloudNotOfferedError);
		expect(resolveReviewedPlan).not.toHaveBeenCalled();
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
	});

	it("refuses a build, whose success would chain a deploy", async () => {
		const { insertSpy } = setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-b" }]]]) });
		await expect(buildProject("p1")).rejects.toBeInstanceOf(CloudNotOfferedError);
		expect(insertSpy).not.toHaveBeenCalledWith(jobs);
	});

	it("still queues a drift check", async () => {
		const select = onAlibaba();
		select.set(projectEnvironments, [{ ...DEPLOYED_ENV }]);
		const { valuesSpy } = setupDb({ select, insert: new Map([[jobs, [{ id: "job-d" }]]]) });
		await expect(queueDriftDetection("p1")).resolves.toEqual({ jobId: "job-d" });
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "DETECT_DRIFT" });
	});

	it("still queues a destroy", async () => {
		const { valuesSpy } = setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-x" }]]]) });
		await destroyProject("p1");
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "DESTROY" });
	});

	it("still queues a destroy plan, the teardown's review", async () => {
		const { valuesSpy } = setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-p" }]]]) });
		await expect(planProject("p1", null, null, null, { destroy: true })).resolves.toEqual({ jobId: "job-p" });
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "PLAN", destroy_plan: true });
	});

	it("plans it once the operator setting offers the cloud again", async () => {
		const { valuesSpy } = setupDb({ select: onAlibaba(), insert: new Map([[jobs, [{ id: "job-1" }]]]) });
		await expect(withHiddenClouds(["alibaba"], () => planProject("p1"))).resolves.toEqual({ jobId: "job-1" });
		expect(valuesFor(valuesSpy, jobs)).toMatchObject({ job_type: "PLAN" });
	});
});

// ── #10688 (GP-X-11, DECISIONS A-33/A-34): recorded once, after it happens ─────────────────────────
// The deploy, plan, destroy and drift actions used to record "deployed" / "planned" in `authorize()`,
// before any gate ran. They now authorize deferred and record the catalogued event only once the job
// exists and its apply authorization passed. These drive the REAL actions.
describe("a job action records its event after the job exists (#10688)", () => {
	/** Every recordAllowed call's recorded action (`recordAs`, else the PDP verb). */
	const recordedEvents = () =>
		vi.mocked(recordAllowed).mock.calls.map(([, action, , opts]) => opts?.recordAs ?? action);
	/** The deploy was authorized WITHOUT a record (the PDP's `authorize()` writes its row on allow, before
	 *  any refusal below it), and nothing was recorded after: the refused deploy left no row at all. */
	const noDeployRow = () => {
		expect(authorizeDeferred).toHaveBeenCalledWith("deploy", { type: "project", id: "p1" });
		expect(recordedEvents()).toEqual([]);
	};

	it("a refused deploy writes no deploy row — no reviewed plan (validation)", async () => {
		setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-r1" }]]]) });
		await expect(tryProvisionProject("p1")).resolves.toMatchObject({ ok: false });
		noDeployRow();
	});

	it("a refused deploy writes no deploy row — the plan limit", async () => {
		vi.mocked(assertUsageAllowed).mockRejectedValueOnce(new UsageLimitError("Free plan limit reached — upgrade to keep deploying.", true));
		setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-r2" }]]]) });
		await expect(tryProvisionProject("p1", "plan-3")).resolves.toMatchObject({ ok: false });
		noDeployRow();
	});

	it("a refused deploy writes no deploy row — a deploy-time gate (no cloud account)", async () => {
		setupDb({ select: snapshotSelect(new Map([[projects, [{ id: "p1", org_id: "org-1", cloud_identity_id: null, region: "x" }]]])) });
		await expect(tryProvisionProject("p1", "plan-3")).resolves.toMatchObject({ ok: false });
		noDeployRow();
	});

	it("a refused deploy writes no deploy row — the approval it needed was refused", async () => {
		vi.mocked(authorizeApply).mockRejectedValueOnce(new ApplyAuthorizationError("approval_invalid", "That approval was denied."));
		setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-r4" }]]]) });
		await expect(tryProvisionProject("p1", "plan-3", null, null, null, "appr-denied")).resolves.toEqual({
			ok: false,
			error: "That approval was denied.",
		});
		noDeployRow();
		expect(notifyScaler).not.toHaveBeenCalled();
	});

	it("a queued deploy records deploy.requested once, after the job insert, with its job, environment and approval", async () => {
		vi.mocked(authorizeApply).mockResolvedValueOnce({ approvalId: "appr-1" });
		const { valuesSpy } = setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-ok" }]]]) });
		await expect(provisionProject("p1", "plan-3")).resolves.toEqual({ jobId: "job-ok" });
		expect(recordedEvents()).toEqual(["deploy.requested"]);
		expect(recordAllowed).toHaveBeenCalledWith(
			expect.anything(),
			"deploy",
			{ type: "project", id: "p1" },
			expect.objectContaining({
				recordAs: "deploy.requested",
				place: { projectId: "p1", environmentId: "env-1", jobId: "job-ok", approvalId: "appr-1" },
				details: { kind: "plan", plan_sha256: "a".repeat(64), cost_delta_monthly: null },
			}),
		);
		// After the job row was written, never before it.
		const insertedAt = Math.min(...valuesSpy.mock.invocationCallOrder);
		expect(vi.mocked(recordAllowed).mock.invocationCallOrder[0]).toBeGreaterThan(insertedAt);
	});

	it("a queued plan records plan.queued with its job and environment", async () => {
		setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-p" }]]]) });
		await planProject("p1");
		expect(recordedEvents()).toEqual(["plan.queued"]);
		expect(recordAllowed).toHaveBeenCalledWith(
			expect.anything(),
			"plan",
			{ type: "project", id: "p1" },
			expect.objectContaining({ place: { projectId: "p1", environmentId: "env-1", jobId: "job-p" } }),
		);
	});

	it("a refused plan records nothing", async () => {
		setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-p2" }]]]), envCasUpdated: false });
		await expect(tryPlanProject("p1")).resolves.toMatchObject({ ok: false });
		expect(recordedEvents()).toEqual([]);
	});

	it("a drift check records no deploy row when queued: its row is its outcome, from the runner's report", async () => {
		const select = snapshotSelect();
		select.set(projectEnvironments, [{ ...DEPLOYED_ENV }]);
		setupDb({ select, insert: new Map([[jobs, [{ id: "job-d" }]]]) });
		await expect(queueDriftDetection("p1")).resolves.toEqual({ jobId: "job-d" });
		expect(authorizeDeferred).toHaveBeenCalledWith("deploy", { type: "project", id: "p1" });
		expect(recordedEvents()).toEqual([]);
	});

	it("a queued destroy records environment.destroy_requested with its job and approval", async () => {
		vi.mocked(authorizeApply).mockResolvedValueOnce({ approvalId: "appr-d" });
		setupDb({ select: snapshotSelect(), insert: new Map([[jobs, [{ id: "job-x" }]]]) });
		await destroyProject("p1");
		expect(recordedEvents()).toEqual(["environment.destroy_requested"]);
		expect(recordAllowed).toHaveBeenCalledWith(
			expect.anything(),
			"destroy",
			{ type: "project", id: "p1" },
			expect.objectContaining({ place: { projectId: "p1", environmentId: "env-1", jobId: "job-x", approvalId: "appr-d" } }),
		);
	});

	it("adding an environment records environment.created with the environment's name, not 'updated project'", async () => {
		setupDb({
			select: new Map([[projects, [{ org_id: "org-1" }]]]),
			insert: new Map([[projectEnvironments, [{ id: "env-2", name: "staging" }]]]),
		});
		await addEnvironment("p1", { name: "staging", stage: "staging", region: null, placement: "dedicated" });
		expect(authorizeDeferred).toHaveBeenCalledWith("edit", { type: "project", id: "p1" });
		expect(recordAllowed).toHaveBeenCalledWith(expect.anything(), "edit", { type: "project", id: "p1" }, {
			recordAs: "environment.created",
			resourceName: "staging",
			place: { projectId: "p1", environmentId: "env-2" },
		});
	});
});
