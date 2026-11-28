// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the custom-role actions (each a `defineAction` since #6129, so every
// refusal is asserted as its typed `ActionResult`) and the custom-role read (`listCustomRoles`, now
// in lib/rpc/procedures/members.ts): stub the actor, a queue-based thenable
// drizzle chain (each awaited terminal/.returning() shifts the next seeded result-set), and the
// side-effect deps (alerts, activity, tuple-sync). The entitlement math (getEntitlements) and the
// permission registry stay REAL.
//
// The writes are performed by the ee/ custom roles port (#8027). Here a stand-in port records what
// the action hands it and answers a stored role; the real port, its entitlement gate, its key
// filtering and its SQL are ee/src/custom-roles/custom-roles.test.ts, and the real port against a
// real database is tests/integration/roles-authz.test.ts. So this suite asserts what stays core's:
// the PDP gate, the Enterprise gate, the upsell when no port is loaded, the registry and the
// privilege ceiling the action hands the port, how a port refusal is answered, and which side
// effect ran with what.

import type {
	CustomRoleCreateInput,
	CustomRolesPort,
	CustomRolesPortContext,
	PortResult,
	StoredCustomRole,
} from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const enterprise = vi.hoisted(() => {
	const state: { port: CustomRolesPort | null } = { port: null };
	return state;
});

vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: vi.fn() }));
// The privilege ceiling calls the real PDP (getPdp().can → db); mock it to "within ceiling" by
// default so these unit tests exercise the gate/DB behavior. The ceiling's own denial is proven
// against the real PDP in tests/integration/roles-authz.test.ts.
vi.mock("@/lib/authz/ceiling", () => ({
	actorHoldsAllKeys: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: vi.fn() }));
vi.mock("@/lib/enterprise", () => ({ getCustomRolesPort: () => enterprise.port }));

import { createRole, deleteRole, updateRole } from "@/app/server/actions/roles";
import { listCustomRoles } from "@/lib/rpc/procedures/members";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { actorHoldsAllKeys } from "@/lib/authz/ceiling";
import { authorizeQuiet } from "@/lib/authz/guard";
import { PERMISSIONS } from "@/lib/authz/registry";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { log } from "@/lib/observability/log";

/** Role ids as the actions now require them: uuids. */
const R1 = "00000000-0000-4000-8000-0000000000b1";
const R2 = "00000000-0000-4000-8000-0000000000b2";
const RX = "00000000-0000-4000-8000-0000000000bf";

/**
 * A drizzle-ish chain where every builder returns the chain and each awaited terminal
 * (`.then` / `.returning()` / `.limit()`) shifts the next seeded result-set off a queue.
 * Spies capture `.insert()`/`.delete()` tables, `.values()` payloads, and `.set()` writes.
 */
function mockDb(queue: unknown[]) {
	const insertTables: unknown[] = [];
	const deleteTables: unknown[] = [];
	const valuesCalls: unknown[] = [];
	const setSpy = vi.fn();
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: () => db,
		limit: () => db,
		update: () => db,
		insert: (table: unknown) => {
			insertTables.push(table);
			return db;
		},
		delete: (table: unknown) => {
			deleteTables.push(table);
			return db;
		},
		values: (v: unknown) => {
			valuesCalls.push(v);
			return db;
		},
		set: (...a: unknown[]) => {
			setSpy(...a);
			return db;
		},
		returning: () => db,
		then: (resolve: (v: unknown) => void) => resolve(queue.shift()),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return { insertTables, deleteTables, valuesCalls, setSpy };
}

/** Actor in an org WITHOUT the customRoles entitlement (community baseline). The PDP gate
 *  (authorizeQuiet) is satisfied — it resolves the actor — so the denial under test is the
 *  entitlement, not authorization. */
function communityActor() {
	vi.mocked(authorizeQuiet).mockResolvedValue({
		credential: "session",
		orgId: "org-1",
		userId: "user-1",
	} as never);
}

/** Actor in an org WITH the customRoles entitlement (Enterprise) and the PDP gate satisfied. */
function enterpriseActor() {
	vi.mocked(authorizeQuiet).mockResolvedValue({
		credential: "session",
		orgId: "org-1",
		userId: "user-1",
		entitlements: { customRoles: true },
	} as never);
}

/** What a stand-in port operation does with what the action handed it. */
interface PortCalls {
	create: { input: CustomRoleCreateInput; ctx: CustomRolesPortContext }[];
	update: { input: CustomRoleCreateInput & { roleId: string }; ctx: CustomRolesPortContext }[];
	delete: { organizationId: string; roleId: string }[];
}

/** The role the stand-in answers for `input`: the keys the registry knows, through the ceiling. */
async function stored(
	id: string,
	input: CustomRoleCreateInput,
	ctx: CustomRolesPortContext,
): Promise<PortResult<StoredCustomRole>> {
	const keys = [...new Set(input.permissionKeys.filter((k) => ctx.knownPermissionKeys.has(k)))];
	await ctx.assertWithinCeiling(keys);
	return {
		ok: true,
		value: { id, name: input.name, description: input.description?.trim() || null, permissionKeys: keys },
	};
}

/**
 * A stand-in for the entitled ee/ port. It filters keys through the context and calls its ceiling as
 * the real port does, records every call, and answers `deletedName` from a delete.
 */
function standInPort(opts: { deletedName?: string | null } = {}): PortCalls {
	const calls: PortCalls = { create: [], update: [], delete: [] };
	enterprise.port = {
		create: async (input, ctx) => {
			calls.create.push({ input, ctx });
			return stored(R1, input, ctx);
		},
		update: async (input, ctx) => {
			calls.update.push({ input, ctx });
			return stored(input.roleId, input, ctx);
		},
		delete: async (input) => {
			calls.delete.push(input);
			return { ok: true, value: { name: opts.deletedName === undefined ? "Auditors" : opts.deletedName } };
		},
	};
	return calls;
}

/** A port whose every operation answers `refusal`, and that must not be reached past it. */
function refusingPort(reason: "not-entitled" | "not-found", message: string): void {
	const refused = { ok: false as const, refusal: { reason, capability: "customRoles", message } };
	enterprise.port = {
		create: async () => refused,
		update: async () => refused,
		delete: async () => refused,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(actorHoldsAllKeys).mockResolvedValue(true);
	standInPort();
	vi.mocked(getTupleSync).mockReturnValue({
		resyncRole: vi.fn(() => Promise.resolve()),
	} as never);
});

describe("PDP gate (authorizeQuiet) — a member without manage_members is blocked", () => {
	// A viewer/operator holds a role but NOT `member:manage_members`, so the real PDP denies the
	// mutations; here we simulate that by making authorizeQuiet throw and assert the port is never reached.
	// (The real-PDP proof is tests/integration/roles-authz.test.ts.)
	const deny = () =>
		vi
			.mocked(authorizeQuiet)
			.mockRejectedValue(
				new ForbiddenError("manage_members", { type: "member" }, "no_grant"),
			);

	it("createRole answers forbidden and never reaches the port", async () => {
		const calls = standInPort();
		deny();
		expect(await createRole({ name: "Eng", permissionKeys: ["org:view"] })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(calls.create).toHaveLength(0);
	});

	it("updateRole answers forbidden and never reaches the port", async () => {
		const calls = standInPort();
		deny();
		expect(await updateRole({ id: R1, name: "Eng", permissionKeys: ["org:view"] })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(calls.update).toHaveLength(0);
	});

	it("deleteRole answers forbidden and never reaches the port", async () => {
		const calls = standInPort();
		deny();
		expect(await deleteRole({ id: R1 })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(calls.delete).toHaveLength(0);
	});
});

describe("listCustomRoles", () => {
	it("returns an empty array when the org has no custom roles", async () => {
		communityActor();
		mockDb([[]]); // role select → none
		expect(await listCustomRoles()).toEqual([]);
	});

	it("groups permission keys under each role", async () => {
		communityActor();
		mockDb([
			[
				{ id: R1, name: "Eng" },
				{ id: R2, name: "Ops" },
			],
			[
				{ roleId: R1, key: "org:view" },
				{ roleId: R1, key: "project:create" },
				{ roleId: R2, key: "runner:view" },
			],
		]);
		const roles = await listCustomRoles();
		expect(roles).toEqual([
			{ id: R1, name: "Eng", permissionKeys: ["org:view", "project:create"] },
			{ id: R2, name: "Ops", permissionKeys: ["runner:view"] },
		]);
	});

	it("does not require the customRoles entitlement (read path)", async () => {
		communityActor();
		mockDb([[]]);
		await expect(listCustomRoles()).resolves.toEqual([]);
	});
});

describe("the port the actions write through", () => {
	it("is handed the whole permission registry as the known keys", async () => {
		enterpriseActor();
		const calls = standInPort();
		await createRole({ name: "Eng", permissionKeys: ["org:view"] });
		expect([...(calls.create[0]?.ctx.knownPermissionKeys ?? [])].sort()).toEqual(PERMISSIONS.map((p) => p.key).sort());
	});

	it.each([
		["createRole", () => createRole({ name: "Eng", permissionKeys: ["org:view"] })],
		["updateRole", () => updateRole({ id: R1, name: "Eng", permissionKeys: ["org:view"] })],
		["deleteRole", () => deleteRole({ id: R1 })],
	] as const)("%s answers the upsell, and emits nothing, when no enterprise module provides the port", async (_name, call) => {
		enterpriseActor();
		enterprise.port = null;
		expect(await call()).toMatchObject({
			ok: false,
			error: { kind: "entitlement", feature: "customRoles", message: "Custom roles require an Enterprise license." },
		});
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it.each([
		["createRole", () => createRole({ name: "Eng", permissionKeys: ["org:view"] })],
		["updateRole", () => updateRole({ id: R1, name: "Eng", permissionKeys: ["org:view"] })],
		["deleteRole", () => deleteRole({ id: R1 })],
	] as const)("%s answers the port's own entitlement refusal, and emits nothing", async (_name, call) => {
		enterpriseActor();
		refusingPort("not-entitled", "Custom roles require an Enterprise license.");
		expect(await call()).toMatchObject({
			ok: false,
			error: { kind: "entitlement", feature: "customRoles", message: "Custom roles require an Enterprise license." },
		});
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
		expect(getTupleSync).not.toHaveBeenCalled();
	});

	it("never reaches the port for an org without the entitlement", async () => {
		communityActor();
		const calls = standInPort();
		await createRole({ name: "Eng", permissionKeys: ["org:view"] });
		await updateRole({ id: R1, name: "Eng", permissionKeys: ["org:view"] });
		await deleteRole({ id: R1 });
		expect(calls).toEqual({ create: [], update: [], delete: [] });
	});
});

describe("the privilege ceiling is core's, whatever the port does", () => {
	/** A port that accepts every write and never calls the ceiling it is handed. */
	function carelessPort(): PortCalls {
		const calls: PortCalls = { create: [], update: [], delete: [] };
		const value: StoredCustomRole = { id: R1, name: "Escalate", description: null, permissionKeys: ["billing:manage_billing"] };
		enterprise.port = {
			create: async (input, ctx) => {
				calls.create.push({ input, ctx });
				return { ok: true, value };
			},
			update: async (input, ctx) => {
				calls.update.push({ input, ctx });
				return { ok: true, value };
			},
			delete: async () => ({ ok: true, value: { name: null } }),
		};
		return calls;
	}

	it("createRole refuses an over-ceiling role as forbidden, and never reaches the port", async () => {
		enterpriseActor();
		const calls = carelessPort();
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		const result = await createRole({ name: "Escalate", permissionKeys: ["billing:manage_billing", "bogus:nope"] });
		expect(result).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(actorHoldsAllKeys).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-1" }), ["billing:manage_billing"]);
		expect(calls.create).toHaveLength(0);
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("updateRole refuses an over-ceiling rewrite as forbidden, and never reaches the port", async () => {
		enterpriseActor();
		const calls = carelessPort();
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		const result = await updateRole({ id: R1, name: "Escalate", permissionKeys: ["billing:manage_billing"] });
		expect(result).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(calls.update).toHaveLength(0);
		expect(getTupleSync).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});
});

describe("createRole", () => {
	it("answers entitlement when the org lacks the customRoles entitlement", async () => {
		communityActor();
		expect(await createRole({ name: "Eng", permissionKeys: ["org:view"] })).toMatchObject({ ok: false, error: { kind: "entitlement" } });
	});

	it("hands the port the addressed org and the keys as given, answers the stored role, and emits side-effects", async () => {
		enterpriseActor();
		const calls = standInPort();
		const permissionKeys = [
			"org:view",
			"org:view", // duplicate → de-duped
			"project:create",
			"bogus:nope", // unknown → dropped
		];

		const result = await createRole({ name: "Eng", permissionKeys, description: "  " });

		expect(calls.create[0]?.input).toEqual({ organizationId: "org-1", name: "Eng", description: "  ", permissionKeys });
		expect(result).toEqual({
			ok: true,
			data: { id: R1, name: "Eng", description: null, permissionKeys: ["org:view", "project:create"] },
		});
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"authz.role.create",
			expect.objectContaining({ action: "create", resource_id: R1 }),
		);
		expect(recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1" }),
			"create",
			{ type: "role", id: R1 },
		);
	});

	it("hands the port a ceiling that refuses a key the author does not hold, as forbidden", async () => {
		enterpriseActor();
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		expect(await createRole({ name: "Escalate", permissionKeys: ["org:view"] })).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});
		expect(actorHoldsAllKeys).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-1" }), ["org:view"]);
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("names the author's ceiling in the ceiling's refusal", async () => {
		const calls = standInPort();
		enterpriseActor();
		await createRole({ name: "Eng", permissionKeys: [] });
		const ctx = calls.create[0]?.ctx;
		if (!ctx) throw new Error("the port was not reached");
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		await expect(ctx.assertWithinCeiling(["billing:manage_billing"])).rejects.toMatchObject({
			name: "ForbiddenError",
			reason: "role_exceeds_author_privilege",
		});
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(true);
		await expect(ctx.assertWithinCeiling(["org:view"])).resolves.toBeUndefined();
	});
});

describe("updateRole", () => {
	it("answers entitlement when the org lacks the customRoles entitlement", async () => {
		communityActor();
		expect(await updateRole({ id: R1, name: "Eng", permissionKeys: [] })).toMatchObject({ ok: false, error: { kind: "entitlement" } });
	});

	it("answers not-found when the port finds no editable org role, and emits nothing", async () => {
		enterpriseActor();
		refusingPort("not-found", "Role not found.");
		expect(await updateRole({ id: RX, name: "Eng", permissionKeys: ["org:view"] })).toMatchObject({
			ok: false,
			error: { kind: "not-found", message: "Role not found." },
		});
		expect(getTupleSync).not.toHaveBeenCalled();
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("hands the port the role and the addressed org, resyncs tuples, and emits side-effects", async () => {
		enterpriseActor();
		const calls = standInPort();
		const resyncRole = vi.fn(() => Promise.resolve());
		vi.mocked(getTupleSync).mockReturnValue({ resyncRole } as never);

		await updateRole({ id: R1, name: "Renamed", permissionKeys: ["org:view", "junk:key"] });

		expect(calls.update[0]?.input).toEqual({
			organizationId: "org-1",
			roleId: R1,
			name: "Renamed",
			description: undefined,
			permissionKeys: ["org:view", "junk:key"],
		});
		expect(resyncRole).toHaveBeenCalledWith(R1);
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"authz.role.edit",
			expect.objectContaining({ action: "edit", resource_id: R1, severity: "warning" }),
		);
		expect(recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1" }),
			"edit",
			{ type: "role", id: R1 },
		);
	});

	it("names the editor's ceiling in the ceiling's refusal, and writes nothing past it", async () => {
		enterpriseActor();
		vi.mocked(actorHoldsAllKeys).mockResolvedValue(false);
		const result = await updateRole({ id: R1, name: "Escalate", permissionKeys: ["billing:manage_billing"] });
		expect(result).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(getTupleSync).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("a failed tuple resync is logged with the role and the caught error under `err`, and the edit still succeeds", async () => {
		enterpriseActor();
		vi.mocked(getTupleSync).mockReturnValue({
			resyncRole: vi.fn(() => Promise.reject(new Error("fga down"))),
		} as never);
		const logged = vi.spyOn(log, "error").mockImplementation(() => undefined);

		expect(await updateRole({ id: R1, name: "Renamed", permissionKeys: ["org:view"] })).toEqual({ ok: true, data: { id: R1 } });

		await vi.waitFor(() =>
			expect(logged).toHaveBeenCalledWith("[authz] role resync failed", {
				err: expect.objectContaining({ message: "fga down" }),
				role_id: R1,
			}),
		);
		logged.mockRestore();
	});
});

describe("deleteRole", () => {
	it("answers entitlement when the org lacks the customRoles entitlement", async () => {
		communityActor();
		expect(await deleteRole({ id: R1 })).toMatchObject({ ok: false, error: { kind: "entitlement" } });
	});

	it("deletes the org's role through the port and emits the destroy side-effects", async () => {
		enterpriseActor();
		// The port answers the role's name, which the deletion row keeps (#6735).
		const calls = standInPort({ deletedName: "Auditors" });
		await deleteRole({ id: R1 });
		expect(calls.delete).toEqual([{ organizationId: "org-1", roleId: R1 }]);
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"authz.role.delete",
			expect.objectContaining({ action: "delete", resource_id: R1, severity: "warning" }),
		);
		expect(recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1" }),
			"destroy",
			{ type: "role", id: R1 },
			{ resourceName: "Auditors" },
		);
	});

	it("records a null name when the port deleted nothing, as before", async () => {
		enterpriseActor();
		standInPort({ deletedName: null });
		await deleteRole({ id: RX });
		expect(recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1" }),
			"destroy",
			{ type: "role", id: RX },
			{ resourceName: null },
		);
	});
});
