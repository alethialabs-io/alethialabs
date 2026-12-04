// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The enforced single sign-on switch (EDN-E5): who may turn it, what it needs, and what it writes.
// The database is a stand-in that answers the transaction's statements by their text, so what is
// asserted is the order of the decisions and the values written; the SQL itself runs against
// Postgres in tests/integration/enforced-sso-settings.test.ts.

import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const OWNER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";

const h = vi.hoisted(() => ({
	statements: [] as string[],
	params: [] as unknown[][],
	enforced: null as boolean | null,
	verified: 1,
	owner: true,
	entitled: true,
	orgId: "",
	transactions: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async () => ({
		credential: "session",
		userId: OWNER,
		orgId: h.orgId,
		entitlements: { enforcedSso: h.entitled },
	})),
}));
vi.mock("@/lib/authz/entitlements", () => ({
	getEntitlements: (actor: { entitlements: { enforcedSso: boolean } }) => actor.entitlements,
}));
vi.mock("@/lib/rpc/procedures/sso-enforcement", () => ({ isActiveOrgOwner: vi.fn(async () => h.owner) }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/db", async () => {
	const { PgDialect } = await import("drizzle-orm/pg-core");
	const dialect = new PgDialect();
	const tx = {
		execute: async (query: SQL): Promise<unknown[]> => {
			const rendered = dialect.sqlToQuery(query);
			const statement = rendered.sql.replace(/\s+/g, " ").trim();
			h.statements.push(statement);
			h.params.push(rendered.params);
			if (statement.includes("pg_advisory_xact_lock")) return [];
			if (statement.startsWith("select sso_enforced")) return h.enforced === null ? [] : [{ sso_enforced: h.enforced }];
			if (statement.includes("as verified from sso_provider")) return [{ verified: h.verified }];
			if (statement.startsWith("insert into org_sign_in_policy")) return [];
			throw new Error(`unexpected statement: ${statement}`);
		},
	};
	return {
		getServiceDb: () => ({
			transaction: async <T>(run: (t: typeof tx) => Promise<T>): Promise<T> => {
				h.transactions += 1;
				return run(tx);
			},
		}),
	};
});

import { setSsoEnforcement } from "@/app/server/actions/sso-enforcement";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { OWNER_EMAIL_CODE_BYPASS_REQUIRED } from "@/lib/validations/sso-enforcement";

beforeEach(() => {
	vi.clearAllMocks();
	h.statements = [];
	h.params = [];
	h.enforced = null;
	h.verified = 1;
	h.owner = true;
	h.entitled = true;
	h.orgId = ORG;
	h.transactions = 0;
});

/** The parameters of the statement that writes the policy row, or undefined when none was written. */
const written = () => {
	const i = h.statements.findIndex((s) => s.startsWith("insert into org_sign_in_policy"));
	return i < 0 ? undefined : h.params[i];
};

describe("turning enforced single sign-on on", () => {
	it("writes the row inside the organization's provider lock, after checking a verified provider", async () => {
		const result = await setSsoEnforcement({ enforced: true });
		expect(result).toEqual({ ok: true, data: { enforced: true, changed: true } });
		expect(h.transactions).toBe(1);
		expect(h.params[0]).toEqual([`sso_provider:${ORG}`]);
		const order = ["pg_advisory_xact_lock", "select sso_enforced", "as verified", "insert into org_sign_in_policy"];
		expect(order.map((needle) => h.statements.findIndex((s) => s.includes(needle)))).toEqual([0, 1, 2, 3]);
		expect(written()).toEqual([ORG, true, OWNER]);
	});

	it("records the change and raises it", async () => {
		await setSsoEnforcement({ enforced: true });
		expect(recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ userId: OWNER, orgId: ORG }),
			"sso_enforcement_on",
			{ type: "org", id: ORG },
		);
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			ORG,
			"system.sso.enforcement_on",
			expect.objectContaining({ severity: "warning", actor_id: OWNER }),
		);
	});

	it("refuses with no verified provider, and writes nothing", async () => {
		h.verified = 0;
		const result = await setSsoEnforcement({ enforced: true });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict", message: expect.stringContaining("verify its domain") } });
		expect(written()).toBeUndefined();
		expect(recordActivity).not.toHaveBeenCalled();
	});

	it("refuses to turn the owners' email-code route off", async () => {
		const result = await setSsoEnforcement({ enforced: true, ownerEmailCodeBypass: false });
		expect(result).toMatchObject({ ok: false, error: { kind: "validation", message: OWNER_EMAIL_CODE_BYPASS_REQUIRED } });
		expect(h.transactions).toBe(0);
	});

	it("keeps the owners' route on when the client does not mention it", async () => {
		expect(await setSsoEnforcement({ enforced: true, ownerEmailCodeBypass: true })).toMatchObject({ ok: true });
	});

	it("writes nothing and records nothing when it is on already", async () => {
		h.enforced = true;
		expect(await setSsoEnforcement({ enforced: true })).toEqual({ ok: true, data: { enforced: true, changed: false } });
		expect(recordActivity).not.toHaveBeenCalled();
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});
});

describe("turning it off", () => {
	it("needs no verified provider and records the change", async () => {
		h.enforced = true;
		h.verified = 0;
		expect(await setSsoEnforcement({ enforced: false })).toEqual({ ok: true, data: { enforced: false, changed: true } });
		expect(h.statements.some((s) => s.includes("as verified"))).toBe(false);
		expect(written()).toEqual([ORG, false, OWNER]);
		expect(recordActivity).toHaveBeenCalledWith(expect.anything(), "sso_enforcement_off", { type: "org", id: ORG });
	});
});

describe("who may change it", () => {
	it("refuses an organization without the entitlement — the setting is read-only once a licence lapses", async () => {
		h.entitled = false;
		h.enforced = true;
		const result = await setSsoEnforcement({ enforced: false });
		expect(result).toMatchObject({ ok: false, error: { kind: "entitlement", feature: "enforcedSso" } });
		expect(h.transactions).toBe(0);
	});

	it("refuses a caller who is not an active owner", async () => {
		h.owner = false;
		const result = await setSsoEnforcement({ enforced: true });
		expect(result).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(h.transactions).toBe(0);
	});

	it("refuses a personal workspace", async () => {
		h.orgId = OWNER;
		const result = await setSsoEnforcement({ enforced: true });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
		expect(h.transactions).toBe(0);
	});
});
