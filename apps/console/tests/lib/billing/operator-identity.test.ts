// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #9137, Наредба Н-18 Прил. 29 т. 7: the billing scripts run as a named operator. The operator is the
// email of a VERIFIED Cloudflare Access token for the staff app, on the staff app's lists, with one
// console account; there is no development stand-in. Every run is recorded in platform_audit, an
// attempt before and a result after, and a script without an operator never starts its work.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import {
	issuedDocumentRecord,
	OPERATOR_TOKEN_ENV,
	type OperatorAuditRow,
	type OperatorIdentityDeps,
	type OperatorResolution,
	resolveOperator,
	runAsOperator,
	withOperatorRecord,
} from "@/lib/billing/operator-identity";

const ADMIN = "boss@alethialabs.io";
const SUPPORT = "helper@alethialabs.io";
const OPERATOR = { email: ADMIN, userId: "00000000-0000-4000-8000-0000000000aa" };

/** A configured environment carrying `token`, with one admin and one support member. */
function env(token = "a.b.c"): Record<string, string | undefined> {
	return {
		[OPERATOR_TOKEN_ENV]: token,
		CF_ACCESS_TEAM_DOMAIN: "alethia.cloudflareaccess.com",
		CF_ACCESS_AUD: "aud-tag",
		PLATFORM_ADMIN_EMAILS: ` ${ADMIN.toUpperCase()} `,
		SUPPORT_STAFF_EMAILS: `${SUPPORT}, other@alethialabs.io`,
		// Present on purpose: the request path's development stand-in must never apply here.
		SUPPORT_ADMIN_DEV_EMAIL: ADMIN,
	};
}

/** Dependencies whose verifier answers `email` and whose user table holds every address. */
function deps(email: string | null, over: Partial<OperatorIdentityDeps> = {}): Partial<OperatorIdentityDeps> {
	return {
		env: env(),
		verify: vi.fn(async () => email),
		findUser: async () => ({ id: OPERATOR.userId }),
		...over,
	};
}

describe("resolveOperator", () => {
	it("names the verified admin for an act, with their console account", async () => {
		const d = deps(ADMIN);
		expect(await resolveOperator("act", d)).toEqual({ ok: true, operator: OPERATOR });
		expect(d.verify).toHaveBeenCalledWith("a.b.c", {
			issuer: "https://alethia.cloudflareaccess.com",
			audience: "aud-tag",
		});
	});

	it("refuses without a token, even with the development stand-in set, and verifies nothing", async () => {
		const d = deps(ADMIN, { env: { ...env(), [OPERATOR_TOKEN_ENV]: "  " } });
		const out = await resolveOperator("act", d);
		expect(out).toMatchObject({ ok: false });
		if (!out.ok) expect(out.detail).toContain(OPERATOR_TOKEN_ENV);
		expect(d.verify).not.toHaveBeenCalled();
	});

	it("refuses when the staff app's Access application is not configured", async () => {
		const out = await resolveOperator("act", deps(ADMIN, { env: { ...env(), CF_ACCESS_AUD: undefined } }));
		expect(out).toMatchObject({ ok: false });
		if (!out.ok) expect(out.detail).toContain("CF_ACCESS_AUD");
	});

	it("refuses a token that does not verify", async () => {
		const out = await resolveOperator("read", deps(null));
		expect(out).toMatchObject({ ok: false });
		if (!out.ok) expect(out.detail).toContain("did not verify");
	});

	it("an act needs PLATFORM_ADMIN_EMAILS; a read admits support staff too", async () => {
		const act = await resolveOperator("act", deps(SUPPORT));
		expect(act).toMatchObject({ ok: false });
		if (!act.ok) expect(act.detail).toContain("is not a platform operator");
		expect(await resolveOperator("read", deps(SUPPORT))).toEqual({
			ok: true,
			operator: { email: SUPPORT, userId: OPERATOR.userId },
		});
		expect(await resolveOperator("read", deps("stranger@example.com"))).toMatchObject({ ok: false });
	});

	it("refuses a verified, allowlisted email with no console account, or an unreadable one", async () => {
		expect(await resolveOperator("act", deps(ADMIN, { findUser: async () => null }))).toMatchObject({ ok: false });
		const broken = await resolveOperator(
			"act",
			deps(ADMIN, { findUser: async () => Promise.reject(new Error("db down")) }),
		);
		expect(broken).toMatchObject({ ok: false });
		if (!broken.ok) expect(broken.detail).toContain("db down");
	});
});

describe("the record", () => {
	it("writes an attempt before the run and a result after it, naming the operator", async () => {
		const rows: OperatorAuditRow[] = [];
		const order: string[] = [];
		const out = await withOperatorRecord(
			OPERATOR,
			{ action: "export_facturi", orgId: null, reason: "factura:export --month=2027-01" },
			async () => {
				order.push(`run after ${rows.length} row(s)`);
				return { value: 7, ok: true, detail: "exit 0" };
			},
			async (row) => {
				rows.push(row);
			},
		);
		expect(out).toBe(7);
		expect(order).toEqual(["run after 1 row(s)"]);
		expect(rows.map((r) => [r.phase, r.outcome ?? null, r.actorEmail, r.action, r.reason])).toEqual([
			["attempt", null, ADMIN, "export_facturi", "factura:export --month=2027-01"],
			["result", "ok", ADMIN, "export_facturi", "factura:export --month=2027-01"],
		]);
		expect(rows[1].detail).toBe(
			`exit 0; operator ${ADMIN} (console account ${OPERATOR.userId}, verified Cloudflare Access token)`,
		);
	});

	it("records a crash as an error and rethrows it", async () => {
		const rows: OperatorAuditRow[] = [];
		await expect(
			withOperatorRecord(
				OPERATOR,
				{ action: "export_facturi", orgId: null, reason: "r" },
				async () => Promise.reject(new Error("stripe down")),
				async (row) => {
					rows.push(row);
				},
			),
		).rejects.toThrow("stripe down");
		expect(rows.at(-1)).toMatchObject({ phase: "result", outcome: "error" });
		expect(rows.at(-1)?.detail).toContain("stripe down");
	});

	it("the issued-document row carries the number the database looks for at commit", () => {
		expect(
			issuedDocumentRecord(OPERATOR, {
				number: "0000000042",
				kind: "credit_note",
				organizationId: null,
				manualKey: "cn:paddle:2027-01",
			}),
		).toMatchObject({
			actorEmail: ADMIN,
			action: "issue_manual_credit_note",
			phase: "result",
			outcome: "ok",
			input: { invoiceRef: "0000000042" },
			reason: "manual credit note under key cn:paddle:2027-01",
		});
	});
});

describe("runAsOperator (factura:export)", () => {
	it("without an operator: refuses, exit 1, and neither runs the script nor writes a row", async () => {
		const body = vi.fn(async () => 0);
		const write = vi.fn(async () => undefined);
		const err: string[] = [];
		const code = await runAsOperator(
			"read",
			{ action: "export_facturi", orgId: null, reason: "factura:export --month=2027-01" },
			body,
			{ resolve: async () => ({ ok: false, detail: "no operator identity" }), write, err: (l) => err.push(l) },
		);
		expect(code).toBe(1);
		expect(body).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
		expect(err).toEqual(["refused: no operator identity"]);
	});

	it("with one: records who ran it and how it ended", async () => {
		const rows: OperatorAuditRow[] = [];
		const resolve = vi.fn(
			async (): Promise<OperatorResolution> => ({ ok: true, operator: { email: SUPPORT, userId: OPERATOR.userId } }),
		);
		const code = await runAsOperator(
			"read",
			{ action: "export_facturi", orgId: null, reason: "factura:export --month=2027-01" },
			async () => 1,
			{
				resolve,
				write: async (row) => {
					rows.push(row);
				},
				err: () => undefined,
			},
		);
		expect(code).toBe(1);
		expect(resolve).toHaveBeenCalledWith("read");
		expect(rows.map((r) => [r.phase, r.outcome ?? null, r.actorEmail])).toEqual([
			["attempt", null, SUPPORT],
			["result", "error", SUPPORT],
		]);
	});
});
