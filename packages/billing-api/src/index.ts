// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: Apache-2.0

/**
 * The port between Alethia Community and an optional hosted package that issues invoice
 * documents. Community never issues a document of its own: a paid invoice is shown through the
 * payment provider's hosted invoice. Alethia's own hosted instance registers an implementation
 * that issues the Bulgarian фактура for it.
 *
 * This module holds types and one version constant only. The hosted package imports nothing from
 * the console (no `@/…` path): everything it reads or writes arrives through {@link HostedCore}.
 */

/**
 * A paid invoice, as the payment provider reported it. Provider-neutral in shape; Stripe is the
 * only provider that reaches it today (Paddle is the seller of record for its own sales and issues
 * its own documents).
 */
export interface PaidInvoiceSource {
	/** The payment provider the invoice came from. */
	provider: "stripe";
	/** The provider's invoice id, which is also the idempotency key for issuing. */
	providerInvoiceId: string;
	/** The organisation the invoice was billed to. */
	organizationId: string;
	/** When the provider recorded the payment. */
	paidAt: Date;
	/** The invoice currency, ISO 4217, lower-case as the provider sends it. */
	currency: string;
	/** The invoice total in the currency's minor unit. */
	totalMinor: number;
	/** The provider's own invoice object (a `Stripe.Invoice`), narrowed by the implementation. */
	raw: unknown;
}

/** An issued invoice document: its number and where its PDF is kept. */
export interface InvoiceDocument {
	/** The document number in the issuer's series. */
	number: string;
	/** The object-storage key of the PDF. */
	pdfKey: string;
	/** The SHA-256 of the PDF bytes, hex-encoded. */
	pdfSha256: string;
	/** The file name a customer downloads the PDF under. */
	fileName: string;
}

/**
 * The reason the community default gives for every paid invoice: this instance does not issue
 * invoice documents, so the provider's own invoice is the customer's document.
 */
export const NOT_ISSUED_HERE = "not_issued_here";

/** The result of asking for a paid invoice's document: the document, or why there is none. */
export type IssueOutcome =
	| { ok: true; document: InvoiceDocument }
	| {
			ok: false;
			/** A machine-readable reason; {@link NOT_ISSUED_HERE} from the community default. */
			reason: string;
			/** A human-readable explanation for logs and the operator alert. */
			detail: string;
			/** The legal deadline for the document, which feeds the operator alert; null when none. */
			dueBy: Date | null;
	  };

/** A succeeded refund that may need a credit note. */
export interface RefundSource {
	/** The provider's charge id the refund belongs to. */
	providerChargeId: string;
	/** The provider's refund id, when the event names one refund. */
	providerRefundId?: string;
	/** The provider's own charge or refund object, narrowed by the implementation. */
	raw: unknown;
}

/** What a sweep did: documents it retried, and operator pages it raised. */
export interface SweepResult {
	retried: number;
	paged: number;
}

/** The invoice document capability. Every operation is safe to call on any instance. */
export interface InvoiceDocumentPort {
	/** Issues the document for a paid invoice. Idempotent per `providerInvoiceId`; never throws. */
	issueForPaidInvoice(src: PaidInvoiceSource): Promise<IssueOutcome>;
	/** Issues one credit note per succeeded refund. Idempotent per refund id. */
	issueForRefund(refund: RefundSource): Promise<void>;
	/** The issued document for a provider invoice with its PDF bytes, or null when there is none. */
	issuedFor(providerInvoiceId: string): Promise<(InvoiceDocument & { pdf: Uint8Array }) | null>;
	/** Retries documents that failed to issue and pages the operator about approaching deadlines. */
	sweep(now: Date): Promise<SweepResult>;
}

/**
 * The version of {@link HostedCore}. It changes whenever the shape core injects changes, and a
 * hosted package built against another version must refuse to register: the document store is a
 * core type, so a package built from a different core commit cannot be trusted to write it.
 */
export const HOSTED_CORE_VERSION = 1;

/** An operator page: a title, a body, and the key that collapses repeats of one condition. */
export interface OperatorAlert {
	title: string;
	body: string;
	dedupeKey: string;
}

/** A structured log sink. */
export interface HostedLog {
	info(message: string, fields?: object): void;
	error(message: string, fields?: object): void;
}

/**
 * What core injects into a hosted package. The hosted package reaches the database, storage, the
 * exchange rate, the operator and the provider only through this.
 *
 * `TDocumentStore` is core's database-backed document and series store. It stays a type parameter
 * because the store writes core tables, so its shape is defined next to core's schema, not here.
 */
export interface HostedCore<TDocumentStore = unknown> {
	/** {@link HOSTED_CORE_VERSION} of the core that built this object. */
	version: number;
	/** Core's database-backed document and number-series store. */
	documents: TDocumentStore;
	/** Object storage for document PDFs. */
	storage: {
		put(key: string, body: Uint8Array): Promise<void>;
		get(key: string): Promise<Uint8Array | null>;
	};
	/** The EUR exchange rate for a currency on a day (`YYYY-MM-DD`), or null when unknown. */
	eurRate(currency: string, day: string): Promise<{ rate: string; source: string } | null>;
	/** Pages the operator. */
	alertOperator(alert: OperatorAlert): Promise<void>;
	/** The configured payment provider client (a `Stripe` instance), narrowed by the implementation. */
	stripe(): unknown;
	/** The log sink. */
	log: HostedLog;
}

/** The capabilities a hosted package provides. An absent capability means "not installed". */
export interface HostedModule {
	invoiceDocuments?: InvoiceDocumentPort;
}

/** The entry point a hosted package exports. */
export interface HostedPackage<TDocumentStore = unknown> {
	register(core: HostedCore<TDocumentStore>): HostedModule;
}

/** Whether a {@link HostedCore} was built by the core version this package was built against. */
export function isCompatibleHostedCore(core: { version: number }): boolean {
	return core.version === HOSTED_CORE_VERSION;
}
