// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: Apache-2.0

/**
 * The port between Alethia Community and an optional hosted package that issues invoice
 * documents. Community never issues a document of its own: a paid invoice is shown through the
 * payment provider's hosted invoice. Alethia's own hosted instance registers an implementation
 * that issues the Bulgarian фактура for it.
 *
 * This module holds types and the version handshake only. The hosted package imports nothing from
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
 * The version of {@link HostedCore} this module describes. It changes whenever the shape core injects
 * changes. A hosted package records the version it was built against (`BUILT_FOR_CORE_VERSION`) and
 * refuses a core that does not offer it: the document store is a core type, so a package built from
 * a different core commit cannot be trusted to write it.
 *
 * Version 2 added `supportedVersions`, `now`, `vies`, `priorVies` and `directCard`, and widened
 * `documents` to the фактура, credit-note and sweep stores together.
 */
export const HOSTED_CORE_VERSION = 2;

/**
 * Every HostedCore version this core can serve, oldest first. Each version's object is a superset of
 * the one before, so a core that builds version 2 serves a version-1 package by telling it
 * `version: 1`: everything version 1 reads is there, and the rest is ignored. Keeping the previous
 * version here for one release means a new console image and a re-pinned hosted package never have
 * to land in the same minute. A version leaves this list in the release after the hosted package
 * has moved off it.
 */
export const SUPPORTED_HOSTED_CORE_VERSIONS: readonly number[] = [1, 2];

/**
 * The HostedCore version core should tell a package built for `builtFor`, or null when this core
 * cannot serve it. A package that declares no version (`undefined`) is offered the current one.
 */
export function negotiateHostedCoreVersion(builtFor: unknown): number | null {
	if (builtFor === undefined) return HOSTED_CORE_VERSION;
	if (typeof builtFor !== "number") return null;
	return SUPPORTED_HOSTED_CORE_VERSIONS.includes(builtFor) ? builtFor : null;
}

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
	/**
	 * The HostedCore version core offers THIS package: the one the package was built for, when core
	 * supports it ({@link negotiateHostedCoreVersion}). A version-1 package compares it with 1.
	 */
	version: number;
	/**
	 * Every version this core can serve ({@link SUPPORTED_HOSTED_CORE_VERSIONS}). A package built for
	 * version 2 or later accepts a core that lists its version here ({@link isCompatibleHostedCore}).
	 * Added in version 2; a version-1 package ignores it.
	 */
	supportedVersions: readonly number[];
	/**
	 * Core's database-backed document and number-series store. Since version 2 it is the фактура
	 * store, the credit-note store and the sweep store in one object; their method names do not
	 * collide, and a package may still detect each part by shape.
	 */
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
	/**
	 * The current instant, as the issuer reads it for a document's issue date. Added in version 2. In
	 * production it is the clock; in a shadow experiment it is the live document's issue instant, so a
	 * candidate given the same inputs must produce the same document.
	 */
	now(): Date;
	/**
	 * VIES, asked whether `vatNumber` is a registered VAT number for `country` (ISO 3166-1 alpha-2).
	 * Never throws: every failure to get an answer is `unavailable`. Added in version 2, so a shadow
	 * experiment can hand the candidate the answer the live document recorded instead of a new one.
	 */
	vies(country: string, vatNumber: string): Promise<HostedViesResult>;
	/**
	 * An earlier confirmation that `vatNumber` was VIES-valid for organization `orgId`, or null: an
	 * earlier document of the same organization whose own VIES answer was `valid`, else the payment
	 * provider's verification of the customer's tax id. Asked only when VIES gives no answer. Never
	 * throws. Added in version 2: without it a VIES outage would hold every reverse-charge document.
	 */
	priorVies(orgId: string, vatNumber: string, stripeCustomerId: string | null): Promise<HostedViesPrior | null>;
	/** The direct card checkout's settings the issuer prints. Added in version 2. */
	directCard: HostedDirectCard;
}

/** What VIES said about one VAT number. Structurally the console's `ViesResult`. */
export type HostedViesResult =
	| {
			readonly status: "valid";
			/** The registered name, when the member state discloses it. */
			readonly name: string | null;
			/** The registered address, when the member state discloses it. */
			readonly address: string | null;
			/** VIES's consultation number: the proof the check happened. */
			readonly requestIdentifier: string | null;
			readonly checkedAt: Date;
	  }
	| { readonly status: "invalid"; readonly checkedAt: Date }
	| { readonly status: "unavailable"; readonly reason: string };

/** An earlier confirmation that a VAT number was VIES-valid. Structurally the console's `FacturaViesPrior`. */
export interface HostedViesPrior {
	/** `factura`: an earlier document whose VIES answer was `valid`; `stripe_tax_id`: the provider's verification. */
	source: "factura" | "stripe_tax_id";
	/** The earlier document's number, or the provider's tax id. */
	reference: string;
	/** When VIES confirmed it (ISO 8601), when known. */
	checkedAt: string | null;
	/** VIES's consultation number of that confirmation, when known. */
	requestIdentifier: string | null;
}

/** The direct card checkout's settings a document reads. */
export interface HostedDirectCard {
	/** The e-shop's NRA number (Наредба Н-18 чл. 52о), or null when none, or a malformed one, is configured. */
	nraEshopNumber(): string | null;
}

/** The capabilities a hosted package provides. An absent capability means "not installed". */
export interface HostedModule {
	invoiceDocuments?: InvoiceDocumentPort;
}

/** The entry point a hosted package exports. */
export interface HostedPackage<TDocumentStore = unknown> {
	register(core: HostedCore<TDocumentStore>): HostedModule;
}

/**
 * Whether a {@link HostedCore} can serve the version this package was built against: it offers that
 * version, or lists it among the versions it supports (a core older than version 2 lists none).
 */
export function isCompatibleHostedCore(core: { version: number; supportedVersions?: readonly number[] }): boolean {
	return core.version === HOSTED_CORE_VERSION || (core.supportedVersions?.includes(HOSTED_CORE_VERSION) ?? false);
}
