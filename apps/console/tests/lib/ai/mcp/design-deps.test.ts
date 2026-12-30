// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The default dependencies of the MCP design tools (lib/ai/mcp/design-deps.ts): the writes go through
// the server actions the canvas and the CLI design route use, with the hashed key for the audit row;
// the two refusals a caller can act on come back as data and anything else is rethrown.

import { beforeEach, describe, expect, it, vi } from "vitest";

// The management-mode gate is not this file's subject (tests/lib/management-mode/ drives it): every
// project here is UI-managed, so the gate lets each write through.
vi.mock("@/lib/management-mode/gate", () => ({
	assertComponentWritable: vi.fn(async () => {}),
	guardComponentWrite: vi.fn(async () => {}),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	updateProjectDesign: vi.fn(),
}));
vi.mock("@/lib/projects/create-for-caller", () => ({ tryCreateProjectForCaller: vi.fn() }));
vi.mock("@/lib/cli/resolve-project", () => ({ resolveCliWriteEnvironment: vi.fn() }));
vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn(async () => ({ userId: "u1", orgId: "o1" })) }));
vi.mock("@/lib/git/change-pr/request", () => ({ requestChangePullRequest: vi.fn() }));
vi.mock("@/lib/cli/project-access", () => ({ resolveCliProjectAuthorized: vi.fn() }));
vi.mock("@/lib/environments/add-environment", () => ({ addProjectEnvironment: vi.fn(), findEnvironmentByName: vi.fn() }));
vi.mock("@/lib/ai/mcp/design-store", () => ({
	designKeyHash: vi.fn(),
	designRequestHash: vi.fn(),
	findKeyedDesignWrite: vi.fn(),
	findKeyedProjectCreate: vi.fn(),
	findProjectByName: vi.fn(),
	readEnvironmentDesignRevision: vi.fn(),
}));

import { getProjectAsFormData, updateProjectDesign } from "@/app/server/actions/projects";
import { tryCreateProjectForCaller } from "@/lib/projects/create-for-caller";
import { defaultDesignDeps } from "@/lib/ai/mcp/design-deps";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { addProjectEnvironment, findEnvironmentByName } from "@/lib/environments/add-environment";
import { designKeyHash, findKeyedDesignWrite, findProjectByName, readEnvironmentDesignRevision } from "@/lib/ai/mcp/design-store";
import { authorize } from "@/lib/authz/guard";
import { resolveCliWriteEnvironment } from "@/lib/cli/resolve-project";
import { requestChangePullRequest } from "@/lib/git/change-pr/request";
import { CredentialKnobRefusedError } from "@/lib/cloud-providers/credential-knobs";
import { CloudIdentityRefusedError } from "@/lib/cloud-providers/design-identities";
import { guardComponentWrite } from "@/lib/management-mode/gate";
import { GitManagedWriteRefusedError } from "@/lib/management-mode/refusal";

const DESIGN = { project: { project_name: "api" } } as never;

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(resolveCliWriteEnvironment).mockResolvedValue({ ok: true, id: "e1", name: "" });
});

describe("defaultDesignDeps", () => {
	it("wires the store reads", () => {
		expect(defaultDesignDeps.designRevision).toBe(readEnvironmentDesignRevision);
		expect(defaultDesignDeps.findKeyedWrite).toBe(findKeyedDesignWrite);
		expect(defaultDesignDeps.findProjectByName).toBe(findProjectByName);
		expect(defaultDesignDeps.keyHash).toBe(designKeyHash);
	});

	it("reads the design through getProjectAsFormData", async () => {
		vi.mocked(getProjectAsFormData).mockResolvedValue({ formData: DESIGN, provider: "aws" });
		expect(await defaultDesignDeps.readDesign("p1", undefined)).toBe(DESIGN);
		expect(getProjectAsFormData).toHaveBeenCalledWith("p1", undefined);
	});

	it("saves through updateProjectDesign to the resolved environment, with the key", async () => {
		expect(await defaultDesignDeps.writeDesign({ projectId: "p1", environmentId: undefined, design: DESIGN, keyHash: "h" })).toEqual({
			ok: true,
			value: null,
		});
		expect(resolveCliWriteEnvironment).toHaveBeenCalledWith("p1", undefined);
		expect(updateProjectDesign).toHaveBeenCalledWith("p1", "e1", DESIGN, { idempotencyKey: "h" });
	});

	it("answers an environment that does not resolve as a refusal, saving nothing", async () => {
		vi.mocked(resolveCliWriteEnvironment).mockResolvedValue({ ok: false, reason: "not-found", requested: "e9" });
		expect(await defaultDesignDeps.writeDesign({ projectId: "p1", environmentId: "e9", design: DESIGN, keyHash: "h" })).toEqual({
			ok: false,
			error: "That environment was not found in this project.",
		});
		expect(updateProjectDesign).not.toHaveBeenCalled();
	});

	it("returns the credential and cloud-account refusals as data and rethrows anything else", async () => {
		const input = { projectId: "p1", environmentId: "e1", design: DESIGN, keyHash: "h" };
		vi.mocked(updateProjectDesign).mockRejectedValueOnce(new CredentialKnobRefusedError("a credential is not stored here", "databases[0]"));
		expect(await defaultDesignDeps.writeDesign(input)).toMatchObject({ ok: false });
		vi.mocked(updateProjectDesign).mockRejectedValueOnce(Object.create(CloudIdentityRefusedError.prototype, { message: { value: "no" } }));
		expect(await defaultDesignDeps.writeDesign(input)).toEqual({ ok: false, error: "no" });
		vi.mocked(updateProjectDesign).mockRejectedValueOnce(new Error("db down"));
		await expect(defaultDesignDeps.writeDesign(input)).rejects.toThrow("db down");
	});

	it("refuses a git-managed project as data, writing nothing (decision M18)", async () => {
		const refusal = new GitManagedWriteRefusedError({ repo: "acme/infra", branch: "main", path: "alethia.yaml", lastSyncedSha: null });
		vi.mocked(guardComponentWrite).mockRejectedValueOnce(refusal);
		expect(await defaultDesignDeps.writeDesign({ projectId: "p1", environmentId: "e1", design: DESIGN, keyHash: "h" })).toEqual({
			ok: false,
			error: refusal.message,
		});
		expect(guardComponentWrite).toHaveBeenCalledWith({ userId: "u1", orgId: "o1" }, "p1", "edit");
		expect(updateProjectDesign).not.toHaveBeenCalled();
	});

	it("creates through tryCreateProjectForCaller with the key and the request hash, passing a refusal through", async () => {
		vi.mocked(tryCreateProjectForCaller).mockResolvedValueOnce({ ok: true, project: { id: "p9" } } as never);
		expect(await defaultDesignDeps.createProject({ design: DESIGN, keyHash: "h", requestHash: "r" })).toEqual({
			ok: true,
			value: { projectId: "p9" },
		});
		// The digests go to the create as a function of the caller, never through the server action.
		const keyFor = vi.mocked(tryCreateProjectForCaller).mock.calls[0]?.[1];
		expect(vi.mocked(tryCreateProjectForCaller).mock.calls[0]?.[0]).toBe(DESIGN);
		expect(keyFor?.({ userId: "u1", orgId: "o1", credential: "agent_oauth" })).toEqual({ keySha256: "h", requestSha256: "r" });
		vi.mocked(tryCreateProjectForCaller).mockResolvedValueOnce({ ok: false, error: "That name is taken." } as never);
		expect(await defaultDesignDeps.createProject({ design: DESIGN, keyHash: "h", requestHash: "r" })).toEqual({
			ok: false,
			error: "That name is taken.",
		});
	});

	it("answers a refusal about the person as the forbidden tool refusal, not as a design problem", async () => {
		vi.mocked(tryCreateProjectForCaller).mockResolvedValueOnce({ ok: false, code: "forbidden", error: "You can't create projects." } as never);
		await expect(defaultDesignDeps.createProject({ design: DESIGN, keyHash: "h", requestHash: "r" })).rejects.toMatchObject({
			code: "forbidden",
			message: "You can't create projects.",
		});
	});
	it("answers a scope refusal as the forbidden tool refusal with its own sentence", async () => {
		const sentence = "This token or agent connection can't create projects: it does not have the design scope. Use a credential that has it.";
		vi.mocked(tryCreateProjectForCaller).mockResolvedValueOnce({ ok: false, code: "scope", error: sentence } as never);
		await expect(defaultDesignDeps.createProject({ design: DESIGN, keyHash: "h", requestHash: "r" })).rejects.toMatchObject({
			code: "forbidden",
			message: sentence,
		});
	});

	it("answers a key a concurrent create bound to another request as keyReused, not as a tool refusal", async () => {
		vi.mocked(tryCreateProjectForCaller).mockResolvedValueOnce({ ok: false, code: "key_reused", error: "reused" } as never);
		expect(await defaultDesignDeps.createProject({ design: DESIGN, keyHash: "h", requestHash: "r" })).toEqual({
			ok: false,
			error: "reused",
			keyReused: true,
		});
	});
});

describe("defaultDesignDeps.openChangePullRequest", () => {
	const ACTOR = { userId: "u1", orgId: "o1", credential: "agent_oauth", credentialRef: "c1" } satisfies Parameters<
		typeof defaultDesignDeps.openChangePullRequest
	>[0];
	const PROJECT = "44444444-4444-4444-8444-444444444444";

	it("authorizes edit on the project, then asks the board's writer with the MCP marker", async () => {
		vi.mocked(requestChangePullRequest).mockResolvedValue({
			ok: true, jobId: "j", branch: "b", created: true, state: "rendering", pullRequest: null,
		});
		const result = await defaultDesignDeps.openChangePullRequest(ACTOR, PROJECT, { openedVia: "mcp:c1" });
		expect(authorize).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(requestChangePullRequest).toHaveBeenCalledWith({ userId: "u1", orgId: "o1" }, PROJECT, { openedVia: "mcp:c1" });
		expect(result).toMatchObject({ ok: true, jobId: "j" });
	});

	it("answers a project id that is not one as not found, asking nothing", async () => {
		const result = await defaultDesignDeps.openChangePullRequest(ACTOR, "shop", { openedVia: "mcp:c1" });
		expect(result).toMatchObject({ ok: false, reason: "not_found" });
		expect(authorize).not.toHaveBeenCalled();
		expect(requestChangePullRequest).not.toHaveBeenCalled();
	});
});

describe("defaultDesignDeps.createEnvironment", () => {
	const ACTOR = { userId: "u1", orgId: "o1", credential: "agent_oauth" as const, credentialRef: "c1" };
	const INPUT = { name: "staging", stage: "staging" as const, placement_mode: "namespace" as const };
	const ENV = { id: "e2", name: "staging" } as never;

	it("resolves the project with the CLI route's resolver and verb, and adds through the shared add", async () => {
		vi.mocked(resolveCliProjectAuthorized).mockResolvedValueOnce({ id: "p1" } as never);
		vi.mocked(findEnvironmentByName).mockResolvedValueOnce(null);
		vi.mocked(addProjectEnvironment).mockResolvedValueOnce({ ok: true, environment: ENV });
		expect(await defaultDesignDeps.createEnvironment(ACTOR, "api", INPUT)).toEqual({ ok: true, environment: ENV });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "api", "edit");
		expect(addProjectEnvironment).toHaveBeenCalledWith(ACTOR, "p1", INPUT);
	});

	it("answers a project it may not edit as not found, and adds nothing", async () => {
		vi.mocked(resolveCliProjectAuthorized).mockResolvedValueOnce(null);
		expect(await defaultDesignDeps.createEnvironment(ACTOR, "p9", INPUT)).toEqual({ status: "not_found" });
		expect(addProjectEnvironment).not.toHaveBeenCalled();
	});

	it("answers an environment already of that name, and adds nothing", async () => {
		vi.mocked(resolveCliProjectAuthorized).mockResolvedValueOnce({ id: "p1" } as never);
		vi.mocked(findEnvironmentByName).mockResolvedValueOnce(ENV);
		expect(await defaultDesignDeps.createEnvironment(ACTOR, "p1", INPUT)).toEqual({ status: "exists", environment: ENV });
		expect(addProjectEnvironment).not.toHaveBeenCalled();
	});

	it("answers the winner of a concurrent add of the same name", async () => {
		vi.mocked(resolveCliProjectAuthorized).mockResolvedValueOnce({ id: "p1" } as never);
		vi.mocked(findEnvironmentByName).mockResolvedValueOnce(null).mockResolvedValueOnce(ENV);
		vi.mocked(addProjectEnvironment).mockResolvedValueOnce({ ok: false, reason: "name_taken", message: "taken" });
		expect(await defaultDesignDeps.createEnvironment(ACTOR, "p1", INPUT)).toEqual({ status: "exists", environment: ENV });
	});
});
