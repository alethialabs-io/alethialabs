// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Credit notes through the shadow experiment (design 2026-12-03 §3.4, §3.5, exit criterion R1). The
// CONTROL is the real in-tree credit-note issuer (factura/credit-note.ts `requestCreditNote`) over an
// in-memory database: it issues фактура 0000000001's credit notes for three partial refunds, in order.
// The CANDIDATE is the same real issuer as the hosted package runs it: bound to the ONE dispatching
// shadow core, reading the refunded invoice through the read-only Stripe client, and taking its store,
// storage and clock from the core. Only the PDF renderer is a stand-in (deterministic bytes from the
// snapshot), so a credit note's PDF hash still moves with every printed field.
//
// What these prove: a credit note reproduced from the passed-in state MATCHES with no ignore list;
// its "already credited" state is the one before it was issued, handed in rather than re-read (the
// third credit note exists by the time the second is replayed, and would otherwise make it an
// over-credit); one changed field and one flipped PDF byte are each a mismatch named by hashes only;
// a write is refused; and replay enumerates both kinds and counts each.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/storage", () => ({ storage: { put: vi.fn(), get: vi.fn() } }));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));
vi.mock("@/lib/billing/shadow/deps", () => ({ productionShadowDeps: vi.fn() }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: vi.fn() }));

import type { InvoiceDocumentPort, RefundSource } from "@alethia/billing-api";
import {
	type CreditNoteDeps,
	type CreditNoteStore,
	type RefundSource as CreditNoteRefund,
	requestCreditNote,
} from "@/lib/billing/factura/credit-note";
import type { OperatorAlert } from "@/lib/billing/operator-alert";
import {
	runCreditNoteShadowExperiment,
	runCreditNoteShadowExperiments,
	type ShadowExperimentDeps,
} from "@/lib/billing/shadow/experiment";
import { type CreditNoteState, dispatchingShadowCore, sha256Hex } from "@/lib/billing/shadow/recording-core";
import { type ReplayDeps, type ReplayRefund, replayShadow, shadowSelfTest } from "@/lib/billing/shadow/replay";
import type { Factura, FacturaInsert } from "@/lib/db/schema";
import type { ConsoleHostedCore } from "@/lib/hosted";
import type { FacturaSnapshot } from "@/types/jsonb.types";
import { fakePackage, INVOICE, LIVE, LIVE_PDF, member, PDF_KEY } from "./fixtures";

beforeEach(() => {
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

/** The deterministic stand-in renderer: the PDF is a function of every printed field. */
async function render(snapshot: FacturaSnapshot): Promise<Uint8Array> {
	return new TextEncoder().encode(`%PDF-${sha256Hex(JSON.stringify(snapshot))}`);
}

/** 2027-01-20 10:00 UTC + `hours`: when refund `n` was made. */
function refundedAt(hours: number): number {
	return Date.UTC(2027, 0, 20, 10 + hours, 0, 0) / 1000;
}

/** A Stripe refund as `refunds.retrieve` and the refund event give it. */
interface StripeRefund extends CreditNoteRefund, ReplayRefund {
	payment_intent: string;
}

/** Three partial refunds of фактура 0000000001 (5500 in all): 2000, 1500 and 2000. */
const REFUNDS: StripeRefund[] = [
	{ id: "re_1", object: "refund", amount: 2000, currency: "usd", created: refundedAt(0), status: "succeeded", charge: "ch_1", payment_intent: "pi_1" },
	{ id: "re_2", object: "refund", amount: 1500, currency: "usd", created: refundedAt(1), status: "succeeded", charge: "ch_1", payment_intent: "pi_1" },
	{ id: "re_3", object: "refund", amount: 2000, currency: "usd", created: refundedAt(2), status: "succeeded", charge: "ch_1", payment_intent: "pi_1" },
];

/** The refund-event source of one refund, as `charge.refund.updated` hands it to the port. */
function sourceOf(refund: StripeRefund): RefundSource {
	return { providerChargeId: "ch_1", providerRefundId: refund.id, raw: refund };
}

/** A row as the database would hold it, created at `createdAt`. */
function rowOf(id: string, insert: FacturaInsert, createdAt: Date): Factura {
	return {
		id,
		createdAt,
		organizationId: insert.organizationId ?? null,
		source: insert.source ?? "stripe",
		number: insert.number,
		kind: insert.kind,
		originalFacturaId: insert.originalFacturaId ?? null,
		stripeInvoiceId: insert.stripeInvoiceId ?? null,
		stripeRefundId: insert.stripeRefundId ?? null,
		issueDate: insert.issueDate,
		chargeableDate: insert.chargeableDate,
		snapshot: insert.snapshot,
		manualKey: insert.manualKey ?? null,
		orderNumber: insert.orderNumber ?? null,
		transactionReference: insert.transactionReference ?? null,
		paymentMethod: insert.paymentMethod ?? null,
		viesEvidence: insert.viesEvidence ?? null,
		pdfKey: null,
		pdfSha256: null,
	};
}

/** The control's database and object storage after it has credited all three refunds. */
interface Control {
	rows: Factura[];
	objects: Map<string, Uint8Array>;
	store: CreditNoteStore;
	/** How often the control store answered a credit query (the candidate must never reach it). */
	reads: { creditedMinor: number; findCreditNote: number };
}

/** Runs the real issuer as the control: фактура 0000000001 (the shared fixture), then its credit notes. */
async function control(): Promise<Control> {
	const rows: Factura[] = [{ ...LIVE }];
	const objects = new Map<string, Uint8Array>([[PDF_KEY, Uint8Array.from(LIVE_PDF)]]);
	const reads = { creditedMinor: 0, findCreditNote: 0 };
	let clock = new Date("2027-01-21T09:00:00Z");
	const store: CreditNoteStore = {
		findIssued: async (id) => rows.find((r) => r.stripeInvoiceId === id && r.kind === "invoice") ?? null,
		async findCreditNote(refundId) {
			reads.findCreditNote += 1;
			return rows.find((r) => r.stripeRefundId === refundId && r.kind === "credit_note") ?? null;
		},
		async creditedMinor(originalId) {
			reads.creditedMinor += 1;
			return rows
				.filter((r) => r.originalFacturaId === originalId && r.kind === "credit_note")
				.reduce((sum, r) => sum - r.snapshot.totalMinor, 0);
		},
		async issue(build) {
			const number = String(rows.length + 1).padStart(10, "0");
			const row = rowOf(`f${rows.length + 1}`, build(number), new Date(clock.getTime()));
			rows.push(row);
			return row;
		},
		async attachPdf(id, key, sha) {
			const row = rows.find((r) => r.id === id);
			if (!row || row.pdfKey) return false;
			Object.assign(row, { pdfKey: key, pdfSha256: sha });
			return true;
		},
	};
	const deps: Partial<CreditNoteDeps> = {
		store,
		pdfStorage: {
			put: async (_bucket, key, body) => void objects.set(key, Uint8Array.from(body)),
			get: async (_bucket, key) => objects.get(key) ?? null,
		},
		render,
		now: () => clock,
		deliver: async () => undefined,
	};
	for (const refund of REFUNDS) {
		const outcome = await requestCreditNote("in_test_1", refund, deps);
		if (!outcome.ok) throw new Error(`control did not issue: ${outcome.reason}`);
		clock = new Date(clock.getTime() + 60 * 60 * 1000);
	}
	// From here on, every read is someone else's: the candidate must make none of them.
	reads.creditedMinor = 0;
	reads.findCreditNote = 0;
	return { rows, objects, store, reads };
}

/** The credit note the control issued for `refundId`. */
function creditNoteOf(c: Control, refundId: string): Factura {
	const row = c.rows.find((r) => r.stripeRefundId === refundId);
	if (!row) throw new Error(`no credit note for ${refundId}`);
	return row;
}

/** The state before `live`: its original and the credit notes against it numbered before it. */
function stateBefore(c: Control, live: Factura): CreditNoteState {
	const original = c.rows.find((r) => r.id === live.originalFacturaId);
	if (!original) throw new Error("no original");
	const prior = c.rows.filter((r) => r.kind === "credit_note" && r.originalFacturaId === original.id && r.number < live.number);
	return { original, prior };
}

/** Narrows a refund source's raw object to the refund fields the credit-note issuer reads. */
function refundOf(raw: unknown): CreditNoteRefund & { payment_intent: string } {
	const r = (name: string): unknown => member(raw, name);
	const id = r("id");
	const amount = r("amount");
	const currency = r("currency");
	const created = r("created");
	const status = r("status");
	const pi = r("payment_intent");
	if (typeof id !== "string" || typeof amount !== "number" || typeof currency !== "string" || typeof created !== "number" || typeof pi !== "string") {
		throw new Error("not a refund");
	}
	return { id, amount, currency, created, status: status === "succeeded" ? "succeeded" : "pending", payment_intent: pi };
}

/** How the candidate departs from the real issuer. */
interface Departure {
	/** Changes the insert the candidate builds. */
	insert?: (insert: FacturaInsert) => FacturaInsert;
	/** Changes the PDF bytes it renders. */
	pdf?: (bytes: Uint8Array) => Uint8Array;
	/** Runs against the core after the credit note is issued. */
	extra?: (core: ConsoleHostedCore) => Promise<void>;
	/** Called each time the candidate's issuer emails a credit note. */
	delivered?: () => void;
}

/** The invoice a refund's PaymentIntent paid, read through the candidate's read-only Stripe client. */
async function invoiceOf(stripe: unknown, paymentIntent: string): Promise<string> {
	const list = member(member(stripe, "invoicePayments"), "list");
	if (typeof list !== "function") throw new Error("no invoicePayments.list");
	const page: unknown = await Reflect.apply(list, undefined, [{ payment: { type: "payment_intent", payment_intent: paymentIntent }, limit: 1 }]);
	const data = member(page, "data");
	const first: unknown = Array.isArray(data) ? data[0] : undefined;
	const invoice = member(first, "invoice");
	if (typeof invoice !== "string") throw new Error("no invoice");
	return invoice;
}

/**
 * The candidate: the hosted package's credit-note path, i.e. the real issuer with the core's store,
 * storage and clock, bound ONCE to the dispatching shadow core as lib/hosted.ts binds the package. Its
 * фактура path is the shared fixture's.
 */
function candidate(departure: Departure = {}): InvoiceDocumentPort {
	const core = dispatchingShadowCore(2);
	const store: CreditNoteStore = {
		findIssued: (id) => core.documents.findIssued(id),
		findCreditNote: (id) => core.documents.findCreditNote(id),
		creditedMinor: (id) => core.documents.creditedMinor(id),
		issue: (build) => core.documents.issue((n) => (departure.insert ?? ((i) => i))(build(n))),
		attachPdf: (id, key, sha) => core.documents.attachPdf(id, key, sha),
	};
	return {
		...fakePackage(),
		async issueForRefund(src) {
			const refund = refundOf(src.raw);
			const stripeInvoiceId = await invoiceOf(core.stripe(), refund.payment_intent);
			const outcome = await requestCreditNote(stripeInvoiceId, refund, {
				store,
				pdfStorage: { put: (_b, key, body) => core.storage.put(key, body), get: (_b, key) => core.storage.get(key) },
				render: async (s) => (departure.pdf ?? ((b) => b))(await render(s)),
				now: () => core.now(),
				deliver: async () => departure.delivered?.(),
			});
			if (departure.extra) await departure.extra(core);
			if (!outcome.ok) throw new Error(`candidate refused: ${outcome.reason}`);
		},
	};
}

/** The experiment's dependencies over the control's state, keeping the evidence and the pages. */
function deps(c: Control, port: InvoiceDocumentPort) {
	const evidence = new Map<string, string>();
	const alerts: OperatorAlert[] = [];
	const stripe = {
		invoicePayments: { list: vi.fn(async () => ({ data: [{ invoice: "in_test_1" }] })) },
		refunds: { list: vi.fn(async () => ({ data: REFUNDS })), create: vi.fn() },
	};
	const creditNoteState = vi.fn(async (live: Factura) => stateBefore(c, live));
	const refundsOfCharge = vi.fn(async (_charge: string): Promise<unknown[]> => REFUNDS);
	const d: ShadowExperimentDeps = {
		candidate: { port, info: { coreVersion: 2, upstreamCommit: "abc123" } },
		findLive: async (id) => c.rows.find((r) => r.stripeInvoiceId === id && r.kind === "invoice") ?? null,
		findLiveCreditNote: async (id) => c.rows.find((r) => r.stripeRefundId === id && r.kind === "credit_note") ?? null,
		creditNoteState,
		refundsOfCharge,
		reads: {
			getObject: async (key) => {
				const bytes = c.objects.get(key);
				return bytes ? Uint8Array.from(bytes) : null;
			},
			eurRate: vi.fn(async () => null),
			stripe: () => stripe,
			nraEshopNumber: () => null,
			log: { info() {}, error() {} },
		},
		putEvidence: async (key, body) => {
			if (evidence.has(key)) throw new Error(`evidence key reused: ${key}`);
			evidence.set(key, new TextDecoder().decode(body));
		},
		alert: async (a) => {
			alerts.push(a);
			return true;
		},
		clock: () => new Date("2027-01-22T10:00:05.000Z"),
		timeoutMs: 2000,
	};
	return { d, evidence, alerts, stripe, creditNoteState, refundsOfCharge };
}

/** Refund 2's source: the middle credit note, which has one credit note before it and one after. */
const SECOND = REFUNDS[1] ?? REFUNDS[0];
if (!SECOND) throw new Error("no refunds");

describe("a candidate that reproduces the live credit note", () => {
	it("matches with an empty diff and the PDF hash equal to the stored original's", async () => {
		const c = await control();
		const live = creditNoteOf(c, "re_2");
		const delivered = vi.fn();
		const { d, alerts, evidence } = deps(c, candidate({ delivered }));
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "live", d);
		expect(e.error).toBeNull();
		expect(e.outcome).toBe("match");
		expect(e.kind).toBe("credit_note");
		expect(e.number).toBe(live.number);
		expect(e.providerInvoiceId).toBe("in_test_1");
		expect(e.providerRefundId).toBe("re_2");
		expect(e.fieldDiff).toEqual([]);
		const stored = c.objects.get(live.pdfKey ?? "");
		if (!stored) throw new Error("no stored credit note");
		expect(e.pdf).toEqual({ candidateSha256: sha256Hex(stored), storedSha256: sha256Hex(stored), recordedSha256: live.pdfSha256 });
		expect(alerts).toEqual([]);
		// The candidate is told its PDF was already attached, so its issuer never emails the customer.
		expect(delivered).not.toHaveBeenCalled();
		expect([...evidence.keys()][0]).toMatch(/^shadow\/2027-01-22\/0000000003-live-/);
	});

	it("is handed the credit given BEFORE it was issued, from the passed-in state, never re-read", async () => {
		const c = await control();
		const live = creditNoteOf(c, "re_2");
		const { d, creditNoteState } = deps(c, candidate());
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "replay", d);
		// Every credit note exists now: the live store's creditedMinor answers 5500, the whole фактура.
		// Had the candidate read it, refund 2 (1500) would be an over-credit and nothing would be issued.
		expect(e.outcome).toBe("match");
		expect(creditNoteState).toHaveBeenCalledOnce();
		expect(creditNoteState).toHaveBeenCalledWith(live);
		expect(c.reads).toEqual({ creditedMinor: 0, findCreditNote: 0 });
		expect(e.creditNoteInputs).toEqual({ original: "0000000001", prior: ["0000000002"] });
		// The issue instant is the live row's, and the inputs (source and state) are hashed, not copied.
		expect(e.inputSha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("is an over-credit mismatch when handed the state AFTER instead (the check the passed-in state exists for)", async () => {
		const c = await control();
		const { d } = deps(c, candidate());
		d.creditNoteState = async (live) => {
			const before = stateBefore(c, live);
			return { ...before, prior: c.rows.filter((r) => r.kind === "credit_note") };
		};
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "replay", d);
		expect(e.outcome).toBe("error");
		expect(e.error).toContain("over_credit");
	});
});

describe("a candidate credit note that differs", () => {
	it("is a mismatch naming the changed field, with hashes and never the values, and pages", async () => {
		const c = await control();
		const { d, alerts, evidence } = deps(
			c,
			candidate({
				insert: (i) => ({ ...i, snapshot: { ...i.snapshot, recipient: { ...i.snapshot.recipient, name: "Mallory Ltd" } } }),
			}),
		);
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "live", d);
		expect(e.outcome).toBe("mismatch");
		// The PDF prints the name, so its hash differs too.
		expect(e.fieldDiff.map((f) => f.field)).toEqual(["pdfSha256", "snapshot.recipient.name"]);
		for (const f of e.fieldDiff) {
			expect(f.live).toMatch(/^[0-9a-f]{64}$/);
			expect(f.candidate).toMatch(/^[0-9a-f]{64}$/);
		}
		expect([...evidence.values()].join("")).not.toContain("Mallory");
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.title).toBe("Hosted shadow: the candidate credit note differs from the issued one");
		expect(alerts[0]?.summary).toContain("refund re_2");
	});

	it("is a mismatch when its PDF differs from the stored original by one byte", async () => {
		const c = await control();
		const flip = (bytes: Uint8Array): Uint8Array => {
			const out = Uint8Array.from(bytes);
			out[0] = (out[0] ?? 0) ^ 1;
			return out;
		};
		const { d, alerts } = deps(c, candidate({ pdf: flip }));
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "live", d);
		expect(e.outcome).toBe("mismatch");
		expect(e.fieldDiff.map((f) => f.field)).toEqual(["pdfSha256"]);
		expect(e.pdf.candidateSha256).not.toBe(e.pdf.storedSha256);
		expect(e.pdf.storedSha256).toBe(e.pdf.recordedSha256);
		expect(alerts).toHaveLength(1);
	});
});

describe("E2: a credit-note candidate cannot write", () => {
	it("refuses a Stripe refund write, never reaching the real client", async () => {
		const c = await control();
		const port = candidate({
			extra: async (core) => {
				member(member(core.stripe(), "refunds"), "create");
			},
		});
		const { d, stripe } = deps(c, port);
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "live", d);
		expect(e.outcome).toBe("error");
		expect(e.refused).toEqual(["stripe.refunds.create"]);
		expect(stripe.refunds.create).not.toHaveBeenCalled();
	});

	it("refuses a store write and a read outside the passed-in state", async () => {
		const c = await control();
		const port = candidate({
			extra: async (core) => {
				await core.documents.findCreditNote("re_unknown").catch(() => null);
				await core.documents.markIssued("row", { number: "1", pdfKey: "k", hostedInvoiceUrl: null });
			},
		});
		const { d } = deps(c, port);
		const e = await runCreditNoteShadowExperiment(sourceOf(SECOND), "live", d);
		expect(e.outcome).toBe("error");
		expect(e.refused).toEqual(["documents.findCreditNote for a refund outside the experiment", "documents.markIssued"]);
		// Nothing reached the control's database: same rows, nothing attached anew.
		expect(c.rows).toHaveLength(4);
	});
});

describe("a refund event", () => {
	it("is split into its refunds, one experiment each; a refund with no live credit note is skipped", async () => {
		const c = await control();
		// Refund 3's credit note never issued on the live side (e.g. it was refused and paged).
		c.rows.splice(c.rows.indexOf(creditNoteOf(c, "re_3")), 1);
		const { d, refundsOfCharge } = deps(c, candidate());
		const all = await runCreditNoteShadowExperiments({ providerChargeId: "ch_1", raw: { id: "ch_1", object: "charge" } }, "live", d);
		expect(refundsOfCharge).toHaveBeenCalledWith("ch_1");
		expect(all.map((e) => [e.number, e.outcome])).toEqual([
			["0000000002", "match"],
			["0000000003", "match"],
		]);
	});

	it("of one refund runs one experiment and reads no other refund", async () => {
		const c = await control();
		const { d, refundsOfCharge } = deps(c, candidate());
		const all = await runCreditNoteShadowExperiments(sourceOf(SECOND), "live", d);
		expect(refundsOfCharge).not.toHaveBeenCalled();
		expect(all.map((e) => e.outcome)).toEqual(["match"]);
	});
});

describe("replay over both series", () => {
	/** Replay dependencies over the control's rows, plus `extra` rows. */
	function replayDeps(c: Control, port: InvoiceDocumentPort, extra: Factura[] = []): ReplayDeps & { pages: OperatorAlert[] } {
		const { d, alerts } = deps(c, port);
		return {
			experiment: d,
			documents: async () => [...c.rows, ...extra].sort((a, b) => a.number.localeCompare(b.number)),
			retrieveInvoice: async () => INVOICE,
			retrieveRefund: async (id) => {
				const refund = REFUNDS.find((r) => r.id === id);
				if (!refund) throw new Error(`no refund ${id}`);
				return refund;
			},
			pages: alerts,
		};
	}

	it("counts each kind, compares every Stripe document, and lists what it could not replay", async () => {
		const c = await control();
		const manual: Factura = { ...LIVE, id: "f-manual", number: "0000000005", source: "manual", stripeInvoiceId: null, manualKey: "m1" };
		const summary = await replayShadow(replayDeps(c, candidate(), [manual]));
		expect(summary.compared).toBe(4);
		expect(summary.byKind).toEqual({
			invoice: { issued: 1, compared: 1, outcomes: { match: 1, mismatch: 0, error: 0, timeout: 0 } },
			credit_note: { issued: 3, compared: 3, outcomes: { match: 3, mismatch: 0, error: 0, timeout: 0 } },
		});
		expect(summary.failures).toEqual([]);
		expect(summary.notReplayed).toEqual([
			{ number: "0000000005", kind: "invoice", why: "a manual document has no Stripe source to replay from" },
		]);
	});

	it("shows 0 credit notes compared when the series holds none, beside the фактури", async () => {
		const c = await control();
		c.rows.splice(1);
		const summary = await replayShadow(replayDeps(c, candidate()));
		expect(summary.byKind.credit_note).toEqual({ issued: 0, compared: 0, outcomes: { match: 0, mismatch: 0, error: 0, timeout: 0 } });
		expect(summary.byKind.invoice.compared).toBe(1);
	});

	it("counts a credit-note mismatch under its kind", async () => {
		const c = await control();
		const port = candidate({ insert: (i) => ({ ...i, chargeableDate: "2027-02-01" }) });
		const summary = await replayShadow(replayDeps(c, port));
		expect(summary.byKind.credit_note.outcomes).toEqual({ match: 0, mismatch: 3, error: 0, timeout: 0 });
		expect(summary.failures.map((f) => [f.number, f.kind])).toEqual([
			["0000000002", "credit_note"],
			["0000000003", "credit_note"],
			["0000000004", "credit_note"],
		]);
	});

	it("self-tests a credit note by number: the changed field and the flipped byte are both caught", async () => {
		const c = await control();
		const r = replayDeps(c, candidate());
		const result = await shadowSelfTest(r, "0000000003");
		expect(result.passed).toBe(true);
		expect(result.field.kind).toBe("credit_note");
		expect(result.field.fieldDiff.map((f) => f.field)).toEqual(["issueDate"]);
		expect(result.pdf.outcome).toBe("mismatch");
		expect(r.pages).toHaveLength(2);
	});
});
