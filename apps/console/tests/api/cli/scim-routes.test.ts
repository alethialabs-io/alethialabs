// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8659 — the `/api/cli/scim` routes behind `alethia scim`. They are thin: the CLI token's PDP check
// (`authorizeCli`), the body, then the console's OWN read or server action (lib/rpc/procedures/scim.ts,
// app/server/actions/scim.ts, held by their own tests) run as the token's actor. What is held here is
// the route's half, for every command:
//
//   · success: the console function is called with the body translated field for field, as the token's
//     actor, and the answer is the wire contract; an issued credential's token is in that answer once,
//     with `Cache-Control: no-store`;
//   · a caller who is not an owner or admin (or a request the sign-in policy refuses): the guard's
//     refusal returns before anything is called;
//   · an organization without the plan (a missing capability, or a lapsed licence): connecting and
//     rotating are refused 402 with the console's sentence, while the reads, revoking and
//     disconnecting keep answering — so a lapsed organization can still shut off what it set up;
//   · each other refusal of the console's becomes its HTTP status and its sentence.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };
const CONNECTION = "ba_scim_connection_abc123";
const CREDENTIAL = "ba_scim_credential_def456";
const TOKEN = "scim-live-token-value";

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	injected: [] as unknown[],
	reads: {
		readScimBootstrap: vi.fn(),
		readScimConnections: vi.fn(),
		readScimConnectionEvents: vi.fn(),
	},
	actions: {
		createScimConnection: vi.fn(),
		issueScimCredential: vi.fn(),
		revokeScimCredential: vi.fn(),
		decommissionScimConnection: vi.fn(),
	},
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));
vi.mock("@/lib/rpc/procedures/scim", () => h.reads);
vi.mock("@/app/server/actions/scim", () => h.actions);

import { DELETE as revokeRoute } from "@/app/api/cli/scim/connections/[id]/credentials/[credentialId]/route";
import { POST as rotateRoute } from "@/app/api/cli/scim/connections/[id]/credentials/route";
import { GET as eventsRoute } from "@/app/api/cli/scim/connections/[id]/events/route";
import { DELETE as disconnectRoute } from "@/app/api/cli/scim/connections/[id]/route";
import { GET as listRoute, POST as connectRoute } from "@/app/api/cli/scim/connections/route";
import { GET as statusRoute } from "@/app/api/cli/scim/route";
import { ForbiddenError } from "@/lib/authz/types";

/** A JSON request with `method` and `body`. */
function request(method: string, path: string, body?: unknown): Request {
	return new Request(`https://console.local/api/cli/scim${path}`, {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

/** The route context of a connection route. */
const connection = (id: string) => ({ params: Promise.resolve({ id }) });

const BOOTSTRAP = {
	scim: true,
	available: true,
	canManage: true,
	endpoints: { baseUrl: "https://c.example/api/auth/scim/v2", tokenUrl: "https://c.example/api/auth/scim/oauth/token" },
};
const ISSUED = {
	connectionId: CONNECTION,
	name: "Okta",
	authMode: "bearer",
	credentialId: CREDENTIAL,
	expiresAt: "2027-12-04T00:00:00.000Z",
	scopes: ["scim.users.read", "scim.users.write"],
	token: TOKEN,
	endpoints: BOOTSTRAP.endpoints,
};
const ISSUED_WIRE = {
	connection_id: CONNECTION,
	name: "Okta",
	auth_mode: "bearer",
	credential_id: CREDENTIAL,
	expires_at: "2027-12-04T00:00:00.000Z",
	scopes: ["scim.users.read", "scim.users.write"],
	token: TOKEN,
	base_url: BOOTSTRAP.endpoints.baseUrl,
	token_url: BOOTSTRAP.endpoints.tokenUrl,
};

/** The console's refusal of an organization whose plan or licence lacks SCIM. */
const UPSELL = { ok: false, error: { kind: "entitlement", message: "SCIM provisioning requires an Enterprise plan.", feature: "scim" } };

/** The writes that issue a credential, and so need the entitlement. */
const ISSUING: { name: string; action: keyof typeof h.actions; call: () => Promise<Response> }[] = [
	{ name: "connect", action: "createScimConnection", call: () => connectRoute(request("POST", "/connections", { name: "Okta", expires_in_days: 90 })) },
	{ name: "rotate", action: "issueScimCredential", call: () => rotateRoute(request("POST", `/connections/${CONNECTION}/credentials`, {}), connection(CONNECTION)) },
];

/** The writes that shut something off, and so work without the entitlement. */
const SHUTTING: { name: string; action: keyof typeof h.actions; call: () => Promise<Response> }[] = [
	{
		name: "revoke",
		action: "revokeScimCredential",
		call: () =>
			revokeRoute(request("DELETE", `/connections/${CONNECTION}/credentials/${CREDENTIAL}`), {
				params: Promise.resolve({ id: CONNECTION, credentialId: CREDENTIAL }),
			}),
	},
	{ name: "disconnect", action: "decommissionScimConnection", call: () => disconnectRoute(request("DELETE", `/connections/${CONNECTION}`), connection(CONNECTION)) },
];

/** Every read route, with the read behind it. */
const READS: { name: string; read: keyof typeof h.reads; call: () => Promise<Response> }[] = [
	{ name: "status", read: "readScimBootstrap", call: () => statusRoute(request("GET", "")) },
	{ name: "list", read: "readScimConnections", call: () => listRoute(request("GET", "/connections")) },
	{ name: "events", read: "readScimConnectionEvents", call: () => eventsRoute(request("GET", `/connections/${CONNECTION}/events`), connection(CONNECTION)) },
];

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
	h.authorizeCli.mockResolvedValue({ actor: ACTOR });
	h.reads.readScimBootstrap.mockResolvedValue(BOOTSTRAP);
	h.reads.readScimConnections.mockResolvedValue([
		{
			connectionId: CONNECTION,
			name: "Okta",
			authMode: "bearer",
			status: "active",
			createdAt: "2026-12-01T00:00:00.000Z",
			createdByName: "Maya Petrova",
			provisionedMembers: 214,
			decommissionedAt: null,
			credentials: [
				{
					credentialId: CREDENTIAL,
					status: "active",
					live: true,
					scopes: ["scim.users.read"],
					expiresAt: "2027-12-01T00:00:00.000Z",
					createdAt: "2026-12-01T00:00:00.000Z",
					lastUsedAt: null,
					revokedAt: null,
				},
			],
		},
	]);
	h.reads.readScimConnectionEvents.mockResolvedValue([
		{ sequence: 1, type: "connection.created", actorId: ACTOR.userId, actorName: "Maya Petrova", credentialId: null, createdAt: "2026-12-01T00:00:00.000Z" },
	]);
	h.actions.createScimConnection.mockResolvedValue({ ok: true, data: ISSUED });
	h.actions.issueScimCredential.mockResolvedValue({ ok: true, data: ISSUED });
	h.actions.revokeScimCredential.mockResolvedValue({ ok: true, data: { revoked: true } });
	h.actions.decommissionScimConnection.mockResolvedValue({ ok: true, data: { decommissioned: true } });
});

describe("the reads", () => {
	it("status answers the wire shape, as the token's actor, on member:view", async () => {
		const res = await statusRoute(request("GET", ""));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			scim: { entitled: true, available: true, can_manage: true, base_url: BOOTSTRAP.endpoints.baseUrl, token_url: BOOTSTRAP.endpoints.tokenUrl },
		});
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("list carries each credential's metadata and never a token", async () => {
		const res = await listRoute(request("GET", "/connections"));
		const body = await res.json();
		expect(body.connections[0]).toMatchObject({
			connection_id: CONNECTION,
			name: "Okta",
			auth_mode: "bearer",
			created_by_name: "Maya Petrova",
			provisioned_members: 214,
			credentials: [{ credential_id: CREDENTIAL, live: true }],
		});
		expect(JSON.stringify(body)).not.toContain("token");
	});

	it("events reads the connection in the path", async () => {
		const res = await eventsRoute(request("GET", `/connections/${CONNECTION}/events`), connection(CONNECTION));
		expect(await res.json()).toEqual({
			events: [
				{
					sequence: 1,
					type: "connection.created",
					actor_id: ACTOR.userId,
					actor_name: "Maya Petrova",
					credential_id: null,
					created_at: "2026-12-01T00:00:00.000Z",
				},
			],
		});
		expect(h.reads.readScimConnectionEvents).toHaveBeenCalledWith(CONNECTION);
	});

	it.each(READS)("$name answers a PDP refusal with 403 and nothing else", async ({ read, call }) => {
		h.reads[read].mockRejectedValue(new ForbiddenError("view", { type: "member" }));
		const res = await call();
		expect(res.status).toBe(403);
	});

	it.each(READS)("$name keeps answering when the plan lapsed (read-only)", async ({ call }) => {
		h.reads.readScimBootstrap.mockResolvedValue({ ...BOOTSTRAP, scim: false });
		expect((await call()).status).toBe(200);
	});
});

describe("issuing a credential: connect and rotate", () => {
	it("connect sends the body field for field and answers the token once, uncached", async () => {
		const res = await connectRoute(
			request("POST", "/connections", {
				name: "Entra ID",
				auth_mode: "oauth",
				expires_in_days: 90,
				scopes: ["scim.users.read", "scim.users.write"],
			}),
		);
		expect(res.status).toBe(201);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toEqual({ credential: ISSUED_WIRE });
		expect(h.actions.createScimConnection).toHaveBeenCalledWith({
			name: "Entra ID",
			authMode: "oauth",
			expiresInDays: 90,
			scopes: ["scim.users.read", "scim.users.write"],
		});
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("connect with only a name leaves the mode, lifetime and scopes to the console", async () => {
		const res = await connectRoute(request("POST", "/connections", { name: "Okta" }));
		expect(res.status).toBe(201);
		expect(h.actions.createScimConnection).toHaveBeenCalledWith({ name: "Okta" });
	});

	it("connect with no name is refused before anything is called", async () => {
		const res = await connectRoute(new Request("https://console.local/api/cli/scim/connections", { method: "POST" }));
		expect(res.status).toBe(400);
		expect(h.actions.createScimConnection).not.toHaveBeenCalled();
	});

	it("rotate issues for the connection in the path", async () => {
		const res = await rotateRoute(request("POST", `/connections/${CONNECTION}/credentials`, { expires_in_days: 30 }), connection(CONNECTION));
		expect(res.status).toBe(201);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(h.actions.issueScimCredential).toHaveBeenCalledWith({ connectionId: CONNECTION, expiresInDays: 30 });
	});

	it("refuses a body the wire does not take, before anything is called", async () => {
		const res = await connectRoute(request("POST", "/connections", { name: "Okta", scopes: ["scim.admin"] }));
		expect(res.status).toBe(400);
		expect(h.actions.createScimConnection).not.toHaveBeenCalled();
	});

	it.each(ISSUING)("$name answers a lapsed plan with 402 and the console's sentence", async ({ action, call }) => {
		h.actions[action].mockResolvedValue(UPSELL);
		const res = await call();
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "SCIM provisioning requires an Enterprise plan.", code: "plan_limit" });
	});

	it("rotate answers a third live credential with 409 and the plugin's sentence", async () => {
		h.actions.issueScimCredential.mockResolvedValue({ ok: false, error: { kind: "conflict", message: "At most two live credentials." } });
		const res = await rotateRoute(request("POST", `/connections/${CONNECTION}/credentials`, {}), connection(CONNECTION));
		expect(res.status).toBe(409);
		expect((await res.json()).error).toBe("At most two live credentials.");
	});
});

describe("shutting off: revoke and disconnect", () => {
	it("revoke sends both ids from the path", async () => {
		const [revoke] = SHUTTING;
		const res = await revoke.call();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ revoked: true });
		expect(h.actions.revokeScimCredential).toHaveBeenCalledWith({ connectionId: CONNECTION, credentialId: CREDENTIAL });
	});

	it("disconnect decommissions the connection in the path", async () => {
		const res = await disconnectRoute(request("DELETE", `/connections/${CONNECTION}`), connection(CONNECTION));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ decommissioned: true });
		expect(h.actions.decommissionScimConnection).toHaveBeenCalledWith({ connectionId: CONNECTION });
	});

	it.each(SHUTTING)("$name keeps working when the plan lapsed: the console's write asks no entitlement", async ({ call }) => {
		h.reads.readScimBootstrap.mockResolvedValue({ ...BOOTSTRAP, scim: false });
		expect((await call()).status).toBe(200);
	});

	it.each(SHUTTING)("$name answers an unknown connection with 404", async ({ action, call }) => {
		h.actions[action].mockResolvedValue({ ok: false, error: { kind: "not-found", message: "That SCIM connection was not found." } });
		const res = await call();
		expect(res.status).toBe(404);
		expect((await res.json()).error).toBe("That SCIM connection was not found.");
	});
});

describe("every write", () => {
	const WRITES = [...ISSUING, ...SHUTTING];

	it.each(WRITES)("$name returns the guard's refusal (a non-owner, a sign-in policy) before anything runs", async ({ action, call }) => {
		h.authorizeCli.mockResolvedValue({ error: Response.json({ error: "Forbidden", code: "sign_in_policy" }, { status: 403 }) });
		const res = await call();
		expect(res.status).toBe(403);
		expect((await res.json()).code).toBe("sign_in_policy");
		expect(h.actions[action]).not.toHaveBeenCalled();
	});

	it.each(WRITES)("$name answers the console's own permission refusal with 403", async ({ action, call }) => {
		h.actions[action].mockResolvedValue({ ok: false, error: { kind: "forbidden", message: "You don't have permission to do that." } });
		expect((await call()).status).toBe(403);
	});

	it.each(WRITES)("$name answers an unexpected failure with 500 and none of its text", async ({ action, call }) => {
		h.actions[action].mockRejectedValue(new Error(`boom ${TOKEN}`));
		const res = await call();
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain(TOKEN);
	});
});
