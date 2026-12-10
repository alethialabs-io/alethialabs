// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inspector's read views over the e-shop records (#9136; Наредба Н-18, чл. 52с, ал. 3).
//
//   orders        the paid Stripe invoices; the order number is the Stripe invoice id (чл. 52о т. 3)
//   payments      each payment and refund: its transaction reference, method, amount and time (т. 4)
//   facturi       every фактура and credit note: number, dates, amounts, and the stored PDF's SHA-256
//   operator_log  the operator log (`platform_audit`)
//   pril38        the console's half of the month's Приложение № 38 audit file: audit-orders-M.json,
//                 exactly as `factura:export` writes it (lib/billing/nra/sales-documents.ts)
//
// Every view is a SELECT and nothing else; the one write a read causes is its read-log row, which the
// route records through lib/inspector/read-log.ts, not here. Each function takes the database it reads
// so a test can prove that: it hands in a database that records every call.
//
// PERIODS are Sofia calendar days (the supplier keeps its books in Sofia), `from` and `to` both
// inclusive, at most a year apart. A timestamp column is compared with the Sofia midnights in SQL, so
// the daylight-saving boundary is Postgres's to get right; a date column is compared with the days.
//
// PAGING is the console list standard's keyset cursor (lib/queries/keyset.ts): newest first, the id
// breaking ties, no count. The Прил. 38 view is one file per month and is not paged.

import { and, asc, desc, eq, gte, isNotNull, lt, lte, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { minorToDecimal, monthWindow, sha256Hex } from "@/lib/billing/factura/export";
import { auditOrdersFromFacturi, auditOrdersJson } from "@/lib/billing/nra/sales-documents";
import type { Db } from "@/lib/db";
import { factura, invoice, platformAudit } from "@/lib/db/schema";
import {
	KEYSET_DEFAULT_LIMIT,
	KEYSET_MAX_LIMIT,
	type KeysetIdKind,
	type KeysetPosition,
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetPageInput,
	keysetSortKey,
} from "@/lib/queries/keyset";

/** The longest period one read may ask for, in days. */
export const INSPECTOR_PERIOD_MAX_DAYS = 366;

const DAY_MS = 86_400_000;

/** A real calendar day, YYYY-MM-DD. */
const day = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "a day is YYYY-MM-DD")
	.refine((d) => {
		const t = new Date(`${d}T00:00:00.000Z`);
		return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
	}, "not a calendar day");

/** The query of a paged, period-filtered view of rows whose id is of `kind`. */
export function periodQuerySchema(kind: KeysetIdKind) {
	const paging = keysetPageInput(kind);
	return z
		.object({
			from: day,
			to: day,
			cursor: paging.cursor,
			limit: z.coerce.number().int().min(1).max(KEYSET_MAX_LIMIT).default(KEYSET_DEFAULT_LIMIT),
		})
		.strict()
		.refine((q) => q.from <= q.to, { message: "from is on or before to", path: ["to"] })
		.refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / DAY_MS < INSPECTOR_PERIOD_MAX_DAYS, {
			message: `a period is at most ${INSPECTOR_PERIOD_MAX_DAYS} days`,
			path: ["to"],
		});
}

/** A period query as the schema delivers it. */
export interface PeriodQuery {
	from: string;
	to: string;
	cursor?: KeysetPosition;
	limit: number;
}

/** The Прил. 38 view's query: one month. */
export const monthQuerySchema = z
	.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month is YYYY-MM") })
	.strict();

/** The search parameters of `url` as a plain object, for a query schema. */
export function searchParamsOf(url: string): { [key: string]: string } {
	return Object.fromEntries(new URL(url).searchParams.entries());
}

/** A paged view's answer: the console list standard's page, without facets (a view has no filters but the period). */
export interface ViewPage<Row> {
	rows: Row[];
	nextCursor: string | null;
}

/** `column` (a timestamptz) falls within the Sofia days `from`..`to`, both inclusive. */
function withinSofiaDays(column: PgColumn, from: string, to: string): SQL {
	return sql`${column} >= ((${from}::date)::timestamp at time zone 'Europe/Sofia') and ${column} < (((${to}::date) + 1)::timestamp at time zone 'Europe/Sofia')`;
}

/** An instant as ISO, or null. */
function iso(d: Date | null): string | null {
	return d ? d.toISOString() : null;
}

// ── orders ──────────────────────────────────────────────────────────────────────────────────────

/** One order: a paid Stripe invoice. */
export interface OrderRow {
	/** The order number (чл. 52о т. 3): the Stripe invoice id. */
	orderNumber: string;
	/** Stripe's printed invoice number. */
	stripeInvoiceNumber: string | null;
	status: string;
	paidAt: string | null;
	amountMinor: number;
	currency: string;
	amount: string;
	amountEurMinor: number | null;
	customerCountry: string | null;
	/** Where the фактура for the order stands (`pending` / `issued` / `failed`), or null. */
	facturaStatus: string | null;
	organizationId: string;
}

/** The orders paid in the period, newest first. */
export async function readOrders(db: Db, q: PeriodQuery): Promise<ViewPage<OrderRow>> {
	const sortKey = keysetSortKey(invoice.paidAt);
	const rows = await db
		.select()
		.from(invoice)
		.where(and(isNotNull(invoice.paidAt), withinSofiaDays(invoice.paidAt, q.from, q.to), keysetAfter(sortKey, invoice.id, q.cursor)))
		.orderBy(...keysetOrderBy(sortKey, invoice.id))
		.limit(keysetFetchLimit(q.limit));
	const page = keysetPage(rows, q.limit, (r) => ({ at: r.paidAt ?? r.createdAt, id: r.id }));
	return {
		nextCursor: page.nextCursor,
		rows: page.rows.map((r) => ({
			orderNumber: r.stripeInvoiceId,
			stripeInvoiceNumber: r.number,
			status: r.status,
			paidAt: iso(r.paidAt),
			amountMinor: r.amountTotal,
			currency: r.currency,
			amount: minorToDecimal(r.amountTotal, r.currency),
			amountEurMinor: r.amountEurMinor,
			customerCountry: r.customerCountry,
			facturaStatus: r.facturaStatus,
			organizationId: r.organizationId,
		})),
	};
}

// ── payments ────────────────────────────────────────────────────────────────────────────────────

/** One payment (a фактура's PaymentIntent) or refund (a credit note's Stripe refund). */
export interface PaymentRow {
	kind: "payment" | "refund";
	/** т. 4: the Stripe PaymentIntent id of a payment, the Stripe refund id of a refund. */
	transactionReference: string;
	/** The Stripe payment method type (`card`). */
	paymentMethod: string | null;
	orderNumber: string | null;
	amountMinor: number;
	currency: string;
	amount: string;
	/** The moment of payment in Sofia as printed on the фактура (YYYY-MM-DD HH:MM:SS), or its chargeable date. */
	paidAt: string;
	/** The фактура or credit note that records it. */
	documentNumber: string;
}

/** The payments and refunds whose chargeable date falls in the period, newest recorded first. */
export async function readPayments(db: Db, q: PeriodQuery): Promise<ViewPage<PaymentRow>> {
	const sortKey = keysetSortKey(factura.createdAt);
	const rows = await db
		.select()
		.from(factura)
		.where(
			and(
				isNotNull(factura.transactionReference),
				gte(factura.chargeableDate, q.from),
				lte(factura.chargeableDate, q.to),
				keysetAfter(sortKey, factura.id, q.cursor),
			),
		)
		.orderBy(...keysetOrderBy(sortKey, factura.id))
		.limit(keysetFetchLimit(q.limit));
	const page = keysetPage(rows, q.limit, (r) => ({ at: r.createdAt, id: r.id }));
	return {
		nextCursor: page.nextCursor,
		rows: page.rows.map((r) => {
			const paidOn = r.snapshot.eshop?.paidOn;
			return {
				kind: r.kind === "credit_note" ? "refund" : "payment",
				transactionReference: r.transactionReference ?? "",
				paymentMethod: r.paymentMethod,
				orderNumber: r.orderNumber,
				amountMinor: r.snapshot.totalMinor,
				currency: r.snapshot.currency,
				amount: minorToDecimal(r.snapshot.totalMinor, r.snapshot.currency),
				paidAt: paidOn ? `${paidOn.date} ${paidOn.time}` : r.chargeableDate,
				documentNumber: r.number,
			};
		}),
	};
}

// ── фактури and credit notes ────────────────────────────────────────────────────────────────────

/** One фактура or credit note. */
export interface FacturaRow {
	number: string;
	kind: "invoice" | "credit_note";
	source: string;
	issueDate: string;
	chargeableDate: string;
	currency: string;
	taxBaseMinor: number;
	vatMinor: number;
	totalMinor: number;
	total: string;
	/** For a credit note: the фактура it corrects. */
	correctsNumber: string | null;
	orderNumber: string | null;
	recipientName: string;
	/** Whether the PDF is stored; fetch it from the PDF route by number. */
	hasPdf: boolean;
	/** The SHA-256 of the stored PDF, lower-case hex. */
	pdfSha256: string | null;
}

/** The фактури and credit notes issued in the period, newest recorded first. */
export async function readFacturi(db: Db, q: PeriodQuery): Promise<ViewPage<FacturaRow>> {
	const sortKey = keysetSortKey(factura.createdAt);
	const rows = await db
		.select()
		.from(factura)
		.where(and(gte(factura.issueDate, q.from), lte(factura.issueDate, q.to), keysetAfter(sortKey, factura.id, q.cursor)))
		.orderBy(...keysetOrderBy(sortKey, factura.id))
		.limit(keysetFetchLimit(q.limit));
	const page = keysetPage(rows, q.limit, (r) => ({ at: r.createdAt, id: r.id }));
	return {
		nextCursor: page.nextCursor,
		rows: page.rows.map((r) => ({
			number: r.number,
			kind: r.kind,
			source: r.source,
			issueDate: r.issueDate,
			chargeableDate: r.chargeableDate,
			currency: r.snapshot.currency,
			taxBaseMinor: r.snapshot.taxBaseMinor,
			vatMinor: r.snapshot.vatMinor,
			totalMinor: r.snapshot.totalMinor,
			total: minorToDecimal(r.snapshot.totalMinor, r.snapshot.currency),
			correctsNumber: r.snapshot.original?.number ?? null,
			orderNumber: r.orderNumber,
			recipientName: r.snapshot.recipient.name,
			hasPdf: r.pdfKey !== null,
			pdfSha256: r.pdfSha256,
		})),
	};
}

/** The stored PDF of document `number`: its storage key and recorded hash, or null when there is none. */
export async function readFacturaPdfRef(db: Db, number: string): Promise<{ pdfKey: string; pdfSha256: string | null } | null> {
	const [row] = await db
		.select({ pdfKey: factura.pdfKey, pdfSha256: factura.pdfSha256 })
		.from(factura)
		.where(eq(factura.number, number))
		.limit(1);
	return row?.pdfKey ? { pdfKey: row.pdfKey, pdfSha256: row.pdfSha256 } : null;
}

/** What checking a stored PDF against its recorded hash found. */
export type PdfCheck = { ok: true; sha256: string } | { ok: false; recorded: string | null; actual: string };

/** Checks `bytes` against the hash recorded at issue. A PDF whose hash was never recorded does not pass. */
export function checkPdf(bytes: Uint8Array, recorded: string | null): PdfCheck {
	const actual = sha256Hex(bytes);
	return recorded !== null && recorded === actual ? { ok: true, sha256: actual } : { ok: false, recorded, actual };
}

// ── the operator log ────────────────────────────────────────────────────────────────────────────

/** One operator-log row. */
export interface OperatorLogRow {
	id: number;
	at: string;
	actorEmail: string;
	action: string;
	phase: string;
	outcome: string | null;
	targetOrgId: string | null;
	reason: string;
	detail: string | null;
	input: unknown;
}

/** The operator log of the period, newest first. */
export async function readOperatorLog(db: Db, q: PeriodQuery): Promise<ViewPage<OperatorLogRow>> {
	const sortKey = keysetSortKey(platformAudit.createdAt);
	const rows = await db
		.select()
		.from(platformAudit)
		.where(and(withinSofiaDays(platformAudit.createdAt, q.from, q.to), keysetAfter(sortKey, platformAudit.id, q.cursor, "integer")))
		.orderBy(...keysetOrderBy(sortKey, platformAudit.id))
		.limit(keysetFetchLimit(q.limit));
	const page = keysetPage(rows, q.limit, (r) => ({ at: r.createdAt, id: r.id }));
	return {
		nextCursor: page.nextCursor,
		rows: page.rows.map((r) => ({
			id: r.id,
			at: r.createdAt.toISOString(),
			actorEmail: r.actorEmail,
			action: r.action,
			phase: r.phase,
			outcome: r.outcome,
			targetOrgId: r.targetOrgId,
			reason: r.reason,
			detail: r.detail,
			input: r.input,
		})),
	};
}

// ── Прил. 38 ────────────────────────────────────────────────────────────────────────────────────

/** The Прил. 38 view's answer: the month's audit-orders file, or why it cannot be built. */
export type Pril38View =
	| { ok: true; month: string; fileName: string; sha256: string; orders: number; file: unknown }
	| { ok: false; month: string; problems: string[] };

/**
 * The console's half of the month's Прил. 38 audit file: audit-orders-M.json, built from the month's
 * documents by the same function `factura:export` uses, so the two cannot disagree. The XML itself is
 * joined with the Stripe refund feed in the books (scripts/nra-audit.ts); this is its input.
 */
export async function readPril38(db: Db, month: string): Promise<Pril38View> {
	const window = monthWindow(month);
	const [previous] = await db
		.select({ number: factura.number })
		.from(factura)
		.where(lt(factura.issueDate, window.firstDay))
		.orderBy(desc(factura.number))
		.limit(1);
	const documents = await db
		.select()
		.from(factura)
		.where(and(gte(factura.issueDate, window.firstDay), lte(factura.issueDate, window.lastDay)))
		.orderBy(asc(factura.number));
	const built = auditOrdersFromFacturi(month, documents, previous?.number ?? null);
	if (!built.ok) return { ok: false, month, problems: built.problems };
	return {
		ok: true,
		month,
		fileName: `audit-orders-${month}.json`,
		sha256: sha256Hex(auditOrdersJson(built.value)),
		orders: built.value.documents.length,
		file: built.value,
	};
}
