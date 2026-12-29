// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// POST /api/cli/projects — what a create from the terminal shares with the console's:
//   · the CREATED audit row, written by the same writer inside the create's transaction, naming the
//     credential, the surface and the hashed key (never the raw one);
//   · the project-name rule and its sentences (trimmed, 1–100, a letter or digit);
//   · a taken name answered 409 `name_taken`, not 500.

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const TX = { tx: true };

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	userIdIsTheCaller: (await importOriginal<typeof import("@/lib/authz/guard")>()).userIdIsTheCaller,
	authorizeCli: vi.fn(async () => ({
		actor: { userId: "user-1", orgId: "org-1", credential: "service_token" },
		credential: "service_token",
		serviceTokenId: "tok-1",
	})),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
		transaction: async (fn: (tx: unknown) => unknown) => fn(TX),
	}),
}));
vi.mock("@/lib/cli/idempotency", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/cli/idempotency")>();
	// The replay store is the wrapper's own concern (tests/lib/cli/idempotency*.test.ts); here the
	// route runs as if the key were new.
	return { ...real, withCliIdempotency: (handler: (req: Request) => Promise<Response>) => handler };
});
vi.mock("@/lib/projects/created-audit", () => ({ recordProjectCreated: vi.fn() }));
vi.mock("@/lib/queries/projects", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/queries/projects")>()),
	insertProjectWithDefaultFabric: vi.fn(async () => ({
		defaultEnv: { id: "env-1" },
		project: {
			id: PROJECT_ID,
			project_name: "shop",
			slug: "shop",
			region: "eu-west-1",
			iac_version: "1.11.4",
			cloud_identity_id: null,
			estimated_monthly_cost: null,
			created_at: new Date("2026-01-01T00:00:00.000Z"),
			updated_at: new Date("2026-01-01T00:00:00.000Z"),
		},
	})),
}));

import { POST } from "@/app/api/cli/projects/route";
import { recordProjectCreated } from "@/lib/projects/created-audit";
import { insertProjectWithDefaultFabric, ProjectNameTakenError } from "@/lib/queries/projects";

/** Calls the route as the CLI would, with an optional `Idempotency-Key`. */
function post(body: Record<string, unknown>, key?: string) {
	return POST(
		new Request("https://console.local/api/cli/projects", {
			method: "POST",
			headers: key ? { "idempotency-key": key } : {},
			body: JSON.stringify({ project_name: "shop", region: "eu-west-1", ...body }),
		}),
	);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("POST /api/cli/projects — the CREATED audit row", () => {
	it("writes it in the create's transaction with the credential, the surface and the hashed key", async () => {
		const res = await post({}, "retry-1");
		expect(res.status).toBe(201);
		expect(recordProjectCreated).toHaveBeenCalledTimes(1);
		expect(recordProjectCreated).toHaveBeenCalledWith(TX, {
			projectId: PROJECT_ID,
			userId: "user-1",
			projectName: "shop",
			environmentStage: "development",
			environmentId: "env-1",
			credential: "service_token",
			surface: "cli",
			idempotencyKey: createHash("sha256").update("cli:org-1:user-1:retry-1").digest("hex"),
		});
	});

	it("records no key when none was sent", async () => {
		await post({});
		expect(vi.mocked(recordProjectCreated).mock.calls[0]?.[1].idempotencyKey).toBeUndefined();
	});

	it("writes no row when the create is refused", async () => {
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(new ProjectNameTakenError("shop"));
		await post({});
		expect(recordProjectCreated).not.toHaveBeenCalled();
	});
});

describe("POST /api/cli/projects — the project-name rule", () => {
	it("answers a taken name 409 name_taken with the console's sentence", async () => {
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(new ProjectNameTakenError("shop"));
		const res = await post({});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: new ProjectNameTakenError("shop").message, code: "name_taken" });
	});

	it.each([
		["101 characters", "x".repeat(101), "Project name must be 100 characters or fewer"],
		["only spaces", "   ", "A project name is required"],
		["only symbols", "@@@", "Enter at least one letter or number"],
	])("refuses a name of %s with the console's sentence, before writing", async (_label, name, sentence) => {
		const res = await post({ project_name: name });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe(sentence);
		expect(insertProjectWithDefaultFabric).not.toHaveBeenCalled();
	});

	it("accepts 100 characters and stores the name trimmed", async () => {
		const res = await post({ project_name: `  ${"x".repeat(100)}  ` });
		expect(res.status).toBe(201);
		expect(vi.mocked(insertProjectWithDefaultFabric).mock.calls[0]?.[1].project_name).toBe("x".repeat(100));
	});
});
