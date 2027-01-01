// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The MCP design tools (lib/ai/mcp/design.ts) over stood-in dependencies:
//
//   - validate_design returns the board validator's problems as data, each with a JSON Pointer;
//   - apply_design_patch reads (and so authorizes) the design first, answers a repeated key with the
//     revision its first write made and writes nothing, refuses a stale base revision as a conflict,
//     returns patch and validation problems as data, and saves only a design the validator accepts;
//   - create_project answers a repeated key and request with the project it created, refuses the key
//     with any other request, refuses a taken name as
//     data, takes the name argument as the project's name, and returns a server refusal as data;
//   - open_change_pull_request (#8481) hands the writer the MCP client's marker, answers a render in
//     flight and an opened pull request, and returns a refusal as data with its sentence.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { EXTERNAL_TOOLS } from "@/lib/ai/mcp/surface";
import { AGENTS_OFF_PRODUCTION_NOTICE, createDesignHandlers, type DesignDeps, validateDesign } from "@/lib/ai/mcp/design";
import type { HandlerContext } from "@/lib/ai/mcp/served";
import type { EnvironmentWire } from "@/lib/environments/add-environment";

const CTX: HandlerContext = {
	actor: { userId: "user-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1" },
	appOrigin: "https://console.example",
};

/** A design the board's validator accepts. */
const DESIGN = {
	project: {
		project_name: "api",
		environment_stage: "development",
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
	databases: [],
	caches: [],
	queues: [],
	topics: [],
	nosql_tables: [],
	secrets: [],
};

/** Dependencies that fail loudly unless a test stands one in. */
function deps(over: Partial<DesignDeps> = {}): DesignDeps {
	const unexpected = (name: string) =>
		vi.fn(async () => {
			throw new Error(`unexpected call: ${name}`);
		});
	return {
		readDesign: vi.fn(async () => DESIGN),
		designRevision: vi.fn(async () => 7),
		findKeyedWrite: vi.fn(async () => null),
		findProjectByName: vi.fn(async () => null),
		findKeyedCreate: vi.fn(async () => null),
		requestHash: (request) => `req:${JSON.stringify(request)}`,
		keyHash: (actor, key) => `hash:${actor.userId}:${key}`,
		writeDesign: unexpected("writeDesign"),
		createProject: unexpected("createProject"),
		openChangePullRequest: unexpected("openChangePullRequest"),
		createEnvironment: unexpected("createEnvironment"),
		cloudAccountProvider: unexpected("cloudAccountProvider"),
		scansProposal: unexpected("scansProposal"),
		attachScans: unexpected("attachScans"),
		createdProject: vi.fn(async () => ({ slug: "billing", orgSlug: "acme", environmentIds: ["env-1"], proposalId: null })),
		agentsKeptOffProduction: vi.fn(async () => false),
		...over,
	};
}

const PATCH = {
	project_id: "p1",
	base_revision: 7,
	patch: [{ op: "replace", path: "/project/region", value: "eu-central-1" }],
	idempotency_key: "patch-key-1",
};

describe("validate_design", () => {
	it("accepts a valid design", async () => {
		expect(await createDesignHandlers(deps()).validate_design.call({ design: DESIGN }, CTX)).toEqual({ valid: true, errors: [] });
	});

	it("returns each problem as data with its JSON Pointer", async () => {
		const result = await createDesignHandlers(deps()).validate_design.call(
			{ design: { ...DESIGN, network: { ...DESIGN.network, cidr_block: 7 } } },
			CTX,
		);
		expect(result).toMatchObject({ valid: false, errors: [expect.objectContaining({ path: "/network/cidr_block", fix: null })] });
	});

	it("refuses an empty document", () => {
		expect(validateDesign({}).ok).toBe(false);
	});

	it("refuses a second database on a cloud that builds only the first, at its JSON Pointer", async () => {
		const d = deps({ cloudAccountProvider: vi.fn(async () => "aws" as const) });
		const result = await createDesignHandlers(d).validate_design.call(
			{ design: { ...DESIGN, databases: [{ name: "orders" }, { name: "billing" }] } },
			CTX,
		);
		expect(result).toMatchObject({
			valid: false,
			errors: expect.arrayContaining([
				expect.objectContaining({
					path: "/databases/1",
					code: "unsupported_on_cloud",
					message: expect.stringContaining("AWS supports one database per environment today"),
				}),
			]),
		});
		expect(d.cloudAccountProvider).toHaveBeenCalledWith(DESIGN.project.cloud_identity_id);
	});

	it("does not limit a design with one of each, and asks no cloud for it", async () => {
		const d = deps({ cloudAccountProvider: vi.fn(async () => "aws" as const) });
		await createDesignHandlers(d).validate_design.call({ design: DESIGN }, CTX);
		expect(d.cloudAccountProvider).not.toHaveBeenCalled();
	});

	it("accepts two caches on Hetzner, which builds each one", async () => {
		const d = deps({ cloudAccountProvider: vi.fn(async () => "hetzner" as const) });
		const result = await createDesignHandlers(d).validate_design.call(
			{ design: { ...DESIGN, caches: [{ name: "sessions" }, { name: "rate" }] } },
			CTX,
		);
		expect(result).toMatchObject({ errors: expect.not.arrayContaining([expect.objectContaining({ code: "unsupported_on_cloud" })]) });
	});
});

describe("unknown keys are refused, never dropped (SL-D16)", () => {
	it("validate_design names a misspelt key and the keys allowed where it stands", () => {
		const result = validateDesign({ ...DESIGN, project: { ...DESIGN.project, regoin: "eu-west-1" } });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		const problem = result.errors.find((e) => e.code === "unknown_key");
		expect(problem).toMatchObject({ path: "/project/regoin" });
		expect(problem?.message).toContain("Allowed keys:");
		expect(problem?.message).toContain("region");
	});

	it("refuses a key a patch adds, but not one the stored design already carried", async () => {
		const writeDesign = vi.fn(async () => ({ ok: true as const, value: null }));
		const added = deps({ writeDesign });
		const refused = await createDesignHandlers(added).apply_design_patch.call(
			{ ...PATCH, patch: [{ op: "add", path: "/project/regoin", value: "eu-central-1" }] },
			CTX,
		);
		expect(refused).toMatchObject({ status: "invalid", errors: [expect.objectContaining({ code: "unknown_key", path: "/project/regoin" })] });
		expect(writeDesign).not.toHaveBeenCalled();

		const stored = { ...DESIGN, project: { ...DESIGN.project, legacy_flag: true } };
		const carried = deps({ readDesign: vi.fn(async () => stored), writeDesign, findKeyedWrite: vi.fn<DesignDeps["findKeyedWrite"]>().mockResolvedValueOnce(null).mockResolvedValueOnce(9) });
		expect(await createDesignHandlers(carried).apply_design_patch.call(PATCH, CTX)).toMatchObject({ status: "applied", errors: [] });
	});
});

describe("apply_design_patch", () => {
	it("saves the patched design under the caller's key and answers the revision that write made", async () => {
		const writeDesign = vi.fn(async () => ({ ok: true as const, value: null }));
		const findKeyedWrite = vi.fn<DesignDeps["findKeyedWrite"]>().mockResolvedValueOnce(null).mockResolvedValueOnce(9);
		const d = deps({ writeDesign, findKeyedWrite });
		expect(await createDesignHandlers(d).apply_design_patch.call({ ...PATCH, environment_id: "e1" }, CTX)).toEqual({
			status: "applied",
			revision: 9,
			current_revision: null,
			errors: [],
			pull_request_url: null,
		});
		expect(d.readDesign).toHaveBeenCalledWith("p1", "e1");
		expect(writeDesign).toHaveBeenCalledWith({
			projectId: "p1",
			environmentId: "e1",
			design: expect.objectContaining({ project: expect.objectContaining({ region: "eu-central-1" }) }),
			keyHash: "hash:user-1:patch-key-1",
		});
	});

	it("falls back to the project's revision when the keyed row cannot be read back", async () => {
		const designRevision = vi.fn<DesignDeps["designRevision"]>().mockResolvedValueOnce(7).mockResolvedValueOnce(12);
		const d = deps({ designRevision, writeDesign: vi.fn(async () => ({ ok: true as const, value: null })) });
		expect(await createDesignHandlers(d).apply_design_patch.call(PATCH, CTX)).toMatchObject({ status: "applied", revision: 12 });
	});

	it("answers a repeated key with the first write's revision and writes nothing", async () => {
		const d = deps({ findKeyedWrite: vi.fn(async () => 9) });
		expect(await createDesignHandlers(d).apply_design_patch.call(PATCH, CTX)).toMatchObject({ status: "applied", revision: 9 });
		expect(d.writeDesign).not.toHaveBeenCalled();
		expect(d.designRevision).not.toHaveBeenCalled();
	});

	it("reads the design before anything else, so an unauthorized caller learns nothing", async () => {
		const d = deps({ readDesign: vi.fn(async () => Promise.reject(new Error("Forbidden"))) });
		await expect(createDesignHandlers(d).apply_design_patch.call(PATCH, CTX)).rejects.toThrow("Forbidden");
		expect(d.findKeyedWrite).not.toHaveBeenCalled();
		expect(d.designRevision).not.toHaveBeenCalled();
	});

	it("checks the base revision of the environment it patches, not the project's (#5)", async () => {
		const designRevision = vi.fn<DesignDeps["designRevision"]>(async () => 7);
		const d = deps({
			designRevision,
			findKeyedWrite: vi.fn<DesignDeps["findKeyedWrite"]>().mockResolvedValueOnce(null).mockResolvedValueOnce(9),
			writeDesign: vi.fn(async () => ({ ok: true as const, value: null })),
		});
		expect(await createDesignHandlers(d).apply_design_patch.call({ ...PATCH, environment_id: "e2" }, CTX)).toMatchObject({
			status: "applied",
		});
		expect(designRevision).toHaveBeenCalledWith(CTX.actor, "p1", "e2");
	});

	it("refuses a stale base revision as a conflict naming the current one", async () => {
		const d = deps({ designRevision: vi.fn(async () => 8) });
		expect(await createDesignHandlers(d).apply_design_patch.call(PATCH, CTX)).toEqual({
			status: "conflict",
			revision: null,
			current_revision: 8,
			errors: [],
			pull_request_url: null,
		});
		expect(d.writeDesign).not.toHaveBeenCalled();
	});

	it("returns a patch that does not apply as data", async () => {
		const d = deps();
		const result = await createDesignHandlers(d).apply_design_patch.call(
			{ ...PATCH, patch: [{ op: "remove", path: "/nope" }] },
			CTX,
		);
		expect(result).toMatchObject({ status: "invalid", errors: [{ path: "/nope", code: "path_not_found" }] });
		expect(d.writeDesign).not.toHaveBeenCalled();
	});

	it("returns a patched design the validator refuses as data", async () => {
		const d = deps();
		const result = await createDesignHandlers(d).apply_design_patch.call(
			{ ...PATCH, patch: [{ op: "replace", path: "/network/cidr_block", value: 7 }] },
			CTX,
		);
		expect(result).toMatchObject({ status: "invalid", errors: [{ path: "/network/cidr_block" }] });
		expect(d.writeDesign).not.toHaveBeenCalled();
	});

	it("returns a refusal from the save as data", async () => {
		const d = deps({ writeDesign: vi.fn(async () => ({ ok: false as const, error: "That environment was not found in this project." })) });
		expect(await createDesignHandlers(d).apply_design_patch.call(PATCH, CTX)).toMatchObject({
			status: "invalid",
			errors: [{ path: "", code: "refused", message: "That environment was not found in this project." }],
		});
	});
});

describe("create_project", () => {
	const CREATE = { name: "billing", design: DESIGN, idempotency_key: "create-key-1" };

	it("creates the project under the name argument and the caller's key", async () => {
		const createProject = vi.fn(async () => ({ ok: true as const, value: { projectId: "p9" } }));
		const d = deps({ createProject, findKeyedWrite: vi.fn(async () => 31) });
		expect(await createDesignHandlers(d).create_project.call(CREATE, CTX)).toEqual({
			status: "created",
			project_id: "p9",
			revision: 31,
			slug: "billing",
			url: "https://console.example/acme/billing/architecture",
			environment_ids: ["env-1"],
			proposal_id: null,
			notice: null,
			errors: [],
		});
		expect(createProject).toHaveBeenCalledWith({
			design: expect.objectContaining({ project: expect.objectContaining({ project_name: "billing" }) }),
			keyHash: "hash:user-1:create-key-1",
			requestHash: `req:${JSON.stringify({ name: "billing", design: DESIGN })}`,
		});
	});

	it("answers revision 0 when the creation row cannot be read back", async () => {
		const d = deps({ createProject: vi.fn(async () => ({ ok: true as const, value: { projectId: "p9" } })) });
		expect(await createDesignHandlers(d).create_project.call(CREATE, CTX)).toMatchObject({ revision: 0 });
	});

	const SAME_REQUEST = `req:${JSON.stringify({ name: "billing", design: DESIGN })}`;

	it("answers a repeated key and request with the project it created and creates nothing", async () => {
		const findKeyedCreate = vi.fn(async () => ({ projectId: "p9", revision: 31, projectName: "billing", requestHash: SAME_REQUEST }));
		const d = deps({ findKeyedCreate, findProjectByName: vi.fn(async () => "p9") });
		expect(await createDesignHandlers(d).create_project.call(CREATE, CTX)).toEqual({
			status: "created",
			project_id: "p9",
			revision: 31,
			slug: "billing",
			url: "https://console.example/acme/billing/architecture",
			environment_ids: ["env-1"],
			proposal_id: null,
			notice: null,
			errors: [],
		});
		expect(findKeyedCreate).toHaveBeenCalledWith(CTX.actor, "hash:user-1:create-key-1");
		expect(d.createProject).not.toHaveBeenCalled();
	});

	it("refuses the same key with a different request, even under a free name, and creates nothing", async () => {
		const findKeyedCreate = vi.fn(async () => ({ projectId: "p9", revision: 31, projectName: "billing", requestHash: SAME_REQUEST }));
		const d = deps({ findKeyedCreate });
		expect(await createDesignHandlers(d).create_project.call({ ...CREATE, name: "payments" }, CTX)).toMatchObject({
			status: "invalid",
			project_id: null,
			errors: [{ path: "/idempotency_key", code: "idempotency_key_reused" }],
		});
		expect(d.createProject).not.toHaveBeenCalled();
	});

	it("matches a key recorded before request hashes on its name alone", async () => {
		const findKeyedCreate = vi.fn(async () => ({ projectId: "p9", revision: 31, projectName: "Billing", requestHash: null }));
		const replay = await createDesignHandlers(deps({ findKeyedCreate })).create_project.call(CREATE, CTX);
		expect(replay).toMatchObject({ status: "created", project_id: "p9" });
		const other = await createDesignHandlers(deps({ findKeyedCreate })).create_project.call({ ...CREATE, name: "payments" }, CTX);
		expect(other).toMatchObject({ status: "invalid", errors: [{ code: "idempotency_key_reused" }] });
	});

	it("refuses a name another project holds, as data and without its id", async () => {
		const d = deps({ findProjectByName: vi.fn(async () => "p-other") });
		expect(await createDesignHandlers(d).create_project.call({ ...CREATE, name: " billing " }, CTX)).toEqual({
			status: "invalid",
			project_id: null,
			revision: null,
			slug: null,
			url: null,
			environment_ids: [],
			proposal_id: null,
			notice: null,
			errors: [
				{
					path: "/name",
					code: "name_taken",
					message: "A project named billing already exists in this organization.",
					fix: "Choose another name.",
				},
			],
		});
	});

	it("returns an invalid design as data, a design with no project section included", async () => {
		const d = deps();
		const result = await createDesignHandlers(d).create_project.call({ ...CREATE, design: { databases: [] } }, CTX);
		expect(result).toMatchObject({ status: "invalid", project_id: null });
		expect(d.createProject).not.toHaveBeenCalled();
	});

	// Two calls in flight at once both pass the checks above (neither has committed); the create's key
	// index makes one project and answers the other from it (lib/projects/create.ts, raced against
	// Postgres in tests/integration/project-create-key.test.ts). Here: what each call then says.
	it("answers two identical calls in flight with the same project", async () => {
		const createProject = vi.fn(async () => ({ ok: true as const, value: { projectId: "p9" } }));
		const handlers = createDesignHandlers(deps({ createProject }));
		const [a, b] = await Promise.all([handlers.create_project.call(CREATE, CTX), handlers.create_project.call(CREATE, CTX)]);
		expect(a).toMatchObject({ status: "created", project_id: "p9" });
		expect(b).toMatchObject({ status: "created", project_id: "p9" });
	});

	it("answers the loser of two calls with one key and different names as idempotency_key_reused", async () => {
		const createProject = vi
			.fn<DesignDeps["createProject"]>()
			.mockResolvedValueOnce({ ok: true, value: { projectId: "p9" } })
			.mockResolvedValueOnce({ ok: false, error: "This idempotency key was already used for a different create request.", keyReused: true });
		const handlers = createDesignHandlers(deps({ createProject }));
		const results = await Promise.all([
			handlers.create_project.call(CREATE, CTX),
			handlers.create_project.call({ ...CREATE, name: "payments" }, CTX),
		]);
		expect(results.filter((r) => r.status === "created")).toHaveLength(1);
		expect(results.find((r) => r.status === "invalid")).toMatchObject({
			errors: [{ path: "/idempotency_key", code: "idempotency_key_reused" }],
		});
	});

	describe("the shorthand", () => {
		const ACCOUNT = "660e8400-e29b-41d4-a716-446655440000";
		const SHORT = { name: "billing", cloud_account: ACCOUNT, region: "eu-west-1", idempotency_key: "create-key-2" };
		const created = () => vi.fn<DesignDeps["createProject"]>(async () => ({ ok: true, value: { projectId: "p9" } }));

		it("refuses scans to a connection limited to some projects, before reading them, and lets it use a template", async () => {
			const limited: HandlerContext = { ...CTX, actor: { ...CTX.actor, ceiling: { scopes: [], projectIds: ["p1"] } } };
			const d = deps({
				cloudAccountProvider: vi.fn(async () => "aws" as const),
				scansProposal: vi.fn(async () => ({ state: "ready" as const, proposalId: "prop-1" })),
				createProject: created(),
			});
			const scans = await createDesignHandlers(d).create_project.call(
				{ ...SHORT, from_scans: ["33333333-3333-4333-8333-333333333333"] },
				limited,
			);
			expect(scans).toMatchObject({
				errors: [{ path: "/from_scans", code: "scans_need_unlimited_credential", message: "A credential limited to some projects cannot use scans, which belong to no project." }],
			});
			expect(d.scansProposal).not.toHaveBeenCalled();
			expect(d.createProject).not.toHaveBeenCalled();
			expect(await createDesignHandlers(d).create_project.call({ ...SHORT, template: "standard", idempotency_key: "create-key-9" }, limited)).toMatchObject({
				status: "created",
			});
		});

		it("builds a template's design on the account's cloud, as the create page does", async () => {
			const createProject = created();
			const d = deps({ createProject, cloudAccountProvider: vi.fn(async () => "aws" as const) });
			const result = await createDesignHandlers(d).create_project.call({ ...SHORT, template: "standard" }, CTX);
			expect(result).toMatchObject({ status: "created", project_id: "p9", slug: "billing", proposal_id: null });
			const design = createProject.mock.calls[0]?.[0].design;
			expect(design?.project).toMatchObject({ project_name: "billing", region: "eu-west-1", cloud_identity_id: ACCOUNT });
			expect(design?.cluster).toBeTruthy();
			expect(createProject.mock.calls[0]?.[0].requestHash).toBe(
				`req:${JSON.stringify({ name: "billing", cloud_account: ACCOUNT, region: "eu-west-1", template: "standard", from_scans: null })}`,
			);
		});

		describe("the stage (A-19)", () => {
			it("starts with production, the template's own, when the organization lets agents reach production", async () => {
				const createProject = created();
				const d = deps({ createProject, cloudAccountProvider: vi.fn(async () => "aws" as const) });
				const result = await createDesignHandlers(d).create_project.call({ ...SHORT, template: "standard" }, CTX);
				expect(result).toMatchObject({ status: "created", notice: null });
				expect(createProject.mock.calls[0]?.[0].design.project).not.toMatchObject({ environment_stage: "development" });
			});

			it("starts with a development environment, and says so, when the organization keeps agents off production", async () => {
				const createProject = created();
				const d = deps({
					createProject,
					cloudAccountProvider: vi.fn(async () => "aws" as const),
					agentsKeptOffProduction: vi.fn(async () => true),
				});
				const result = await createDesignHandlers(d).create_project.call({ ...SHORT, template: "standard" }, CTX);
				expect(result).toMatchObject({ status: "created", notice: AGENTS_OFF_PRODUCTION_NOTICE });
				expect(createProject.mock.calls[0]?.[0].design.project).toMatchObject({
					environment_stage: "development",
					environments: [{ name: "development", stage: "development", is_default: true }],
				});
			});

			it("refuses production by name when the organization keeps agents off it, creating nothing", async () => {
				const d = deps({
					createProject: created(),
					cloudAccountProvider: vi.fn(async () => "aws" as const),
					agentsKeptOffProduction: vi.fn(async () => true),
				});
				const result = await createDesignHandlers(d).create_project.call({ ...SHORT, template: "standard", stage: "production" }, CTX);
				expect(result).toMatchObject({ status: "invalid", errors: [expect.objectContaining({ path: "/stage", code: "agents_not_on_production" })] });
				expect(d.createProject).not.toHaveBeenCalled();
			});

			it("takes the stage it is given, and binds the key to it", async () => {
				const createProject = created();
				const d = deps({ createProject, cloudAccountProvider: vi.fn(async () => "aws" as const) });
				await createDesignHandlers(d).create_project.call({ ...SHORT, template: "standard", stage: "staging" }, CTX);
				expect(createProject.mock.calls[0]?.[0].design.project).toMatchObject({ environment_stage: "staging" });
				expect(createProject.mock.calls[0]?.[0].requestHash).toContain('"stage":"staging"');
			});

			it("is refused beside a full design, which carries its own environments", async () => {
				const d = deps();
				const result = await createDesignHandlers(d).create_project.call(
					{ name: "billing", design: DESIGN, stage: "staging", idempotency_key: "create-key-5" },
					CTX,
				);
				expect(result).toMatchObject({ status: "invalid", errors: [expect.objectContaining({ code: "design_with_shorthand" })] });
			});
		});

		const JOB = "770e8400-e29b-41d4-a716-446655440001";
		const JOB2 = "770e8400-e29b-41d4-a716-446655440002";
		const attached = () => vi.fn(async () => ({ slug: "billing", orgSlug: "acme", environmentIds: ["env-1"], proposalId: "prop-1" }));

		it("creates an empty project from finished scans and attaches their proposal once, placed on the account", async () => {
			const attachScans = vi.fn(async () => undefined);
			const createdProject = attached();
			const d = deps({
				createProject: created(),
				cloudAccountProvider: vi.fn(async () => "aws" as const),
				scansProposal: vi.fn(async () => ({ state: "ready" as const, proposalId: "prop-1" })),
				attachScans,
				createdProject,
			});
			const result = await createDesignHandlers(d).create_project.call({ ...SHORT, from_scans: [JOB] }, CTX);
			expect(result).toMatchObject({ status: "created", proposal_id: "prop-1", environment_ids: ["env-1"] });
			expect(attachScans).toHaveBeenCalledTimes(1);
			expect(attachScans).toHaveBeenCalledWith({ projectId: "p9", jobIds: [JOB] });
			expect(createdProject).toHaveBeenCalledWith(CTX.actor, "p9", [JOB]);
		});

		it("keeps the project when the attach fails, and says proposal_id null", async () => {
			const d = deps({
				createProject: created(),
				cloudAccountProvider: vi.fn(async () => "aws" as const),
				scansProposal: vi.fn(async () => ({ state: "ready" as const, proposalId: "prop-1" })),
				attachScans: vi.fn(async () => {
					throw new Error("attach refused");
				}),
			});
			expect(await createDesignHandlers(d).create_project.call({ ...SHORT, from_scans: [JOB] }, CTX)).toMatchObject({
				status: "created",
				project_id: "p9",
				proposal_id: null,
			});
		});

		it("answers a replay from what the first call made: no check, no scan read, no attach", async () => {
			const hash = `req:${JSON.stringify({ name: "billing", cloud_account: ACCOUNT, region: "eu-west-1", template: null, from_scans: [JOB, JOB2] })}`;
			const d = deps({
				findKeyedCreate: vi.fn(async () => ({ projectId: "p9", revision: 0, projectName: "billing", requestHash: hash })),
				// The account and the scans have since gone: a replay does not ask.
				cloudAccountProvider: vi.fn(async () => null),
				createdProject: attached(),
			});
			// The same scans in another order, and the name in NFD: the same request.
			const replay = await createDesignHandlers(d).create_project.call(
				{ ...SHORT, name: "billing".normalize("NFD"), from_scans: [JOB2, JOB] },
				CTX,
			);
			expect(replay).toMatchObject({ status: "created", project_id: "p9", proposal_id: "prop-1" });
			expect(d.cloudAccountProvider).not.toHaveBeenCalled();
			expect(d.scansProposal).not.toHaveBeenCalled();
			expect(d.attachScans).not.toHaveBeenCalled();
			expect(d.createProject).not.toHaveBeenCalled();
		});

		it("never matches a key recorded before request hashes with a shorthand call", async () => {
			const d = deps({ findKeyedCreate: vi.fn(async () => ({ projectId: "p9", revision: 0, projectName: "billing", requestHash: null })) });
			expect(await createDesignHandlers(d).create_project.call({ ...SHORT, from_scans: [JOB] }, CTX)).toMatchObject({
				status: "invalid",
				errors: [{ code: "idempotency_key_reused" }],
			});
		});

		it("refuses a region the account's cloud does not have, listing the ones it does", async () => {
			const d = deps({ cloudAccountProvider: vi.fn(async () => "aws" as const) });
			const result = EXTERNAL_TOOLS.create_project.outputSchema.parse(
				await createDesignHandlers(d).create_project.call({ ...SHORT, region: "europe-west1" }, CTX),
			);
			expect(result).toMatchObject({ status: "invalid", errors: [{ path: "/region", code: "region_unknown" }] });
			expect(result.errors[0]?.fix).toContain("eu-central-1");
			expect(d.createProject).not.toHaveBeenCalled();
		});

		it("answers a malformed scan or account id as not found, without reading it", async () => {
			const d = deps({ cloudAccountProvider: vi.fn(async () => "aws" as const) });
			expect(await createDesignHandlers(d).create_project.call({ ...SHORT, from_scans: ["job-1"] }, CTX)).toMatchObject({
				errors: [{ path: "/from_scans", code: "scan_not_found" }],
			});
			expect(d.scansProposal).not.toHaveBeenCalled();
			const e = deps({ cloudAccountProvider: vi.fn(async () => "aws" as const) });
			expect(await createDesignHandlers(e).create_project.call({ ...SHORT, cloud_account: "nope" }, CTX)).toMatchObject({
				errors: [{ path: "/cloud_account", code: "cloud_account_unusable" }],
			});
			expect(e.cloudAccountProvider).not.toHaveBeenCalled();
		});

		it("refuses a region no cloud has when no account is named, and answers a project with no address with no url", async () => {
			const d = deps();
			expect(await createDesignHandlers(d).create_project.call({ name: "billing", region: "nowhere-1", idempotency_key: "create-key-3" }, CTX)).toMatchObject({
				errors: [{ path: "/region", code: "region_unknown", fix: "Use a region of the cloud you will connect." }],
			});
			const e = deps({
				createProject: created(),
				createdProject: vi.fn(async () => ({ slug: null, orgSlug: null, environmentIds: [], proposalId: null })),
			});
			expect(await createDesignHandlers(e).create_project.call({ name: "billing", region: "eu-west-1", idempotency_key: "create-key-3" }, CTX)).toMatchObject({
				status: "created",
				url: null,
			});
		});

		it("answers the create's region refusal at /region", async () => {
			const d = deps({
				createProject: vi.fn(async () => ({ ok: false as const, error: "x is not a region of any cloud.", field: "region" as const })),
			});
			expect(await createDesignHandlers(d).create_project.call({ name: "billing", region: "eu-west-1", idempotency_key: "create-key-3" }, CTX)).toMatchObject({
				errors: [{ path: "/region", code: "region_unknown" }],
			});
		});

		it.each([
			["a design with the shorthand", { ...SHORT, design: DESIGN }, "/design", "design_with_shorthand"],
			["a template with scans", { ...SHORT, template: "standard", from_scans: [JOB] }, "/template", "template_with_scans"],
			["no region", { name: "billing", template: "standard", cloud_account: ACCOUNT, idempotency_key: "create-key-3" }, "/region", "region_required"],
			["a template with no account", { name: "billing", region: "eu-west-1", template: "standard", idempotency_key: "create-key-3" }, "/cloud_account", "cloud_account_required"],
		] as const)("refuses %s as data, and creates nothing", async (_what, args, path, code) => {
			const d = deps({ cloudAccountProvider: vi.fn(async () => "aws" as const) });
			expect(await createDesignHandlers(d).create_project.call(args, CTX)).toMatchObject({
				status: "invalid",
				errors: [{ path, code }],
			});
			expect(d.createProject).not.toHaveBeenCalled();
		});

		it("refuses an account the caller cannot use, and scans that are still running", async () => {
			const noAccount = deps({ cloudAccountProvider: vi.fn(async () => null) });
			expect(await createDesignHandlers(noAccount).create_project.call(SHORT, CTX)).toMatchObject({
				errors: [{ path: "/cloud_account", code: "cloud_account_unusable" }],
			});
			const running = deps({
				cloudAccountProvider: vi.fn(async () => "aws" as const),
				scansProposal: vi.fn(async () => ({ state: "scanning" as const })),
			});
			expect(await createDesignHandlers(running).create_project.call({ ...SHORT, from_scans: [JOB] }, CTX)).toMatchObject({
				errors: [{ path: "/from_scans", code: "scan_running" }],
			});
			expect(running.createProject).not.toHaveBeenCalled();
			const failed = deps({
				cloudAccountProvider: vi.fn(async () => "aws" as const),
				scansProposal: vi.fn(async () => ({ state: "failed" as const })),
			});
			expect(await createDesignHandlers(failed).create_project.call({ ...SHORT, from_scans: [JOB] }, CTX)).toMatchObject({
				errors: [{ path: "/from_scans", code: "scan_failed" }],
			});
			expect(failed.createProject).not.toHaveBeenCalled();
			const refused = deps({
				cloudAccountProvider: vi.fn(async () => "aws" as const),
				scansProposal: vi.fn(async () => null),
			});
			expect(await createDesignHandlers(refused).create_project.call({ ...SHORT, from_scans: [JOB] }, CTX)).toMatchObject({
				errors: [{ path: "/from_scans", code: "scan_not_found" }],
			});
			expect(refused.createProject).not.toHaveBeenCalled();
		});

		it("creates a blank project with no account", async () => {
			const createProject = created();
			const d = deps({ createProject });
			const result = await createDesignHandlers(d).create_project.call({ name: "billing", region: "eu-west-1", idempotency_key: "create-key-3" }, CTX);
			expect(result).toMatchObject({ status: "created" });
			expect(createProject.mock.calls[0]?.[0].design.project).toMatchObject({ region: "eu-west-1", cloud_identity_id: null });
		});
	});

	it("returns a refusal from the create as data", async () => {
		const d = deps({ createProject: vi.fn(async () => ({ ok: false as const, error: "That cloud account cannot be used." })) });
		expect(await createDesignHandlers(d).create_project.call(CREATE, CTX)).toMatchObject({
			status: "invalid",
			errors: [{ code: "refused", message: "That cloud account cannot be used." }],
		});
	});
});

describe("open_change_pull_request", () => {
	it("marks the request with the MCP client and answers a render in flight", async () => {
		const openChangePullRequest = vi.fn<DesignDeps["openChangePullRequest"]>(async () => ({
			ok: true, jobId: "job-1", branch: "alethia/change-p", created: true, state: "rendering", pullRequest: null,
		}));
		const result = await createDesignHandlers(deps({ openChangePullRequest })).open_change_pull_request.call({ project_id: "p1" }, CTX);
		expect(openChangePullRequest).toHaveBeenCalledWith(CTX.actor, "p1", { openedVia: "mcp:client-1" });
		expect(result).toEqual({
			status: "rendering",
			job_id: "job-1",
			branch: "alethia/change-p",
			pull_request_url: null,
			pull_request_number: null,
			conflict: null,
			reason: null,
			names: [],
			message: null,
		});
	});

	it("answers the pull request once it is opened", async () => {
		const openChangePullRequest = vi.fn<DesignDeps["openChangePullRequest"]>(async () => ({
			ok: true, jobId: "job-1", branch: "b", created: false, state: "opened",
			pullRequest: { number: 4, url: "https://github.com/o/r/pull/4", conflict: "none" },
		}));
		const result = await createDesignHandlers(deps({ openChangePullRequest })).open_change_pull_request.call({ project_id: "p1" }, CTX);
		expect(result).toMatchObject({ status: "opened", pull_request_url: "https://github.com/o/r/pull/4", pull_request_number: 4, conflict: "none" });
	});

	it("returns a refusal as data, with what conflicts and the next step", async () => {
		const openChangePullRequest = vi.fn<DesignDeps["openChangePullRequest"]>(async () => ({
			ok: false, reason: "component_conflict", kinds: ["prod/database"], message: "Both change it.", hint: "Re-stage.",
		}));
		const result = await createDesignHandlers(deps({ openChangePullRequest })).open_change_pull_request.call({ project_id: "p1" }, CTX);
		expect(result).toMatchObject({
			status: "refused", job_id: null, reason: "component_conflict", names: ["prod/database"], message: "Both change it. Re-stage.",
		});
	});

	it("names an unknown client when the token carried none", async () => {
		const openChangePullRequest = vi.fn<DesignDeps["openChangePullRequest"]>(async () => ({
			ok: false, reason: "nothing_staged", kinds: [], message: "Nothing.", hint: null,
		}));
		const actor: HandlerContext["actor"] = { userId: "user-1", orgId: "org-1", credential: "agent_oauth" };
		await createDesignHandlers(deps({ openChangePullRequest })).open_change_pull_request.call({ project_id: "p1" }, { ...CTX, actor });
		expect(openChangePullRequest).toHaveBeenCalledWith(actor, "p1", { openedVia: "mcp:unknown" });
	});
});

describe("create_environment", () => {
	const ENV: EnvironmentWire = {
		id: "4f3c2b1a-9d6e-4a3b-8c17-5e2f1a9b7c04",
		name: "staging",
		stage: "staging",
		status: "DRAFT",
		is_default: false,
		region: null,
		placement_mode: "namespace",
		namespace: null,
		fabric: "prod",
		lifecycle: "persistent",
	};

	it("adds the environment with the CLI's defaults and a normalized name", async () => {
		const createEnvironment = vi.fn<DesignDeps["createEnvironment"]>(async () => ({ ok: true, environment: ENV }));
		const result = await createDesignHandlers(deps({ createEnvironment })).create_environment.call(
			{ project_id: "p1", name: "Staging", stage: "staging" },
			CTX,
		);
		expect(result).toEqual({ status: "created", environment: ENV, errors: [] });
		expect(createEnvironment).toHaveBeenCalledWith(
			CTX.actor,
			"p1",
			expect.objectContaining({ name: "staging", stage: "staging", placement_mode: "namespace" }),
		);
	});

	it("answers exists with the environment a repeated call finds, and creates nothing", async () => {
		const createEnvironment = vi.fn<DesignDeps["createEnvironment"]>(async () => ({ status: "exists" as const, environment: ENV }));
		expect(
			await createDesignHandlers(deps({ createEnvironment })).create_environment.call({ project_id: "p1", name: "staging" }, CTX),
		).toEqual({ status: "exists", environment: ENV, errors: [] });
	});

	it("returns a name the server would never accept as data, without calling the add", async () => {
		const d = deps();
		const result = await createDesignHandlers(d).create_environment.call({ project_id: "p1", name: "settings" }, CTX);
		expect(result).toMatchObject({ status: "invalid", environment: null, errors: [expect.objectContaining({ path: "/name" })] });
		expect(d.createEnvironment).not.toHaveBeenCalled();
	});

	it("returns a refusal of the add as data, at the field it is about", async () => {
		const createEnvironment = vi.fn<DesignDeps["createEnvironment"]>(async () => ({
			ok: false,
			reason: "fabric_not_found",
			message: 'Fabric "edge" not found in this project',
		}));
		expect(
			await createDesignHandlers(deps({ createEnvironment })).create_environment.call(
				{ project_id: "p1", name: "edge", fabric: "edge" },
				CTX,
			),
		).toEqual({
			status: "invalid",
			environment: null,
			errors: [{ path: "/fabric", code: "fabric_not_found", message: 'Fabric "edge" not found in this project', fix: null }],
		});
	});

	it("refuses a project the caller cannot edit exactly like one that does not exist", async () => {
		const createEnvironment = vi.fn<DesignDeps["createEnvironment"]>(async () => ({ status: "not_found" as const }));
		await expect(
			createDesignHandlers(deps({ createEnvironment })).create_environment.call({ project_id: "p9", name: "dev" }, CTX),
		).rejects.toMatchObject({ code: "not_found" });
	});
});
