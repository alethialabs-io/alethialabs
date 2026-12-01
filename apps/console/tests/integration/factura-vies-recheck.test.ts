// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the SQL behind a reverse charge issued while VIES gave no answer
// (research stripe-direct-open-questions-2026-12.md §11). What a mocked db cannot show:
//
//   1. THE EARLIER CONFIRMATION — `lookupPriorVies` finds an earlier фактура whose own VIES answer
//      for the same number was `valid`, comparing the number as written (case, spaces) the same way,
//      and ignores one whose answer was not `valid`.
//   2. THE RE-CHECK QUEUE — `dbSweepStore.viesRecheckCandidates` returns the invoice of a фактура whose
//      evidence says `unavailable`, paid inside the window; `recordViesRecheck` keeps the answer once
//      (compare-and-set on `invoice.vies_recheck`), after which the invoice is no longer a candidate.
//
// The фактура rows take numbers from their OWN series row at a random high base, never from `BG`, and
// are removed in teardown with the triggers off (they are immutable by design).

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lookupPriorVies } from "@/lib/billing/factura/issue";
import { dbSweepStore } from "@/lib/billing/factura/sweeper";
import { getServiceDb } from "@/lib/db";
import { factura, type FacturaInsert, facturaSeries, invoice, organization } from "@/lib/db/schema";
import type { FacturaSnapshot, FacturaViesEvidence } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

describeIfDb("фактура: VIES unavailable at payment — earlier confirmation and re-check", () => {
	const ORG = randomUUID();
	const SERIES = `T-${randomUUID()}`;
	const BASE = 9_000_000_000 + Math.floor(Math.random() * 900_000_000);
	// A number no other test uses, so a parallel suite's rows cannot answer the lookup.
	const VAT = `DE9${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
	const issuedIds: string[] = [];
	const RECENT = new Date();

	/** A minimal snapshot; its content is not under test here. */
	function snapshot(number: string): FacturaSnapshot {
		return {
			version: 1,
			documentName: "ФАКТУРА",
			number,
			issueDate: "2027-01-15",
			chargeableDate: "2027-01-15",
			supplier: { name: "Supplier", addressLines: ["Sofia"], country: "BG", identifiers: [] },
			recipient: { name: "Recipient", addressLines: ["Berlin"], country: "DE", identifiers: [] },
			lines: [],
			currency: "EUR",
			taxBaseMinor: 1000,
			vatMinor: 0,
			totalMinor: 1000,
			noVatGround: "",
			eurEquivalent: null,
			original: null,
			stripeInvoiceNumber: null,
		};
	}

	/** VIES evidence for `VAT` with `verdict`. */
	function evidence(verdict: FacturaViesEvidence["verdict"], vatNumber = VAT): FacturaViesEvidence {
		return {
			country: "DE",
			vatNumber,
			verdict,
			checkedAt: verdict === "unavailable" ? null : "2027-01-02T10:00:00.000Z",
			requestIdentifier: verdict === "valid" ? "WAPI-IT" : null,
			name: null,
			reason: verdict === "unavailable" ? "MS_UNAVAILABLE" : null,
		};
	}

	/** Takes a number from the test series and inserts a фактура with `extra`; returns its number. */
	async function issue(extra: Partial<FacturaInsert>): Promise<string> {
		const out = await getServiceDb().transaction(async (tx) => {
			const [series] = await tx
				.update(facturaSeries)
				.set({ lastNumber: sql`${facturaSeries.lastNumber} + 1` })
				.where(eq(facturaSeries.id, SERIES))
				.returning({ lastNumber: facturaSeries.lastNumber });
			const number = String(series.lastNumber).padStart(10, "0");
			const [row] = await tx
				.insert(factura)
				.values({
					organizationId: ORG,
					number,
					kind: "invoice",
					stripeInvoiceId: `in_test_${randomUUID()}`,
					issueDate: "2027-01-15",
					chargeableDate: "2027-01-15",
					snapshot: snapshot(number),
					...extra,
				})
				.returning({ id: factura.id, number: factura.number });
			return row;
		});
		issuedIds.push(out.id);
		return out.number;
	}

	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(facturaSeries).values({ id: SERIES, lastNumber: BASE });
		await db.insert(organization).values({ id: ORG, name: `vies-${ORG.slice(0, 8)}` });
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.transaction(async (tx) => {
			await tx.execute(sql`set local session_replication_role = replica`);
			if (issuedIds.length) await tx.delete(factura).where(inArray(factura.id, issuedIds));
			await tx.delete(facturaSeries).where(eq(facturaSeries.id, SERIES));
		});
		await db.delete(invoice).where(eq(invoice.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
	});

	it("finds an earlier фактура of the same organization whose VIES answer was valid, and only a valid one", async () => {
		const noStripe = { customers: { listTaxIds: async () => ({ data: [] }) } };
		await issue({ viesEvidence: evidence("invalid") });
		expect(await lookupPriorVies(ORG, VAT, null, noStripe as never)).toBeNull();
		const confirmed = await issue({ viesEvidence: evidence("valid", `de ${VAT.slice(2)}`) });
		expect(await lookupPriorVies(ORG, VAT, null, noStripe as never)).toEqual({
			source: "factura",
			reference: confirmed,
			checkedAt: "2027-01-02T10:00:00.000Z",
			requestIdentifier: "WAPI-IT",
		});
		// Another organization's confirmation is never named on this one's row.
		expect(await lookupPriorVies(randomUUID(), VAT, null, noStripe as never)).toBeNull();
	});

	it("queues an unavailable-evidence фактура for the re-check, keeps the answer once, then drops it", async () => {
		const stripeInvoiceId = `in_test_${randomUUID()}`;
		const number = await issue({ stripeInvoiceId, viesEvidence: evidence("unavailable") });
		const [row] = await getServiceDb()
			.insert(invoice)
			.values({
				organizationId: ORG,
				stripeInvoiceId,
				status: "paid",
				amountTotal: 1000,
				currency: "eur",
				paidAt: RECENT,
				facturaStatus: "issued",
			})
			.returning({ id: invoice.id });
		const since = new Date(RECENT.getTime() - 5 * 24 * 60 * 60 * 1000);

		const mine = (await dbSweepStore.viesRecheckCandidates(since, 500)).filter((c) => c.invoiceRowId === row.id);
		expect(mine).toEqual([
			expect.objectContaining({ stripeInvoiceId, number, evidence: expect.objectContaining({ verdict: "unavailable", vatNumber: VAT }) }),
		]);
		// Outside the window it is not asked about.
		const later = new Date(RECENT.getTime() + 60_000);
		expect((await dbSweepStore.viesRecheckCandidates(later, 500)).some((c) => c.invoiceRowId === row.id)).toBe(false);

		expect(await dbSweepStore.recordViesRecheck(row.id, evidence("valid"))).toBe(true);
		expect(await dbSweepStore.recordViesRecheck(row.id, evidence("invalid"))).toBe(false);
		const [kept] = await getServiceDb().select({ v: invoice.viesRecheck }).from(invoice).where(eq(invoice.id, row.id));
		expect(kept?.v).toMatchObject({ verdict: "valid" });
		expect((await dbSweepStore.viesRecheckCandidates(since, 500)).some((c) => c.invoiceRowId === row.id)).toBe(false);
	});
});
