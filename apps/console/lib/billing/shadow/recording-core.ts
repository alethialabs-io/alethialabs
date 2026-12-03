// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The HostedCore a shadow candidate runs against (design 2026-12-03 §3.4). The candidate is the
// private hosted package, registered by lib/hosted.ts under ALETHIA_HOSTED_SHADOW=1. It computes the
// фактура the built-in issuer has just issued, through a core that CANNOT WRITE:
//
//   · documents.findIssued → null, so the candidate issues rather than finds;
//   · documents.issue(build) → build(<the live number>), recorded; it returns the row that insert
//     would have made, with the live row's id and creation time, and takes no number;
//   · documents.attachPdf, storage.put, alertOperator → recorded, nothing written;
//   · every other document-store method → refused (the experiment covers invoices only);
//   · storage.get, the EUR rate, the Stripe reads → the real ones, read-only;
//   · stripe() → a client with only the read methods the issuer calls; any other method throws.
//
// NON-DETERMINISM IS PASSED IN, NEVER IGNORED (§3.4, exit criterion E0). Every input the issuer reads
// that could differ between the live issuance and this one is taken from the LIVE ROW:
//   · the number               → the live row's `number`;
//   · the issue instant        → the live row's creation time (`issueInstant`);
//   · VIES's answer            → the live row's `viesEvidence` (`viesAnswer`);
//   · the prior VIES answer    → the live row's `viesEvidence.prior`;
//   · the EUR rate             → the live snapshot's `eurEquivalent` (the ECB publishes daily, and
//                                its feed holds 90 days, so a later lookup can answer differently);
//   · the NRA e-shop number    → the live snapshot's `eshop.eshopNumber` (configuration that may
//                                have changed since).
// What is NOT passed in, because it does not change once a payment is made: the Stripe invoice and
// its payment (read again, read-only), the supplier's facts (code), and the PDF renderer (code). A
// live input the candidate asks for and the live document never needed (it asks VIES where the live
// issuance did not) gets the real read or "unavailable", and the difference surfaces as a mismatch.
//
// ONE CORE PER PROCESS, ONE RECORDER PER EXPERIMENT. The package binds the core it is registered
// with for the whole process (its `bindCore`), and its shims read that bound core. So lib/hosted.ts
// registers it ONCE, with `dispatchingShadowCore`, whose every method forwards to the recording core
// of the experiment that is running, found through an AsyncLocalStorage. Outside an experiment every
// method refuses. The AsyncLocalStorage lives on globalThis for the reason the port slots do
// (lib/billing/invoice-documents.ts): the boot chunk registers the package, and the webhook's chunk
// runs the experiment.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
	HOSTED_CORE_VERSION,
	type HostedLog,
	type HostedViesResult,
	type OperatorAlert,
	SUPPORTED_HOSTED_CORE_VERSIONS,
} from "@alethia/billing-api";
import type { Factura, FacturaInsert } from "@/lib/db/schema";
import type { ConsoleHostedCore } from "@/lib/hosted";

/** Thrown when a shadow candidate reaches for something it may not have. Recorded, then rethrown. */
export class ShadowRefused extends Error {
	/** Builds the refusal of `what`. */
	constructor(what: string) {
		super(`hosted shadow: refused ${what}`);
		this.name = "ShadowRefused";
	}
}

/** The live document an experiment reproduces, and the instant it was issued. */
export interface ShadowInputs {
	/** The фактура the built-in issuer issued. */
	live: Factura;
	/** The instant the candidate's clock reads (`issueInstant(live)`). */
	now: Date;
}

/** The real, read-only reads a recording core makes. */
export interface ShadowReads {
	/** Reads one object of the invoice-PDF bucket. */
	getObject(key: string): Promise<Uint8Array | null>;
	/** The real EUR rate, asked only when the live document recorded none. */
	eurRate(currency: string, day: string): Promise<{ rate: string; source: string } | null>;
	/** The real Stripe client; only `readOnlyStripe` ever sees it. */
	stripe(): object;
	/** The configured NRA e-shop number, asked only when the live document printed none. */
	nraEshopNumber(): string | null;
	/** The log sink. */
	log: HostedLog;
}

/** What the candidate tried to write, kept in memory for the comparison. */
export interface ShadowRecording {
	/** Each `documents.issue` insert, built with the live number. */
	inserts: FacturaInsert[];
	/** Each `documents.attachPdf` call. */
	attaches: { id: string; pdfKey: string; pdfSha256: string }[];
	/** Each `storage.put`, with its bytes. */
	puts: { key: string; body: Uint8Array }[];
	/** Each operator page the candidate raised. */
	alerts: OperatorAlert[];
	/** Each refused call, by name (`stripe.customers.create`, `documents.markIssued`, …). */
	refused: string[];
}

/** One experiment's state: its inputs, its reads, what it recorded, and whether it is over. */
export interface ShadowRecorder {
	inputs: ShadowInputs;
	reads: ShadowReads;
	recording: ShadowRecording;
	/** Set when the experiment has ended (finished or timed out): anything after that is refused. */
	closed: boolean;
}

/** A fresh, empty recording. */
export function emptyRecording(): ShadowRecording {
	return { inserts: [], attaches: [], puts: [], alerts: [], refused: [] };
}

/** Lower-case hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** A date as YYYY-MM-DD in Sofia, where the supplier is established (as the issuer computes it). */
function sofiaDay(d: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Sofia",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(d);
}

/**
 * The instant the live document was issued, as the candidate's clock: its creation time, which is the
 * issuing transaction's start. The issuer read its own clock a moment before that, so across Sofia's
 * midnight the two can name different days; then noon UTC of the recorded issue date stands in, which
 * is that same date in Sofia.
 */
export function issueInstant(live: Pick<Factura, "createdAt" | "issueDate">): Date {
	if (sofiaDay(live.createdAt) === live.issueDate) return live.createdAt;
	return new Date(`${live.issueDate}T12:00:00Z`);
}

/** The VIES answer the live document recorded, as VIES would give it; "unavailable" when it recorded none. */
export function viesAnswer(live: Pick<Factura, "viesEvidence">): HostedViesResult {
	const ev = live.viesEvidence;
	if (!ev) return { status: "unavailable", reason: "hosted shadow: the live document recorded no VIES answer" };
	if (ev.verdict === "valid" && ev.checkedAt) {
		return {
			status: "valid",
			name: ev.name,
			address: null,
			requestIdentifier: ev.requestIdentifier,
			checkedAt: new Date(ev.checkedAt),
		};
	}
	if (ev.verdict === "invalid" && ev.checkedAt) return { status: "invalid", checkedAt: new Date(ev.checkedAt) };
	return { status: "unavailable", reason: ev.reason ?? "" };
}

/**
 * The row `insert` would have made: the live row's id and creation time (the database fills those),
 * the column defaults for what the insert leaves out, and no PDF until one is attached.
 */
export function candidateRow(insert: FacturaInsert, live: Pick<Factura, "id" | "createdAt">): Factura {
	return {
		id: live.id,
		createdAt: live.createdAt,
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
		pdfKey: insert.pdfKey ?? null,
		pdfSha256: insert.pdfSha256 ?? null,
	};
}

/** The Stripe reads the фактура issuer makes, by resource. Anything else is refused. */
const STRIPE_READS: Readonly<Record<string, readonly string[]>> = {
	invoices: ["retrieve"],
	invoicePayments: ["list"],
	charges: ["retrieve"],
	paymentIntents: ["retrieve"],
	refunds: ["list"],
	customers: ["listTaxIds"],
	subscriptions: ["retrieve"],
};

/**
 * A Stripe client that exposes only the read methods in STRIPE_READS, each forwarded to `real`. Any
 * other resource or method is reported to `refuse` and throws. `then` and symbols read as absent, so
 * the client is not mistaken for a promise and can be inspected.
 */
export function readOnlyStripe(real: object, refuse: (what: string) => void): object {
	/** Refuses `what`: reports it, then throws. */
	const deny = (what: string): never => {
		refuse(what);
		throw new ShadowRefused(what);
	};
	const outer: object = {};
	return new Proxy(outer, {
		get(_target, resource) {
			if (typeof resource !== "string" || resource === "then") return undefined;
			const allowed = STRIPE_READS[resource];
			if (!allowed) return deny(`stripe.${resource}`);
			const group: unknown = Reflect.get(real, resource);
			const inner: object = {};
			return new Proxy(inner, {
				get(_inner, method) {
					if (typeof method !== "string" || method === "then") return undefined;
					if (!allowed.includes(method)) return deny(`stripe.${resource}.${method}`);
					const fn: unknown = typeof group === "object" && group !== null ? Reflect.get(group, method) : undefined;
					if (typeof fn !== "function") return deny(`stripe.${resource}.${method} (absent on the real client)`);
					return (...args: unknown[]): unknown => Reflect.apply(fn, group, args);
				},
			});
		},
	});
}

/** The one-experiment core: reads are real and read-only, writes are recorded, the rest refused. */
export function recordingCore(rec: ShadowRecorder): ConsoleHostedCore {
	const { live } = rec.inputs;
	const { recording } = rec;
	/** Records and throws a refusal of `what`. */
	const refuse = (what: string): never => {
		recording.refused.push(what);
		throw new ShadowRefused(what);
	};
	/** Throws when the experiment is already over: a timed-out candidate that keeps going records nothing. */
	const open = (what: string): void => {
		if (rec.closed) refuse(`${what} after the experiment ended`);
	};
	return {
		version: HOSTED_CORE_VERSION,
		supportedVersions: SUPPORTED_HOSTED_CORE_VERSIONS,
		documents: {
			async findIssued() {
				open("documents.findIssued");
				return null;
			},
			async issue(build) {
				open("documents.issue");
				const insert = build(live.number);
				recording.inserts.push(insert);
				return candidateRow(insert, live);
			},
			async attachPdf(id, pdfKey, pdfSha256) {
				open("documents.attachPdf");
				recording.attaches.push({ id, pdfKey, pdfSha256 });
				return true;
			},
			findCreditNote: async () => refuse("documents.findCreditNote (credit notes are not shadowed)"),
			creditedMinor: async () => refuse("documents.creditedMinor (credit notes are not shadowed)"),
			pendingInvoices: async () => refuse("documents.pendingInvoices (the sweep is not shadowed)"),
			markIssued: async () => refuse("documents.markIssued"),
			claimAlert: async () => refuse("documents.claimAlert"),
			documentsWithoutPdf: async () => refuse("documents.documentsWithoutPdf (the sweep is not shadowed)"),
			viesRecheckCandidates: async () => refuse("documents.viesRecheckCandidates (the sweep is not shadowed)"),
			recordViesRecheck: async () => refuse("documents.recordViesRecheck"),
		},
		storage: {
			async put(key, body) {
				open("storage.put");
				recording.puts.push({ key, body: Uint8Array.from(body) });
			},
			async get(key) {
				open("storage.get");
				const put = recording.puts.findLast((p) => p.key === key);
				return put ? Uint8Array.from(put.body) : rec.reads.getObject(key);
			},
		},
		async eurRate(currency, day) {
			open("eurRate");
			const eur = live.snapshot.eurEquivalent;
			if (eur && live.snapshot.currency.toLowerCase() === currency.toLowerCase()) {
				return { rate: eur.rate, source: eur.source };
			}
			return rec.reads.eurRate(currency, day);
		},
		async alertOperator(alert) {
			open("alertOperator");
			recording.alerts.push(alert);
		},
		stripe: () => readOnlyStripe(rec.reads.stripe(), (what) => recording.refused.push(what)),
		log: rec.reads.log,
		now: () => new Date(rec.inputs.now.getTime()),
		async vies() {
			open("vies");
			return viesAnswer(live);
		},
		async priorVies() {
			open("priorVies");
			return live.viesEvidence?.prior ?? null;
		},
		directCard: {
			nraEshopNumber: () => live.snapshot.eshop?.eshopNumber ?? rec.reads.nraEshopNumber(),
		},
	};
}

declare global {
	var __alethiaShadowContext: AsyncLocalStorage<ConsoleHostedCore> | undefined;
}

/** The process-wide context that carries the running experiment's core (see ONE CORE PER PROCESS). */
function shadowContext(): AsyncLocalStorage<ConsoleHostedCore> {
	globalThis.__alethiaShadowContext ??= new AsyncLocalStorage<ConsoleHostedCore>();
	return globalThis.__alethiaShadowContext;
}

/** Runs `fn` with `core` as the core every dispatching-core call inside it reaches. */
export function runWithShadowCore<T>(core: ConsoleHostedCore, fn: () => Promise<T>): Promise<T> {
	return shadowContext().run(core, fn);
}

/** The running experiment's core. Throws outside an experiment: a shadow candidate has no core of its own. */
function currentCore(what: string): ConsoleHostedCore {
	const core = shadowContext().getStore();
	if (!core) throw new ShadowRefused(`${what} outside a shadow experiment`);
	return core;
}

/** A log sink that writes nothing outside an experiment, where the candidate has nothing to say. */
const silentLog: HostedLog = { info() {}, error() {} };

/**
 * The one core lib/hosted.ts registers a shadow candidate with: every method forwards to the running
 * experiment's recording core, and refuses outside one (an asynchronous method by rejecting, a
 * synchronous one by throwing). `version` is the one negotiated with the package.
 */
export function dispatchingShadowCore(version: number): ConsoleHostedCore {
	return {
		version,
		supportedVersions: SUPPORTED_HOSTED_CORE_VERSIONS,
		documents: {
			findIssued: async (id) => currentCore("documents.findIssued").documents.findIssued(id),
			issue: async (build) => currentCore("documents.issue").documents.issue(build),
			attachPdf: async (id, key, sha) => currentCore("documents.attachPdf").documents.attachPdf(id, key, sha),
			findCreditNote: async (id) => currentCore("documents.findCreditNote").documents.findCreditNote(id),
			creditedMinor: async (id) => currentCore("documents.creditedMinor").documents.creditedMinor(id),
			pendingInvoices: async (limit) => currentCore("documents.pendingInvoices").documents.pendingInvoices(limit),
			markIssued: async (id, doc) => currentCore("documents.markIssued").documents.markIssued(id, doc),
			claimAlert: async (id, now, before) => currentCore("documents.claimAlert").documents.claimAlert(id, now, before),
			documentsWithoutPdf: async (before, limit) =>
				currentCore("documents.documentsWithoutPdf").documents.documentsWithoutPdf(before, limit),
			viesRecheckCandidates: async (since, limit) =>
				currentCore("documents.viesRecheckCandidates").documents.viesRecheckCandidates(since, limit),
			recordViesRecheck: async (id, evidence) =>
				currentCore("documents.recordViesRecheck").documents.recordViesRecheck(id, evidence),
		},
		storage: {
			put: async (key, body) => currentCore("storage.put").storage.put(key, body),
			get: async (key) => currentCore("storage.get").storage.get(key),
		},
		eurRate: async (currency, day) => currentCore("eurRate").eurRate(currency, day),
		alertOperator: async (alert) => currentCore("alertOperator").alertOperator(alert),
		stripe: () => currentCore("stripe").stripe(),
		log: {
			info: (message, fields) => (shadowContext().getStore()?.log ?? silentLog).info(message, fields),
			error: (message, fields) => (shadowContext().getStore()?.log ?? silentLog).error(message, fields),
		},
		now: () => currentCore("now").now(),
		vies: async (country, vatNumber) => currentCore("vies").vies(country, vatNumber),
		priorVies: async (orgId, vatNumber, customerId) => currentCore("priorVies").priorVies(orgId, vatNumber, customerId),
		directCard: { nraEshopNumber: () => currentCore("directCard").directCard.nraEshopNumber() },
	};
}
