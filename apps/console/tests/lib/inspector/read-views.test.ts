// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The inspector's read views (#9136), through their real routes:
//
//   - each view route exports GET and nothing else (read from the source of every route under
//     inspector/, so a view added later is checked too);
//   - each view only SELECTs: the database is a recorder that answers every query and notes every
//     method called on it, and an insert, update, delete, execute or transaction fails the test;
//   - each view returns the records of the period it is asked for;
//   - each read writes exactly one read-log row naming the grant, the view and the period, and a read
//     whose row cannot be written is not answered;
//   - after the grant's expiry, or after its revocation, every read is refused — against a FIXED
//     clock (vi.setSystemTime), so the instants are the test's, not the machine's.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = new Date("2027-01-10T09:00:00.000Z");
const EXPIRY = new Date("2027-01-24T09:00:00.000Z");
const GRANT_ID = "11111111-1111-4111-8111-111111111111";

/** What the mocked database, grants and storage answer, set per test. */
interface MockState {
	rows: unknown[];
	calls: string[];
	grants: { id: string; email: string; expiresAt: Date; revokedAt: Date | null }[];
	pdf: Uint8Array | null;
}

const state = vi.hoisted((): MockState => ({ rows: [], calls: [], grants: [], pdf: null }));

/** A database that answers every query with `state.rows` and records every method called on it. */
function recorder(): unknown {
	return new Proxy(function chain() {}, {
		get(_target, prop) {
			if (prop === "then") return (resolve: (rows: unknown[]) => void) => resolve(state.rows);
			return () => {
				state.calls.push(String(prop));
				return recorder();
			};
		},
	});
}

vi.mock("@/lib/db", () => ({ getServiceDb: () => recorder() }));
vi.mock("@/lib/auth/staff-access", () => ({ verifiedStaffEmail: vi.fn(async () => "maria.ivanova@nra.example") }));
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	grantsForEmail: vi.fn(async () => state.grants),
	hasEverHeldGrant: vi.fn(async () => true),
}));
vi.mock("@/lib/inspector/read-log", () => ({ appendInspectorRead: vi.fn(async () => undefined) }));
vi.mock("@/lib/storage", () => ({ storage: { get: vi.fn(async () => state.pdf) } }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { GET as facturaPdf } from "@/app/api/internal/platform/inspector/facturi/[number]/pdf/route";
import { GET as facturi } from "@/app/api/internal/platform/inspector/facturi/route";
import { GET as operatorLog } from "@/app/api/internal/platform/inspector/operator-log/route";
import { GET as orders } from "@/app/api/internal/platform/inspector/orders/route";
import { GET as payments } from "@/app/api/internal/platform/inspector/payments/route";
import { GET as pril38 } from "@/app/api/internal/platform/inspector/pril38/route";
import { INSPECTOR_GRANT_INACTIVE } from "@/lib/inspector/guard";
import { appendInspectorRead } from "@/lib/inspector/read-log";
import { INSPECTOR_PERIOD_MAX_DAYS } from "@/lib/inspector/views";

const WRITES = ["insert", "update", "delete", "execute", "transaction", "refreshMaterializedView"];

const originalSecret = process.env.PLATFORM_PROVISION_SECRET;
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = "s3cret";
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	state.rows = [];
	state.calls = [];
	state.pdf = null;
	state.grants = [{ id: GRANT_ID, email: "maria.ivanova@nra.example", expiresAt: EXPIRY, revokedAt: null }];
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = originalSecret;
	vi.useRealTimers();
	vi.clearAllMocks();
});

/** A GET of the inspector view at `path` (with its query) from the staff app. */
function call(path: string): Request {
	return new Request(`http://localhost/api/internal/platform/inspector/${path}`, {
		headers: { authorization: "Bearer s3cret" },
	});
}

const PERIOD = "from=2027-01-01&to=2027-01-31";
const pdfParams = (number: string) => ({ params: Promise.resolve({ number }) });

/** The five views and the PDF read, each as a function of the request it serves. */
const VIEWS = [
	{ view: "orders", run: () => orders(call(`orders?${PERIOD}`)) },
	{ view: "payments", run: () => payments(call(`payments?${PERIOD}`)) },
	{ view: "facturi", run: () => facturi(call(`facturi?${PERIOD}`)) },
	{ view: "operator_log", run: () => operatorLog(call(`operator-log?${PERIOD}`)) },
	{ view: "pril38", run: () => pril38(call("pril38?month=2027-01")) },
	{ view: "factura_pdf", run: () => facturaPdf(call("facturi/0000000001/pdf"), pdfParams("0000000001")) },
] as const;

describe("the view routes are read-only by declaration", () => {
	const root = resolve(__dirname, "../../../app/api/internal/platform/inspector");

	/** Every route.ts under `dir`. */
	function routeFiles(dir: string): string[] {
		return readdirSync(dir).flatMap((name) => {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) return routeFiles(path);
			return name === "route.ts" ? [path] : [];
		});
	}

	const views = routeFiles(root).filter((f) => !relative(root, f).startsWith("grants"));

	it("finds the five views and the PDF read", () => {
		expect(views).toHaveLength(6);
	});

	it.each(views.map((f) => [relative(root, f), f]))("%s exports GET and no other method", (_rel, file) => {
		const source = readFileSync(file, "utf8");
		const methods = [...source.matchAll(/export\s+(?:async\s+function|const|function)\s+([A-Z]+)\b/g)].map((m) => m[1]);
		expect(methods).toEqual(["GET"]);
		expect(source).not.toMatch(/export\s*\{/);
	});
});

describe("each view only reads, and records the read", () => {
	it.each(VIEWS.map((v) => [v.view, v]))("%s issues no write and appends one read-log row", async (view, v) => {
		const res = await v.run();
		expect([200, 404, 422]).toContain(res.status);
		expect(state.calls).toContain("select");
		for (const write of WRITES) expect(state.calls).not.toContain(write);
		expect(appendInspectorRead).toHaveBeenCalledTimes(1);
		expect(vi.mocked(appendInspectorRead).mock.calls[0]?.[0]).toMatchObject({
			grantId: GRANT_ID,
			inspectorEmail: "maria.ivanova@nra.example",
			view,
		});
	});

	it("records the period a view was asked for", async () => {
		await orders(call(`orders?${PERIOD}`));
		expect(vi.mocked(appendInspectorRead).mock.calls[0]?.[0]).toMatchObject({ periodFrom: "2027-01-01", periodTo: "2027-01-31", rowCount: 0 });
	});

	it("does not answer a read whose log row cannot be written", async () => {
		state.rows = [invoiceRow()];
		vi.mocked(appendInspectorRead).mockRejectedValueOnce(new Error("insert failed"));
		const res = await orders(call(`orders?${PERIOD}`));
		expect(res.status).toBe(503);
		expect(JSON.stringify(await res.json())).not.toContain("in_1QOrder");
	});
});

describe("expiry and revocation (fixed clock)", () => {
	it.each(VIEWS.map((v) => [v.view, v]))("%s is answered before the expiry and refused at it", async (_view, v) => {
		expect((await v.run()).status).not.toBe(403);
		vi.setSystemTime(EXPIRY);
		state.calls = [];
		vi.mocked(appendInspectorRead).mockClear();
		const res = await v.run();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: INSPECTOR_GRANT_INACTIVE });
		expect(state.calls).toEqual([]);
		expect(appendInspectorRead).not.toHaveBeenCalled();
	});

	it.each(VIEWS.map((v) => [v.view, v]))("%s is refused from the revocation on, before the expiry", async (_view, v) => {
		const revokedAt = new Date("2027-01-12T00:00:00.000Z");
		state.grants = [{ id: GRANT_ID, email: "maria.ivanova@nra.example", expiresAt: EXPIRY, revokedAt }];
		vi.setSystemTime(new Date(revokedAt.getTime() - 1));
		expect((await v.run()).status).not.toBe(403);
		vi.setSystemTime(revokedAt);
		const res = await v.run();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: INSPECTOR_GRANT_INACTIVE });
	});

	it("refuses a person who never held a grant", async () => {
		state.grants = [];
		expect((await orders(call(`orders?${PERIOD}`))).status).toBe(403);
	});

	it("refuses a caller without the staff app's bearer before anything else", async () => {
		const res = await orders(new Request(`http://localhost/api/internal/platform/inspector/orders?${PERIOD}`));
		expect(res.status).toBe(401);
		expect(state.calls).toEqual([]);
	});
});

describe("the records of a period", () => {
	it("orders: the order number is the Stripe invoice id", async () => {
		state.rows = [invoiceRow()];
		const res = await orders(call(`orders?${PERIOD}`));
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({ from: "2027-01-01", to: "2027-01-31", nextCursor: null });
		expect(body.rows).toEqual([
			expect.objectContaining({ orderNumber: "in_1QOrder", amountMinor: 2400, amount: "24.00", currency: "EUR", paidAt: "2027-01-05T10:00:00.000Z" }),
		]);
	});

	it("payments: the transaction reference, method, amount and time", async () => {
		state.rows = [facturaRow()];
		const body = await (await payments(call(`payments?${PERIOD}`))).json();
		expect(body.rows).toEqual([
			{
				kind: "payment",
				transactionReference: "pi_3QPayment",
				paymentMethod: "card",
				orderNumber: "in_1QOrder",
				amountMinor: 2400,
				currency: "EUR",
				amount: "24.00",
				paidAt: "2027-01-05 12:00:00",
				documentNumber: "0000000001",
			},
		]);
	});

	it("facturi: number, dates, amounts and the PDF's SHA-256", async () => {
		state.rows = [facturaRow()];
		const body = await (await facturi(call(`facturi?${PERIOD}`))).json();
		expect(body.rows).toEqual([
			expect.objectContaining({
				number: "0000000001",
				kind: "invoice",
				issueDate: "2027-01-05",
				chargeableDate: "2027-01-05",
				taxBaseMinor: 2000,
				vatMinor: 400,
				totalMinor: 2400,
				hasPdf: true,
				pdfSha256: "ab".repeat(32),
			}),
		]);
	});

	it("operator log: the platform_audit rows", async () => {
		state.rows = [
			{ id: 7, createdAt: new Date("2027-01-06T08:00:00.000Z"), actorEmail: "dana@alethialabs.io", action: "grant_inspector", phase: "result", outcome: "ok", targetOrgId: null, reason: "НАП ref. 1", detail: "d", input: null },
		];
		const body = await (await operatorLog(call(`operator-log?${PERIOD}`))).json();
		expect(body.rows).toEqual([expect.objectContaining({ id: 7, action: "grant_inspector", at: "2027-01-06T08:00:00.000Z" })]);
	});

	it("pages by the keyset cursor: a full page names the next one", async () => {
		state.rows = [invoiceRow("aaaaaaaa-0000-4000-8000-000000000002"), invoiceRow("aaaaaaaa-0000-4000-8000-000000000001")];
		const body = await (await orders(call(`orders?${PERIOD}&limit=1`))).json();
		expect(body.rows).toHaveLength(1);
		expect(typeof body.nextCursor).toBe("string");
	});

	it("the PDF: served with the SHA-256 recorded at issue, refused when the bytes differ", async () => {
		const bytes = new TextEncoder().encode("%PDF-1.7 the issued document");
		const sha = createHash("sha256").update(bytes).digest("hex");
		state.pdf = bytes;
		state.rows = [{ pdfKey: "manual/0000000001.pdf", pdfSha256: sha }];
		const ok = await facturaPdf(call("facturi/0000000001/pdf"), pdfParams("0000000001"));
		expect(ok.status).toBe(200);
		expect(ok.headers.get("x-content-sha256")).toBe(sha);
		expect(ok.headers.get("content-type")).toBe("application/pdf");

		state.rows = [{ pdfKey: "manual/0000000001.pdf", pdfSha256: "00".repeat(32) }];
		expect((await facturaPdf(call("facturi/0000000001/pdf"), pdfParams("0000000001"))).status).toBe(409);
	});
});

describe("the query", () => {
	it.each([
		["no period", "orders"],
		["a day that does not exist", "orders?from=2027-02-30&to=2027-03-01"],
		["to before from", "orders?from=2027-02-01&to=2027-01-01"],
		[`more than ${INSPECTOR_PERIOD_MAX_DAYS} days`, "orders?from=2025-01-01&to=2027-01-01"],
		["a malformed cursor", `orders?${PERIOD}&cursor=nope`],
		["a limit above the maximum", `orders?${PERIOD}&limit=1000`],
		["an unknown parameter", `orders?${PERIOD}&orgId=x`],
	])("refuses %s with a 400 and records nothing", async (_what, path) => {
		const res = await orders(call(path));
		expect(res.status).toBe(400);
		expect(appendInspectorRead).not.toHaveBeenCalled();
	});

	it("refuses a document number that is not ten digits", async () => {
		expect((await facturaPdf(call("facturi/1/pdf"), pdfParams("1"))).status).toBe(400);
	});

	it("refuses a month that is not YYYY-MM", async () => {
		expect((await pril38(call("pril38?month=2027-13"))).status).toBe(400);
	});
});

/** An `invoice` row as the orders view reads it. */
function invoiceRow(id = "aaaaaaaa-0000-4000-8000-000000000001") {
	return {
		id,
		organizationId: "22222222-2222-4222-8222-222222222222",
		stripeInvoiceId: "in_1QOrder",
		number: "OQDLWV3B-0031",
		status: "paid",
		amountTotal: 2400,
		currency: "EUR",
		amountEurMinor: 2400,
		customerCountry: "BG",
		facturaStatus: "issued",
		paidAt: new Date("2027-01-05T10:00:00.000Z"),
		createdAt: new Date("2027-01-05T10:00:01.000Z"),
	};
}

/** A `factura` row as the payments and фактури views read it. */
function facturaRow() {
	return {
		id: "bbbbbbbb-0000-4000-8000-000000000001",
		number: "0000000001",
		kind: "invoice",
		source: "stripe",
		issueDate: "2027-01-05",
		chargeableDate: "2027-01-05",
		orderNumber: "in_1QOrder",
		transactionReference: "pi_3QPayment",
		paymentMethod: "card",
		pdfKey: "org/in_1QOrder.pdf",
		pdfSha256: "ab".repeat(32),
		createdAt: new Date("2027-01-05T10:00:02.000Z"),
		snapshot: {
			currency: "EUR",
			taxBaseMinor: 2000,
			vatMinor: 400,
			totalMinor: 2400,
			original: null,
			recipient: { name: "Клиент ООД" },
			eshop: { paidOn: { date: "2027-01-05", time: "12:00:00" } },
		},
	};
}
