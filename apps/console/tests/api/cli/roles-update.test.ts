// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `PUT /api/cli/roles/:id` rewrites a custom role through the same path as the console's
// updateRole action (lib/authz/custom-role-authoring.ts → rewriteCustomRole), answered in the
// CLI's HTTP shapes: entitlement → 402, privilege ceiling → 403, not-found → 404.
//
// The companion of roles-authoring.test.ts, which covers POST and DELETE. The route's PDP check
// (`authorizeCli`) is stubbed to pass, so each answer below is the authoring path's. The privilege
// ceiling's PDP read (`actorHoldsAllKeys`) is stubbed per case; the ceiling against the real PDP is
// tests/integration/roles-authz.test.ts. The entitlement math and the registry stay real. Expected
// values are written out by hand.

import type {
	CustomRoleUpdateInput,
	CustomRolesPort,
	CustomRolesPortContext,
	PortResult,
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
	const resyncRole = vi.fn<(roleId: string) => Promise<void>>(async () => undefined);
	return { port, actor, resyncRole };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: async () => ({ actor: h.actor.current, credential: "session" }),
}));
vi.mock("@/lib/authz/ceiling", () => ({ actorHoldsAllKeys: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => ({ resyncRole: h.resyncRole }) }));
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
// The stored role the rewrite is classified against, and core's narrowing write
// (lib/authz/custom-role-store.ts); their SQL is tests/integration/roles-authz.test.ts.
vi.mock("@/lib/authz/custom-role-store", () => ({
	deleteCustomRole: vi.fn(),
	readCustomRole: vi.fn(),
	removeCustomRolePermissions: vi.fn(),
	removeRoleKeysAccess: vi.fn(async () => "revoked"),
}));

import { PUT } from "@/app/api/cli/roles/[id]/route";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { actorHoldsAllKeys } from "@/lib/authz/ceiling";
import { readCustomRole, removeCustomRolePermissions, removeRoleKeysAccess } from "@/lib/authz/custom-role-store";

/** The custom role every case rewrites (a uuid: the wire contract checks it). */
const R1 = "00000000-0000-4000-8000-0000000000c1";

/** The role as stored before each rewrite: what the classifier compares the request with. */
const STORED = {
	name: "Deployers",
	description: "Ship",
	permissionKeys: ["org:view", "project:deploy"],
};

/** What the stand-in port's update was handed. */
type UpdateCalls = { input: CustomRoleUpdateInput; ctx: CustomRolesPortContext }[];

/** A port that accepts every rewrite as given and never calls the ceiling it is handed. */
function acceptingPort(): UpdateCalls {
	const calls: UpdateCalls = [];
	const refused: PortResult<never> = {
		ok: false,
		refusal: { reason: "not-found", capability: "customRoles", message: "unused" },
	};
	h.port.current = {
		create: async () => refused,
		update: async (input, ctx) => {
			calls.push({ input, ctx });
			return {
				ok: true,
				value: {
					id: input.roleId,
					name: input.name,
					description: input.description ?? null,
					permissionKeys: [...input.permissionKeys],
				},
			};
		},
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

/** Calls PUT /api/cli/roles/:id with `body`. */
function updateRole(id: string, body: unknown): Promise<Response> {
	return PUT(
		new Request(`http://localhost/api/cli/roles/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id }) },
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	h.actor.current = { userId: "user-1", orgId: "org-1", entitlements: { customRoles: true } };
	vi.mocked(actorHoldsAllKeys).mockResolvedValue(true);
	vi.mocked(readCustomRole).mockResolvedValue(STORED);
	vi.mocked(removeRoleKeysAccess).mockResolvedValue("revoked");
	acceptingPort();
});

describe("PUT /api/cli/roles/:id", () => {
	it("rewrites the role through the port, removes the access of the key it lost, and records it", async () => {
		const calls = acceptingPort();
		const res = await updateRole(R1, {
			name: "Release managers",
			description: "Ship to prod",
			permission_keys: ["project:deploy", "project:read"],
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			role: {
				id: R1,
				name: "Release managers",
				description: "Ship to prod",
				is_builtin: false,
				permission_keys: ["project:deploy", "project:read"],
			},
			state: "revoked",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toEqual({
			organizationId: "org-1",
			roleId: R1,
			name: "Release managers",
			description: "Ship to prod",
			permissionKeys: ["project:deploy", "project:read"],
		});
		// It lost org:view: those tuples are removed, awaited; the grants' reconcile writes the new key.
		expect(removeRoleKeysAccess).toHaveBeenCalledWith("org-1", R1, ["org:view"]);
		expect(h.resyncRole).not.toHaveBeenCalled();
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"authz.role.edit",
			expect.objectContaining({ resource_id: R1, action: "edit" }),
		);
		expect(recordActivity).toHaveBeenCalledWith(h.actor.current, "edit", { type: "role", id: R1 });
	});

	it("accepts an empty key set: a role may be emptied", async () => {
		const calls = acceptingPort();
		const res = await updateRole(R1, { name: "Parked", permission_keys: [] });
		expect(res.status).toBe(200);
		expect(calls[0]?.input.permissionKeys).toEqual([]);
	});

	it("answers 403 for keys beyond the editor's privilege, and never reaches the port", async () => {
		const calls = acceptingPort();
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		const res = await updateRole(R1, { name: "Escalate", permission_keys: ["billing:manage_billing"] });
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: "A role may not be given a permission you do not hold.",
			reason: "role_exceeds_editor_privilege",
		});
		expect(calls).toHaveLength(0);
		expect(h.resyncRole).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("answers 402 with the upsell when the org lacks the entitlement, and never reaches the port", async () => {
		const calls = acceptingPort();
		h.actor.current = { userId: "user-1", orgId: "org-1" };
		const res = await updateRole(R1, { name: "Eng", permission_keys: ["org:view"] });
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "Custom roles require an Enterprise license." });
		expect(calls).toHaveLength(0);
	});

	it("answers 402 with the upsell when no enterprise module provides the port", async () => {
		h.port.current = null;
		const res = await updateRole(R1, { name: "Eng", permission_keys: ["org:view"] });
		expect(res.status).toBe(402);
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("answers 404 for the port's not-found refusal (a built-in role, or another org's)", async () => {
		refusingPort("not-found", "No such role.");
		const res = await updateRole(R1, { name: "owner", permission_keys: ["org:view"] });
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "No such role." });
		expect(h.resyncRole).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("answers 404 when the org has no such custom role, before any write", async () => {
		const calls = acceptingPort();
		vi.mocked(readCustomRole).mockResolvedValue(null);
		const res = await updateRole(R1, { name: "Eng", permission_keys: ["org:view"] });
		expect(res.status).toBe(404);
		expect(calls).toHaveLength(0);
		expect(removeCustomRolePermissions).not.toHaveBeenCalled();
	});

	describe("a rewrite that only removes permissions narrows access", () => {
		it("is made by core for an org WITHOUT the feature and with no enterprise module, and never reaches the port", async () => {
			const calls = acceptingPort();
			h.actor.current = { userId: "user-1", orgId: "org-1" };
			const res = await updateRole(R1, { name: "Deployers", description: "Ship", permission_keys: ["org:view"] });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({
				role: { id: R1, name: "Deployers", description: "Ship", is_builtin: false, permission_keys: ["org:view"] },
				state: "revoked",
			});
			expect(removeCustomRolePermissions).toHaveBeenCalledWith("org-1", R1, ["org:view"]);
			expect(calls).toHaveLength(0);
			expect(removeRoleKeysAccess).toHaveBeenCalledWith("org-1", R1, ["project:deploy"]);
			expect(h.resyncRole).not.toHaveBeenCalled();
			expect(recordActivity).toHaveBeenCalledWith(h.actor.current, "edit", { type: "role", id: R1 });

			h.port.current = null;
			expect((await updateRole(R1, { name: "Deployers", description: "Ship", permission_keys: [] })).status).toBe(200);
		});

		it("answers propagating while removing the lost keys' access has not finished", async () => {
			vi.mocked(removeRoleKeysAccess).mockResolvedValue("propagating");
			const res = await updateRole(R1, { name: "Deployers", description: "Ship", permission_keys: ["org:view"] });
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({ state: "propagating" });
		});

		it("adding keys only re-syncs in the background and removes nothing", async () => {
			const res = await updateRole(R1, {
				name: "Deployers",
				description: "Ship",
				permission_keys: ["org:view", "project:deploy", "project:read"],
			});
			expect(res.status).toBe(200);
			expect(removeRoleKeysAccess).toHaveBeenCalledWith("org-1", R1, []);
			expect(h.resyncRole).toHaveBeenCalledWith(R1);
		});

		it("still holds the editor to the ceiling on the keys the role keeps", async () => {
			vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
			const res = await updateRole(R1, { name: "Deployers", description: "Ship", permission_keys: ["project:deploy"] });
			expect(res.status).toBe(403);
			expect(removeCustomRolePermissions).not.toHaveBeenCalled();
		});

		it("is NOT what adding a key or renaming is: both answer 402 without the feature", async () => {
			h.actor.current = { userId: "user-1", orgId: "org-1" };
			const added = await updateRole(R1, {
				name: "Deployers",
				description: "Ship",
				permission_keys: ["org:view", "project:deploy", "project:destroy"],
			});
			expect(added.status).toBe(402);
			const renamed = await updateRole(R1, { name: "Shippers", description: "Ship", permission_keys: ["org:view"] });
			expect(renamed.status).toBe(402);
			expect(removeCustomRolePermissions).not.toHaveBeenCalled();
		});
	});

	it("answers 400 for a body without a name or a key set", async () => {
		expect((await updateRole(R1, { permission_keys: ["org:view"] })).status).toBe(400);
		expect((await updateRole(R1, { name: "Eng" })).status).toBe(400);
		expect((await updateRole(R1, { name: "   ", permission_keys: [] })).status).toBe(400);
	});
});
