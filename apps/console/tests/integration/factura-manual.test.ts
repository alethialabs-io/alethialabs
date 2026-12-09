// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the `manual` source of the фактура series (L6b).
//
//   1. Concurrent issues under the SAME operator key produce one document and advance the counter by
//      one: the losers hit `factura_manual_key`, their transactions roll back and return the number.
//   2. Manual and Stripe documents draw consecutive numbers from the one BG counter.
//   3. The `factura_source_link` CHECK: a manual row without its key, or a Stripe row without its
//      organization, cannot be inserted.
//   4. A NAMED OPERATOR (#9137): a manual row commits only with the platform_audit row naming its
//      operator, written in the same transaction; that row traces the document to one person and
//      cannot be changed.
//
// Rows are tagged with this run's organization id so teardown can remove them (with the triggers off,
// as factura-issue.test.ts does) and put the counter back.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { dbFacturaStore, issueInSeries, type ServiceTx } from "@/lib/billing/factura/issue";
import { issuedDocumentRecord } from "@/lib/billing/operator-identity";
import { getServiceDb } from "@/lib/db";
import { FACTURA_SERIES_BG, type Factura, type FacturaInsert, factura, facturaSeries, platformAudit } from "@/lib/db/schema";
import type { FacturaSnapshot } from "@/types/jsonb.types";
import { describeIfDb, refusalText } from "./db";

// Only Alethia's hosted instance issues фактури (issue.ts `issuesFacturi`), so this file runs as it.
beforeAll(() => {
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
});
afterAll(() => {
	vi.unstubAllEnvs();
});

describeIfDb("фактура series: the manual source", () => {
	const ORG = randomUUID();
	const RUN = randomUUID().slice(0, 8);
	let startNumber = 0;

	/** The BG counter now. */
	async function counter(): Promise<number> {
		const [row] = await getServiceDb()
			.select({ n: facturaSeries.lastNumber })
			.from(facturaSeries)
			.where(eq(facturaSeries.id, FACTURA_SERIES_BG));
		return row.n;
	}

	/** A minimal snapshot with `number`. */
	function snapshot(number: string): FacturaSnapshot {
		return {
			version: 1,
			documentName: "ФАКТУРА",
			number,
			issueDate: "2027-01-02",
			chargeableDate: "2026-12-31",
			supplier: { name: "S", addressLines: [], country: "BG", identifiers: [] },
			recipient: { name: "Paddle.com Market Ltd", addressLines: [], country: "GB", identifiers: [] },
			lines: [],
			currency: "EUR",
			taxBaseMinor: 1000,
			vatMinor: 0,
			totalMinor: 1000,
			noVatGround: "чл. 21, ал. 2 ЗДДС",
			eurEquivalent: null,
			original: null,
			stripeInvoiceNumber: null,
			source: "manual",
		};
	}

	/** A manual фактура under `key`. Tagged with ORG so teardown finds it. */
	const manual = (key: string) => (number: string): FacturaInsert => ({
		organizationId: ORG,
		source: "manual",
		manualKey: key,
		number,
		kind: "invoice",
		issueDate: "2027-01-02",
		chargeableDate: "2026-12-31",
		snapshot: snapshot(number),
	});

	/** This run's operator: a unique address, so teardown removes exactly its audit rows. */
	const OPERATOR = { email: `operator-${RUN}@alethialabs.test`, userId: randomUUID() };

	/** Records OPERATOR as the issuer of `row` in the issuing transaction, as manual.ts does. */
	const recordOperator = async (tx: ServiceTx, row: Factura) => {
		await tx.insert(platformAudit).values(issuedDocumentRecord(OPERATOR, row));
	};

	/** A manual фактура under `key`, issued by OPERATOR. */
	const issueManual = (key: string) => issueInSeries(manual(key), "manual", recordOperator);

	/** A Stripe фактура for invoice `id`. */
	const stripe = (id: string) => (number: string): FacturaInsert => ({
		organizationId: ORG,
		number,
		kind: "invoice",
		stripeInvoiceId: id,
		issueDate: "2027-01-02",
		chargeableDate: "2026-12-31",
		snapshot: snapshot(number),
	});

	beforeAll(async () => {
		startNumber = await counter();
	});

	afterAll(async () => {
		await getServiceDb().transaction(async (tx) => {
			await tx.execute(sql`set local session_replication_role = replica`);
			await tx.delete(factura).where(eq(factura.organizationId, ORG));
			await tx.delete(platformAudit).where(eq(platformAudit.actorEmail, OPERATOR.email));
			await tx.update(facturaSeries).set({ lastNumber: startNumber }).where(eq(facturaSeries.id, FACTURA_SERIES_BG));
		});
	});

	it("issues one document for concurrent issues under the same key, and spends one number", async () => {
		const before = await counter();
		const key = `paddle-market:${RUN}`;
		const results = await Promise.all(Array.from({ length: 4 }, () => issueManual(key)));
		expect(results.filter((r) => r !== null)).toHaveLength(1);
		expect(await counter()).toBe(before + 1);
		const rows = await getServiceDb().select({ number: factura.number }).from(factura).where(eq(factura.manualKey, key));
		expect(rows).toEqual([{ number: String(before + 1).padStart(10, "0") }]);
	});

	it("interleaves manual and Stripe documents in one gap-free series", async () => {
		const before = await counter();
		const a = await dbFacturaStore.issue(stripe(`in_${RUN}_a`));
		const b = await issueManual(`ent:${RUN}:b`);
		const c = await dbFacturaStore.issue(stripe(`in_${RUN}_c`));
		expect([a?.number, b?.number, c?.number]).toEqual(
			[1, 2, 3].map((i) => String(before + i).padStart(10, "0")),
		);
		expect([a?.source, b?.source, c?.source]).toEqual(["stripe", "manual", "stripe"]);
	});

	it("refuses a manual row without its key and a Stripe row without its organization", async () => {
		const before = await counter();
		await expect(
			issueInSeries((n) => ({ ...manual("unused")(n), manualKey: null }), "manual"),
		).rejects.toThrow();
		await expect(
			issueInSeries((n) => ({ ...stripe(`in_${RUN}_noorg`)(n), organizationId: null }), "stripe"),
		).rejects.toThrow();
		await expect(
			issueInSeries((n) => ({ ...manual(`k:${RUN}:x`)(n), stripeInvoiceId: `in_${RUN}_x` }), "manual"),
		).rejects.toThrow();
		expect(await counter()).toBe(before);
	});

	// ── 4. A named operator (#9137) ──────────────────────────────────────────────────────────────
	it("refuses to commit a manual фактура that no operator record names, and returns the number", async () => {
		const before = await counter();
		const text = await refusalText(() => issueInSeries(manual(`noop:${RUN}`), "manual"));
		expect(text).toMatch(/a manual document is issued by a named operator, and no platform_audit row names one/);
		expect(await counter()).toBe(before);
		const [row] = await getServiceDb().select({ id: factura.id }).from(factura).where(eq(factura.manualKey, `noop:${RUN}`));
		expect(row).toBeUndefined();
	});

	it("traces an issued manual фактура to its one operator, in a record nobody can change", async () => {
		const issued = await issueManual(`traced:${RUN}`);
		if (!issued) throw new Error("not issued");
		const trace = await getServiceDb()
			.select({ actor: platformAudit.actorEmail, action: platformAudit.action, outcome: platformAudit.outcome })
			.from(platformAudit)
			.where(and(eq(platformAudit.phase, "result"), sql`${platformAudit.input} ->> 'invoiceRef' = ${issued.number}`));
		expect(trace).toEqual([{ actor: OPERATOR.email, action: "issue_manual_factura", outcome: "ok" }]);

		expect(
			await refusalText(() =>
				getServiceDb()
					.update(platformAudit)
					.set({ actorEmail: "someone-else@alethialabs.test" })
					.where(eq(platformAudit.actorEmail, OPERATOR.email)),
			),
		).toMatch(/platform_audit is append-only: UPDATE/);
	});
});
