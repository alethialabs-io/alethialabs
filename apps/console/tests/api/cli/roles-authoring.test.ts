// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The CLI role routes (`POST /api/cli/roles`, `DELETE /api/cli/roles/:id`) author a custom role
// through the same path as the console action (lib/authz/custom-role-authoring.ts), answered in
// the CLI's HTTP shapes: entitlement → 402, privilege ceiling → 403, not-found → 404.
//
// The analogue of the stand-in-port cases in tests/actions/roles.test.ts. The route's PDP check
// (`authorizeCli`) is stubbed to pass, so each answer below is the authoring path's. The privilege
// ceiling's PDP read (`actorHoldsAllKeys`) is stubbed per case; the ceiling against the real PDP
// is tests/integration/roles-authz.test.ts. The entitlement math and the registry stay real.
// Expected values are written out by hand.

import type {
	CustomRoleCreateInput,
	CustomRolesPort,
	CustomRolesPortContext,
	PortResult,
	StoredCustomRole,
} from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The actor the stubbed CLI guard resolves. */
interface ActorStub {
	userId: string;
	orgId: string;
	entitlements?: { customRoles: boolean };
}

const h = vi.hoisted(() => {
	const port: { current: CustomRolesPort | null } = { current: null };
	const actor: { current: ActorStub } = { current: { userId: "user-1", orgId: "org-1" } };
	return { port, actor };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: async () => ({ actor: h.actor.current, credential: "session" }),
}));
vi.mock("@/lib/authz/ceiling", () => ({ actorHoldsAllKeys: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: vi.fn() }));
vi.mock("@/lib/enterprise", () => ({ getCustomRolesPort: () => h.port.current }));
// The target rules on a role that deny grants use (lib/authz/access-guards.ts): no deny grant uses
// the role, and every rule passes, unless a case says otherwise. Their SQL runs against a real
// database in tests/integration/access-narrowing-without-feature.test.ts.
vi.mock("@/lib/authz/access-guards", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/access-guards")>()),
	denyGrantsUsingRole: vi.fn(async () => []),
	restoreRefusal: vi.fn(async () => null),
	roleWidenRefusal: vi.fn(async () => null),
}));
// Deleting a role is core's narrowing write (lib/authz/custom-role-store.ts), on any plan; its SQL is
// tests/integration/roles-authz.test.ts. Here it answers the deleted role's name.
vi.mock("@/lib/authz/custom-role-store", () => ({
	deleteCustomRole: vi.fn(),
	readCustomRole: vi.fn(),
	removeCustomRolePermissions: vi.fn(),
}));

import { DELETE } from "@/app/api/cli/roles/[id]/route";
import { POST } from "@/app/api/cli/roles/route";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { actorHoldsAllKeys } from "@/lib/authz/ceiling";
import { deleteCustomRole } from "@/lib/authz/custom-role-store";

/** The id the stand-in port gives a created role (a uuid: the wire contract checks it). */
const R1 = "00000000-0000-4000-8000-0000000000b1";

/** What the stand-in port was handed. */
interface PortCalls {
	create: { input: CustomRoleCreateInput; ctx: CustomRolesPortContext }[];
}

/** A port that accepts every write as given and never calls the ceiling it is handed. */
function acceptingPort(): PortCalls {
	const calls: PortCalls = { create: [] };
	const stored = (input: CustomRoleCreateInput): PortResult<StoredCustomRole> => ({
		ok: true,
		value: { id: R1, name: input.name, description: null, permissionKeys: [...input.permissionKeys] },
	});
	h.port.current = {
		create: async (input, ctx) => {
			calls.create.push({ input, ctx });
			return stored(input);
		},
		update: async (input) => stored(input),
	};
	return calls;
}

/** A port whose every operation answers `reason`. */
function refusingPort(reason: "not-entitled" | "not-found", message: string): void {
	const refused: PortResult<never> = { ok: false, refusal: { reason, capability: "customRoles", message } };
	h.port.current = {
		create: async () => refused,
		update: async () => refused,
	};
}

/** A POST /api/cli/roles request carrying `body`. */
function createRequest(body: unknown): Request {
	return new Request("http://localhost/api/cli/roles", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** Calls DELETE /api/cli/roles/:id. */
function deleteRole(id: string): Promise<Response> {
	return DELETE(new Request(`http://localhost/api/cli/roles/${id}`, { method: "DELETE" }), {
		params: Promise.resolve({ id }),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	h.actor.current = { userId: "user-1", orgId: "org-1", entitlements: { customRoles: true } };
	vi.mocked(actorHoldsAllKeys).mockResolvedValue(true);
	vi.mocked(deleteCustomRole).mockResolvedValue({ name: "Auditors", state: "revoked" });
	acceptingPort();
});

describe("POST /api/cli/roles", () => {
	it("creates the role through the port and records it", async () => {
		const calls = acceptingPort();
		const res = await POST(createRequest({ name: "Eng", permission_keys: ["org:view"] }));
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({
			role: { id: R1, name: "Eng", description: null, is_builtin: false, permission_keys: ["org:view"] },
		});
		expect(calls.create).toHaveLength(1);
		expect(calls.create[0]?.input).toMatchObject({ organizationId: "org-1", name: "Eng", permissionKeys: ["org:view"] });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"authz.role.create",
			expect.objectContaining({ resource_id: R1 }),
		);
		expect(recordActivity).toHaveBeenCalledWith(h.actor.current, "create", { type: "role", id: R1 });
	});

	it("answers 403 for keys beyond the actor's privilege, and never reaches the port", async () => {
		const calls = acceptingPort();
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		const res = await POST(createRequest({ name: "Escalate", permission_keys: ["billing:manage_billing"] }));
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: "A role may not include a permission you do not hold.",
			reason: "role_exceeds_author_privilege",
		});
		expect(calls.create).toHaveLength(0);
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("answers 402 with the upsell when the org lacks the entitlement, and never reaches the port", async () => {
		const calls = acceptingPort();
		h.actor.current = { userId: "user-1", orgId: "org-1" };
		const res = await POST(createRequest({ name: "Eng", permission_keys: ["org:view"] }));
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "Custom roles require an Enterprise license." });
		expect(calls.create).toHaveLength(0);
	});

	it("answers 402 with the upsell when no enterprise module provides the port", async () => {
		h.port.current = null;
		const res = await POST(createRequest({ name: "Eng", permission_keys: ["org:view"] }));
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "Custom roles require an Enterprise license." });
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("answers 402 for the port's own entitlement refusal", async () => {
		refusingPort("not-entitled", "Custom roles require an Enterprise license.");
		const res = await POST(createRequest({ name: "Eng", permission_keys: ["org:view"] }));
		expect(res.status).toBe(402);
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("answers 400 for a body that is not a role", async () => {
		const res = await POST(createRequest({ permission_keys: ["org:view"] }));
		expect(res.status).toBe(400);
	});
});

describe("DELETE /api/cli/roles/:id", () => {
	// Deleting a role only narrows access, so it needs `manage_members` (the route's guard) and NOT
	// the `customRoles` feature or the ee/ port (lib/authz/access-write.ts).
	it("deletes the org's role in core and records it with its name", async () => {
		const res = await deleteRole(R1);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, state: "revoked" });
		expect(deleteCustomRole).toHaveBeenCalledWith("org-1", R1);
		expect(recordActivity).toHaveBeenCalledWith(
			h.actor.current,
			"destroy",
			{ type: "role", id: R1 },
			{ resourceName: "Auditors" },
		);
	});

	it("deletes the role for an org without the feature, and with no enterprise module loaded", async () => {
		h.actor.current = { userId: "user-1", orgId: "org-1" };
		h.port.current = null;
		const res = await deleteRole(R1);
		expect(res.status).toBe(200);
		expect(deleteCustomRole).toHaveBeenCalledWith("org-1", R1);
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"authz.role.delete",
			expect.objectContaining({ resource_id: R1, action: "delete" }),
		);
	});

	it("records a null name when the org had no such custom role (a built-in, or another org's)", async () => {
		vi.mocked(deleteCustomRole).mockResolvedValue({ name: null, state: "revoked" });
		const res = await deleteRole(R1);
		expect(res.status).toBe(200);
		expect(recordActivity).toHaveBeenCalledWith(
			h.actor.current,
			"destroy",
			{ type: "role", id: R1 },
			{ resourceName: null },
		);
	});
});
