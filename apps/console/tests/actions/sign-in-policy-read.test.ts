// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read the sign-in policy settings, the CLI and MCP show (lib/rpc/procedures/sign-in-policy.ts):
// the policy, and — to a caller who may manage members — who requiring a second factor would step up
// (#8848). The database is a stand-in keyed by table (a join by both tables, `member+user`); it also
// records the columns each query selects, so the test can hold that no factor secret, recovery code
// hash or credential id is ever read.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";

const h = vi.hoisted(() => ({
	managesMembers: true,
	asked: [] as unknown[],
	selected: [] as string[],
	rows: {} as Record<string, unknown[]>,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// The auth server's resolved session lifetime: 7 days in seconds, Better Auth's own default, which is
// what this instance runs with (lib/auth/index.ts sets no `session.expiresIn`).
vi.mock("@/lib/auth", () => ({
	auth: { handler: vi.fn(), $context: Promise.resolve({ sessionConfig: { expiresIn: 604800 } }) },
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.example" }) }));
vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async () => ({
		userId: USER,
		orgId: ORG,
		credential: "session",
		entitlements: { requireSecondFactor: true, sessionPolicy: false },
	})),
}));
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		can: async (_actor: unknown, action: unknown, resource: unknown) => {
			h.asked.push([action, resource]);
			return { allowed: h.managesMembers };
		},
	}),
}));
vi.mock("@/lib/authz/entitlements", () => ({
	getEntitlements: (actor: { entitlements: unknown }) => actor.entitlements,
}));
vi.mock("@/lib/db", async () => {
	const { getTableName, isTable } = await import("drizzle-orm");
	return {
		getServiceDb: () => ({
			select: (fields: object) => ({
				from: (table: unknown) => {
					const name = (t: unknown) => (isTable(t) ? getTableName(t) : "?");
					h.selected.push(...Object.keys(fields));
					const where = (key: string) => () => {
						const rows = h.rows[key] ?? [];
						return Object.assign(Promise.resolve(rows), { limit: async () => rows });
					};
					return {
						where: where(name(table)),
						innerJoin: (joined: unknown) => ({ where: where(`${name(table)}+${name(joined)}`) }),
					};
				},
			}),
		}),
	};
});

import { readSignInPolicy, type StepUpCandidate, stepUpOf } from "@/lib/rpc/procedures/sign-in-policy";

/** An active member of the organization, as the step-up read sees one. */
function candidate(
	n: number,
	factors: { totp?: boolean; passkey?: boolean } = {},
	name: string | null = `Member ${n}`,
): StepUpCandidate {
	const userId = `u-${String(n).padStart(3, "0")}`;
	return { userId, name, email: `m${n}@acme.test`, totp: factors.totp ?? false, passkey: factors.passkey ?? false };
}

/** The policy row as the read selects it. */
function policyRow(phishingResistantOnly: boolean) {
	return {
		requireSecondFactor: false,
		secondFactorPhishingResistantOnly: phishingResistantOnly,
		requireIdpMfaClaim: false,
		sessionMaxAgeMinutes: null,
		sessionIdleMinutes: null,
	};
}

beforeEach(() => {
	h.managesMembers = true;
	h.asked = [];
	h.selected = [];
	// The ACTIVE members are what the `member+user` join answers (the status filter is the SQL's,
	// held in the integration suite); a suspended member never reaches the list.
	h.rows = {
		org_sign_in_policy: [policyRow(true)],
		member: [{ role: "owner" }],
		"member+user": [
			{ userId: "u-001", name: "Olga Owner", email: "owner@acme.test" },
			{ userId: "u-002", name: "Tom", email: "totp@acme.test" },
			{ userId: "u-003", name: "Pia", email: "passkey@acme.test" },
			{ userId: "u-004", name: null, email: "both@acme.test" },
		],
		"user_second_factor+member": [{ userId: "u-002" }, { userId: "u-004" }],
		"passkey+member": [{ userId: "u-003" }, { userId: "u-004" }],
	};
});

describe("readSignInPolicy: who a second factor would step up", () => {
	it("names the owner without a factor and the member with only an app under passkeys-only", async () => {
		const read = await readSignInPolicy();
		expect(read.organizationId).toBe(ORG);
		expect(read.canEdit).toBe(true);
		expect(read.wouldStepUp).toEqual({
			count: 2,
			members: [
				{ userId: "u-001", name: "Olga Owner", email: "owner@acme.test", reason: "no_second_factor" },
				{ userId: "u-002", name: "Tom", email: "totp@acme.test", reason: "not_phishing_resistant" },
			],
		});
		expect(h.asked).toEqual([["manage_members", { type: "member" }]]);
	});

	it("counts an authenticator app as compliant when any second factor counts", async () => {
		h.rows.org_sign_in_policy = [policyRow(false)];
		expect((await readSignInPolicy()).wouldStepUp).toEqual({
			count: 1,
			members: [{ userId: "u-001", name: "Olga Owner", email: "owner@acme.test", reason: "no_second_factor" }],
		});
	});

	it("counts under a PROPOSED passkeys-only setting when the caller gives one (#8656 Q11)", async () => {
		// Turning passkeys-only ON: the member with only an app is listed, though the policy says off.
		h.rows.org_sign_in_policy = [policyRow(false)];
		expect((await readSignInPolicy({ proposedPhishingResistantOnly: true })).wouldStepUp?.members.map((m) => m.reason)).toEqual([
			"no_second_factor",
			"not_phishing_resistant",
		]);
		// Turning it OFF: the same member is no longer listed, though the policy says on.
		h.rows.org_sign_in_policy = [policyRow(true)];
		const off = await readSignInPolicy({ proposedPhishingResistantOnly: false });
		expect(off.wouldStepUp?.count).toBe(1);
		// The policy itself is still the stored one: the proposal changes only the count.
		expect(off.policy.secondFactorPhishingResistantOnly).toBe(true);
	});

	it("answers the instance's own session lifetime, in minutes (#8656 Q7)", async () => {
		expect((await readSignInPolicy()).instanceSessionMaxAgeMinutes).toBe(10080);
	});

	it("reads a missing policy row as the defaults, and an empty organization as nobody", async () => {
		h.rows.org_sign_in_policy = [];
		h.rows["member+user"] = [];
		const read = await readSignInPolicy();
		expect(read.policy.secondFactorPhishingResistantOnly).toBe(false);
		expect(read.wouldStepUp).toEqual({ count: 0, members: [] });
	});

	it("names nobody to a caller who may not manage members", async () => {
		h.managesMembers = false;
		const read = await readSignInPolicy();
		expect(read.wouldStepUp).toBeNull();
		expect(h.selected).not.toContain("email");
	});

	it("reads only who holds which factor: never a secret, a recovery code or a credential id", async () => {
		await readSignInPolicy();
		expect(h.selected.length).toBeGreaterThan(0);
		for (const column of h.selected) {
			expect(column).not.toMatch(/secret|recovery|credential|publicKey|counter|aaguid/i);
		}
	});
});

describe("stepUpOf", () => {
	it("lists a member with no factor at all, under either policy", () => {
		const none = [candidate(1)];
		for (const phishingResistantOnly of [false, true]) {
			expect(stepUpOf(none, phishingResistantOnly)).toEqual({
				count: 1,
				members: [{ userId: "u-001", name: "Member 1", email: "m1@acme.test", reason: "no_second_factor" }],
			});
		}
	});

	it("lists a member with only an authenticator app only when passkeys alone count", () => {
		const totp = [candidate(1, { totp: true })];
		expect(stepUpOf(totp, false)).toEqual({ count: 0, members: [] });
		expect(stepUpOf(totp, true).members[0]?.reason).toBe("not_phishing_resistant");
	});

	it("never lists a member with a passkey", () => {
		const keys = [candidate(1, { passkey: true }), candidate(2, { passkey: true, totp: true })];
		expect(stepUpOf(keys, true)).toEqual({ count: 0, members: [] });
	});

	it("counts every member and names only the first fifty, by name then email", () => {
		const members = Array.from({ length: 73 }, (_, i) => candidate(72 - i));
		const stepUp = stepUpOf(members, false);
		expect(stepUp.count).toBe(73);
		expect(stepUp.members).toHaveLength(50);
		expect(stepUp.members[0]?.name).toBe("Member 0");
		expect(stepUp.members.map((m) => m.name)).toEqual([...stepUp.members.map((m) => m.name)].sort());
	});

	it("orders equal names by email, then by id, with no name first", () => {
		const members: StepUpCandidate[] = [
			{ userId: "u-3", name: "Same", email: "b@acme.test", totp: false, passkey: false },
			{ userId: "u-2", name: "Same", email: "a@acme.test", totp: false, passkey: false },
			{ userId: "u-1", name: "Same", email: "a@acme.test", totp: false, passkey: false },
			{ userId: "u-4", name: null, email: "z@acme.test", totp: false, passkey: false },
		];
		expect(stepUpOf(members, false, 10).members.map((m) => m.userId)).toEqual(["u-4", "u-1", "u-2", "u-3"]);
	});
});
