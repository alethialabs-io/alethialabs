// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// POST /api/cli/projects — what a create from the terminal shares with the console's, now that both
// run `createProjectFromRequest` (lib/projects/create.ts):
//   · the CREATED audit row, written by the same writer inside the create's transaction, naming the
//     credential, which credential of its kind, the surface and the hashed key (never the raw one);
//   · the project-name rule and its sentences, NUL and bidi characters included;
//   · a taken name answered 409 `name_taken`, a raw unique violation included, never with driver text;
//   · a failure nothing maps answered 500 with a reference, never with the error's text;
//   · the guard's bare 403 typed as `forbidden`, still a 403.

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const keyed = vi.hoisted(() => ({ rows: [] as unknown[] }));
/** A transaction handle whose one read (the keyed-project lookup) answers `keyed.rows`. */
const TX = {
	select: () => ({
		from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => keyed.rows }) }) }),
	}),
};
const auth = vi.hoisted(() => ({ refusal: null as Response | null }));

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	userIdIsTheCaller: (await importOriginal<typeof import("@/lib/authz/guard")>()).userIdIsTheCaller,
	authorizeCli: vi.fn(async () =>
		auth.refusal
			? { error: auth.refusal }
			: {
					actor: { userId: "user-1", orgId: "org-1", credential: "service_token", credentialRef: "tok-1" },
					credential: "service_token",
					serviceTokenId: "tok-1",
				},
	),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
	}),
	withScope: async (_scope: unknown, fn: (tx: unknown) => unknown) => fn(TX),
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
		defaultEnv: { id: "env-1", stage: "production" },
		project: PROJECT,
	})),
}));

const PROJECT = {
	id: PROJECT_ID,
	project_name: "shop",
	slug: "shop",
	region: "eu-west-1",
	iac_version: "1.11.4",
	cloud_identity_id: null,
	estimated_monthly_cost: null,
	create_request_sha256: null,
	created_at: new Date("2026-01-01T00:00:00.000Z"),
	updated_at: new Date("2026-01-01T00:00:00.000Z"),
};

import { POST } from "@/app/api/cli/projects/route";
import { recordProjectCreated } from "@/lib/projects/created-audit";
import { insertProjectWithDefaultFabric, ProjectNameTakenError } from "@/lib/queries/projects";

/** The body the tests send unless they say otherwise. */
const BODY = { project_name: "shop", region: "eu-west-1" };

/** Calls the route as the CLI would, with an optional `Idempotency-Key`. */
function post(body: Record<string, unknown>, key?: string) {
	return POST(
		new Request("https://console.local/api/cli/projects", {
			method: "POST",
			headers: key ? { "idempotency-key": key } : {},
			body: JSON.stringify({ ...BODY, ...body }),
		}),
	);
}

/** A unique violation as the driver raises it, wrapped the way drizzle wraps it. */
function uniqueViolation(constraint: string): Error {
	const cause = Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
		code: "23505",
		constraint_name: constraint,
	});
	return new Error('Failed query: insert into "projects" values ($1, $2) params: shop,secret', { cause });
}

beforeEach(() => {
	vi.clearAllMocks();
	keyed.rows = [];
	auth.refusal = null;
});

describe("POST /api/cli/projects — the CREATED audit row", () => {
	it("writes it in the create's transaction with the credential, its token, the surface and the hashed key", async () => {
		const res = await post({}, "retry-1");
		expect(res.status).toBe(201);
		expect(recordProjectCreated).toHaveBeenCalledTimes(1);
		const bodyText = JSON.stringify(BODY);
		expect(recordProjectCreated).toHaveBeenCalledWith(TX, {
			projectId: PROJECT_ID,
			userId: "user-1",
			projectName: "shop",
			environmentStage: "production",
			environmentId: "env-1",
			credential: "service_token",
			credentialRef: "tok-1",
			surface: "cli",
			// The caller as `withCliIdempotency` names it: the token, not the person who minted it.
			idempotencyKey: createHash("sha256").update("cli:org-1:service_token:tok-1:retry-1").digest("hex"),
			requestSha256: createHash("sha256").update(bodyText).digest("hex"),
		});
	});

	it("records the default environment's stage, not the request's `stage`", async () => {
		await post({});
		expect(vi.mocked(recordProjectCreated).mock.calls[0]?.[1].environmentStage).toBe("production");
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

	it("answers a key a project already carries for the same body with that project, 200, and writes nothing", async () => {
		keyed.rows = [
			{
				project: { ...PROJECT, create_request_sha256: createHash("sha256").update(JSON.stringify(BODY)).digest("hex") },
				envId: "env-1",
				stage: "production",
			},
		];
		const res = await post({}, "retry-1");
		expect(res.status).toBe(200);
		expect((await res.json()).project.id).toBe(PROJECT_ID);
		expect(insertProjectWithDefaultFabric).not.toHaveBeenCalled();
	});

	it("refuses a key a project already carries for another body, 422 idempotency_key_reused", async () => {
		keyed.rows = [{ project: { ...PROJECT, create_request_sha256: "0".repeat(64) }, envId: "env-1", stage: "production" }];
		const res = await post({}, "retry-1");
		expect(res.status).toBe(422);
		expect((await res.json()).code).toBe("idempotency_key_reused");
		expect(insertProjectWithDefaultFabric).not.toHaveBeenCalled();
	});
});

describe("POST /api/cli/projects — the project-name rule", () => {
	it("answers a taken name 409 name_taken with the console's sentence", async () => {
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(new ProjectNameTakenError("shop"));
		const res = await post({});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: new ProjectNameTakenError("shop").message, code: "name_taken" });
	});

	it("answers a raw unique violation on the name 409 name_taken, with no driver text", async () => {
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(uniqueViolation("projects_org_id_project_name_key"));
		const res = await post({});
		expect(res.status).toBe(409);
		const text = JSON.stringify(await res.json());
		expect(text).toContain("name_taken");
		expect(text).not.toMatch(/Failed query|insert into|params/);
	});

	it.each([
		["101 characters", "x".repeat(101), "Project name must be 100 characters or fewer"],
		["only spaces", "   ", "A project name is required"],
		["only symbols", "@@@", "Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address."],
		["a NUL character", "a\u0000b", "Remove the invisible or control characters from the name."],
		["a right-to-left override", "a\u202Eb", "Remove the invisible or control characters from the name."],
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

describe("POST /api/cli/projects — failures and refusals", () => {
	it("answers a failure nothing maps 500 with a reference and none of the error's text", async () => {
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(
			new Error('Failed query: insert into "projects" params: shop,secret-value'),
		);
		const res = await post({});
		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.code).toBe("internal");
		expect(body.request_id).toMatch(/^[0-9a-f]{8}$/);
		expect(body.error).toContain(body.request_id);
		expect(JSON.stringify(body)).not.toMatch(/Failed query|secret-value|insert into/);
	});

	it("types the guard's bare 403 as `forbidden`, still a 403", async () => {
		auth.refusal = new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
		const res = await post({});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: "You can't create projects in this organization. Ask an owner or an admin for access.",
			code: "forbidden",
		});
	});

	it("passes a typed 403 (a read-only organization) through unchanged", async () => {
		const typed = { error: "This organization is read-only because its plan lapsed. Renew the plan to make changes.", code: "read_only" };
		auth.refusal = new Response(JSON.stringify(typed), { status: 403 });
		const res = await post({});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual(typed);
	});
});
