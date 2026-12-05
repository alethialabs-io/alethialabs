// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8660 — the `/api/cli/audit-stream` routes behind `alethia audit-stream`. They are thin: the CLI
// token's PDP check (`authorizeCli`), the body, then the console's OWN read or server action
// (lib/rpc/procedures/audit-stream.ts, app/server/actions/audit-stream.ts, held by their own tests)
// run as the token's actor. What is held here is the route's half, for every command:
//
//   · success: the console function is called with the body translated field for field, as the
//     token's actor, and the answer is the wire contract — which carries no secret, only
//     `credential_stored`, even when the body carried one;
//   · a caller who is not an owner or admin (or a request the sign-in policy refuses): the guard's
//     refusal returns before anything is called;
//   · an organization without the plan (a missing capability, or a lapsed licence): create, edit,
//     re-validate and resume are refused 402 with the console's sentence, while the reads, pause and
//     delete keep answering — so a lapsed organization can still stop a stream;
//   · each other refusal of the console's becomes its HTTP status and its sentence, and an unexpected
//     failure answers 500 with none of its text (which could carry the request's secret).

import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };
const ID = "33333333-3333-4333-8333-333333333333";
const SECRET = "route-test-signing-key-0123456789";

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	injected: [] as unknown[],
	reads: {
		readAuditStreamBootstrap: vi.fn(),
		readAuditStreamDestinations: vi.fn(),
	},
	actions: {
		createAuditStreamDestination: vi.fn(),
		updateAuditStreamDestination: vi.fn(),
		revalidateAuditStreamDestination: vi.fn(),
		setAuditStreamDestinationEnabled: vi.fn(),
		deleteAuditStreamDestination: vi.fn(),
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
vi.mock("@/lib/rpc/procedures/audit-stream", () => h.reads);
vi.mock("@/app/server/actions/audit-stream", () => h.actions);

import { PUT as enabledRoute } from "@/app/api/cli/audit-stream/destinations/[id]/enabled/route";
import { POST as revalidateRoute } from "@/app/api/cli/audit-stream/destinations/[id]/revalidate/route";
import { DELETE as deleteRoute, PATCH as updateRoute } from "@/app/api/cli/audit-stream/destinations/[id]/route";
import { POST as createRoute, GET as listRoute } from "@/app/api/cli/audit-stream/destinations/route";
import { GET as statusRoute } from "@/app/api/cli/audit-stream/route";
import { ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";

/** A JSON request with `method` and `body`. */
function request(method: string, path: string, body?: unknown): Request {
	return new Request(`https://console.local/api/cli/audit-stream${path}`, {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

/** The route context of a destination route. */
const destination = (id: string) => ({ params: Promise.resolve({ id }) });

const BOOTSTRAP = {
	entitled: true,
	canManage: true,
	maxDestinations: 3,
	privateDestinationsAllowed: false,
	egress: { schema_version: 1, published: false, addresses: [] },
};

const VIEW = {
	id: ID,
	name: "SIEM",
	kind: "webhook",
	config: { kind: "webhook", url: "https://siem.example.com/alethia", format: "ndjson" },
	hasSecret: true,
	enabled: true,
	state: "active",
	consecutiveFailures: 0,
	lastError: null,
	startsAt: "2026-12-01T00:00:00.000Z",
	lastAttemptAt: null,
	lastSuccessAt: null,
	nextAttemptAt: "2026-12-01T00:00:00.000Z",
	stateChangedAt: null,
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-01T00:00:00.000Z",
};

const WIRE = {
	id: ID,
	name: "SIEM",
	kind: "webhook",
	config: { kind: "webhook", url: "https://siem.example.com/alethia", format: "ndjson" },
	credential_stored: true,
	enabled: true,
	state: "active",
	consecutive_failures: 0,
	last_error: null,
	starts_at: "2026-12-01T00:00:00.000Z",
	last_attempt_at: null,
	last_success_at: null,
	next_attempt_at: "2026-12-01T00:00:00.000Z",
	state_changed_at: null,
	created_at: "2026-12-01T00:00:00.000Z",
	updated_at: "2026-12-01T00:00:00.000Z",
};

/** The console's refusal of an organization whose plan or licence lacks streaming. */
const UPSELL = { ok: false, error: { kind: "entitlement", message: "Audit-log streaming requires an Enterprise plan.", feature: "auditStream" } };

type Action = keyof typeof h.actions;

/** The writes that start or change delivery, and so need the entitlement. */
const ENTITLED: { name: string; action: Action; call: () => Promise<Response> }[] = [
	{
		name: "create",
		action: "createAuditStreamDestination",
		call: () =>
			createRoute(request("POST", "/destinations", { name: "SIEM", config: WIRE.config, secret: SECRET })),
	},
	{ name: "update", action: "updateAuditStreamDestination", call: () => updateRoute(request("PATCH", `/destinations/${ID}`, { name: "SIEM 2" }), destination(ID)) },
	{ name: "revalidate", action: "revalidateAuditStreamDestination", call: () => revalidateRoute(request("POST", `/destinations/${ID}/revalidate`), destination(ID)) },
	{ name: "resume", action: "setAuditStreamDestinationEnabled", call: () => enabledRoute(request("PUT", `/destinations/${ID}/enabled`, { enabled: true }), destination(ID)) },
];

/** The writes that stop a stream, and so work without the entitlement. */
const STOPPING: { name: string; action: Action; call: () => Promise<Response> }[] = [
	{ name: "pause", action: "setAuditStreamDestinationEnabled", call: () => enabledRoute(request("PUT", `/destinations/${ID}/enabled`, { enabled: false }), destination(ID)) },
	{ name: "delete", action: "deleteAuditStreamDestination", call: () => deleteRoute(request("DELETE", `/destinations/${ID}`), destination(ID)) },
];

const WRITES = [...ENTITLED, ...STOPPING];

/** Every read route, with the read behind it. */
const READS: { name: string; read: keyof typeof h.reads; call: () => Promise<Response> }[] = [
	{ name: "status", read: "readAuditStreamBootstrap", call: () => statusRoute(request("GET", "")) },
	{ name: "list", read: "readAuditStreamDestinations", call: () => listRoute(request("GET", "/destinations")) },
];

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
	h.authorizeCli.mockResolvedValue({ actor: ACTOR });
	h.reads.readAuditStreamBootstrap.mockResolvedValue(BOOTSTRAP);
	h.reads.readAuditStreamDestinations.mockResolvedValue([VIEW]);
	for (const action of ["createAuditStreamDestination", "updateAuditStreamDestination", "revalidateAuditStreamDestination", "setAuditStreamDestinationEnabled"] as const) {
		h.actions[action].mockResolvedValue({ ok: true, data: VIEW });
	}
	h.actions.deleteAuditStreamDestination.mockResolvedValue({ ok: true, data: { id: ID } });
});

describe("the reads", () => {
	it("status answers the wire shape, with an unpublished egress set as published: false, on member:view", async () => {
		const res = await statusRoute(request("GET", ""));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			audit_stream: {
				entitled: true,
				can_manage: true,
				max_destinations: 3,
				non_public_addresses_allowed: false,
				egress: { published: false, addresses: [] },
			},
		});
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("list answers each destination's state and credential_stored, never a secret, on member:manage_members", async () => {
		h.reads.readAuditStreamDestinations.mockResolvedValue([
			VIEW,
			{
				...VIEW,
				id: "44444444-4444-4444-8444-444444444444",
				kind: "s3",
				hasSecret: false,
				config: { kind: "s3", bucket: "acme", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/r" },
			},
		]);
		const res = await listRoute(request("GET", "/destinations"));
		const body = await res.json();
		expect(body.destinations[0]).toEqual(WIRE);
		expect(body.destinations[1].config).toEqual({ kind: "s3", bucket: "acme", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/r" });
		expect(JSON.stringify(body)).not.toMatch(/secret/i);
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
	});

	it("answers each kind's settings and nothing else", async () => {
		h.reads.readAuditStreamDestinations.mockResolvedValue([
			{ ...VIEW, kind: "splunk_hec", config: { kind: "splunk_hec", url: "https://hec.example.com", index: "audit" } },
			{ ...VIEW, kind: "datadog", config: { kind: "datadog", site: "datadoghq.eu", tags: ["env:prod"] } },
		]);
		const body = await (await listRoute(request("GET", "/destinations"))).json();
		expect(body.destinations.map((d: { config: unknown }) => d.config)).toEqual([
			{ kind: "splunk_hec", url: "https://hec.example.com", index: "audit" },
			{ kind: "datadog", site: "datadoghq.eu", tags: ["env:prod"] },
		]);
	});

	it.each(READS)("$name answers a PDP refusal with 403", async ({ read, call }) => {
		h.reads[read].mockRejectedValue(new ForbiddenError("manage_members", { type: "member" }));
		expect((await call()).status).toBe(403);
	});

	it.each(READS)("$name keeps answering when the plan lapsed (read-only)", async ({ call }) => {
		h.reads.readAuditStreamBootstrap.mockResolvedValue({ ...BOOTSTRAP, entitled: false });
		expect((await call()).status).toBe(200);
	});

	it.each(READS)("$name answers the guard's refusal before anything is read", async ({ read, call }) => {
		h.authorizeCli.mockResolvedValue({ error: Response.json({ error: "Forbidden", code: "sign_in_policy" }, { status: 403 }) });
		const res = await call();
		expect(res.status).toBe(403);
		expect((await res.json()).code).toBe("sign_in_policy");
		expect(h.reads[read]).not.toHaveBeenCalled();
	});

	it("answers a read's own refusal with its status and sentence", async () => {
		h.reads.readAuditStreamDestinations.mockRejectedValue(new ActionRefusal("not-found", "Destination not found"));
		const res = await listRoute(request("GET", "/destinations"));
		expect(res.status).toBe(404);
		expect((await res.json()).error).toBe("Destination not found");
	});
});

describe("the writes, field for field", () => {
	it("create sends the body to the console's action and answers 201 with no secret", async () => {
		const res = await createRoute(request("POST", "/destinations", { name: "SIEM", config: WIRE.config, secret: SECRET }));
		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body).toEqual({ destination: WIRE });
		expect(JSON.stringify(body)).not.toContain(SECRET);
		expect(h.actions.createAuditStreamDestination).toHaveBeenCalledWith({ name: "SIEM", config: WIRE.config, secret: SECRET });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("create of an S3 destination sends no secret field at all", async () => {
		const config = { kind: "s3", bucket: "acme-audit", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/r" };
		await createRoute(request("POST", "/destinations", { name: "Archive", config }));
		expect(h.actions.createAuditStreamDestination).toHaveBeenCalledWith({ name: "Archive", config });
	});

	it("update sends only what the body names, with the id from the path", async () => {
		await updateRoute(request("PATCH", `/destinations/${ID}`, { name: "SIEM 2" }), destination(ID));
		expect(h.actions.updateAuditStreamDestination).toHaveBeenLastCalledWith({ id: ID, name: "SIEM 2" });
		await updateRoute(request("PATCH", `/destinations/${ID}`, { config: WIRE.config, secret: SECRET }), destination(ID));
		expect(h.actions.updateAuditStreamDestination).toHaveBeenLastCalledWith({ id: ID, config: WIRE.config, secret: SECRET });
	});

	it("revalidate, pause, resume and delete name the destination in the path", async () => {
		expect((await revalidateRoute(request("POST", `/destinations/${ID}/revalidate`), destination(ID))).status).toBe(200);
		expect(h.actions.revalidateAuditStreamDestination).toHaveBeenCalledWith({ id: ID });
		await enabledRoute(request("PUT", `/destinations/${ID}/enabled`, { enabled: false }), destination(ID));
		expect(h.actions.setAuditStreamDestinationEnabled).toHaveBeenLastCalledWith({ id: ID, enabled: false });
		await enabledRoute(request("PUT", `/destinations/${ID}/enabled`, { enabled: true }), destination(ID));
		expect(h.actions.setAuditStreamDestinationEnabled).toHaveBeenLastCalledWith({ id: ID, enabled: true });
		const res = await deleteRoute(request("DELETE", `/destinations/${ID}`), destination(ID));
		expect(await res.json()).toEqual({ deleted: true });
		expect(h.actions.deleteAuditStreamDestination).toHaveBeenCalledWith({ id: ID });
	});

	it("refuses a body the wire does not take, before anything is called", async () => {
		for (const [call, action] of [
			[() => createRoute(request("POST", "/destinations", { name: "x", config: { kind: "kafka" } })), "createAuditStreamDestination"],
			[() => createRoute(new Request("https://console.local/api/cli/audit-stream/destinations", { method: "POST", body: "not json" })), "createAuditStreamDestination"],
			[() => updateRoute(request("PATCH", `/destinations/${ID}`, { config: { kind: "webhook", url: "http://plain.example.com", format: "ndjson" } }), destination(ID)), "updateAuditStreamDestination"],
			[() => enabledRoute(request("PUT", `/destinations/${ID}/enabled`, {}), destination(ID)), "setAuditStreamDestinationEnabled"],
		] as const) {
			const res = await call();
			expect(res.status).toBe(400);
			expect(h.actions[action]).not.toHaveBeenCalled();
		}
	});
});

describe("refusals", () => {
	it.each(ENTITLED)("$name answers a lapsed plan with 402 and the console's sentence", async ({ action, call }) => {
		h.actions[action].mockResolvedValue(UPSELL);
		const res = await call();
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "Audit-log streaming requires an Enterprise plan.", code: "plan_limit" });
	});

	it.each(STOPPING)("$name keeps working when the plan lapsed: the console's write asks no entitlement", async ({ call }) => {
		h.reads.readAuditStreamBootstrap.mockResolvedValue({ ...BOOTSTRAP, entitled: false });
		expect((await call()).status).toBe(200);
	});

	it.each(WRITES)("$name returns the guard's refusal (a non-owner, a sign-in policy) before anything runs", async ({ action, call }) => {
		h.authorizeCli.mockResolvedValue({ error: Response.json({ error: "Forbidden", code: "sign_in_policy" }, { status: 403 }) });
		const res = await call();
		expect(res.status).toBe(403);
		expect((await res.json()).code).toBe("sign_in_policy");
		expect(h.actions[action]).not.toHaveBeenCalled();
	});

	it.each(WRITES)("$name answers the console's own refusals with their statuses", async ({ action, call }) => {
		for (const [error, status] of [
			[{ kind: "forbidden", message: "You don't have permission to do that." }, 403],
			[{ kind: "not-found", message: "Destination not found" }, 404],
			[{ kind: "conflict", message: "An organization can have at most 3 audit-stream destinations." }, 409],
			[{ kind: "validation", message: "Enter a name." }, 400],
			[{ kind: "unauthenticated" }, 401],
			[{ kind: "unexpected", ref: "r1" }, 500],
		] as const) {
			h.actions[action].mockResolvedValue({ ok: false, error });
			expect((await call()).status).toBe(status);
		}
	});

	it.each(WRITES)("$name answers an unexpected failure with 500 and none of its text", async ({ action, call }) => {
		h.actions[action].mockRejectedValue(new Error(`boom ${SECRET}`));
		const res = await call();
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain(SECRET);
	});

	it("answers what a write threw as the console would", async () => {
		for (const [thrown, status] of [
			[new ForbiddenError("manage_members", { type: "member" }), 403],
			[new ActionRefusal("entitlement", "Audit-log streaming requires an Enterprise plan.", "auditStream"), 402],
			[new ActionRefusal("conflict", "A destination's kind cannot change."), 409],
			[new UnauthorizedError(), 401],
			["not an error", 500],
		] as const) {
			h.actions.updateAuditStreamDestination.mockRejectedValue(thrown);
			expect((await updateRoute(request("PATCH", `/destinations/${ID}`, { name: "x" }), destination(ID))).status).toBe(status);
		}
	});
});
