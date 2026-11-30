// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CURRENT_LEGAL_OPERATOR } from "@repo/legal/entity";

/*
 * The public security page's TEXT, with none of its layout (#7969).
 *
 * Every other public legal page ships here as a whole page rendered into the site's
 * `@/components/legal/legal-shell` slot. This one cannot: it renders inside the site's own shell
 * with the site's editorial components and `@repo/brand` primitives, and `@repo/brand` depends on
 * this package, so importing them here would be a cycle. So the words live here, next to the
 * claims in `docs/legal/legal-set.json` that `scripts/check-legal-set.mjs` checks against them,
 * and the site keeps the layout and renders `SECURITY_PAGE` into it. Change a word here and the
 * page changes; there is no second copy of the text to keep in step.
 */

/**
 * A run of inline text: plain words, or a link. An `href` starting with `mailto:` is an address
 * the reader copies (the site sets it in mono); any other `href` is a route on the site.
 */
export type SecurityInline = string | { readonly text: string; readonly href: string };

/** One cloud's row in the ledger. `holdsNothing` marks the clouds where nothing is stored. */
export interface SecurityLedgerRow {
	readonly cloud: string;
	readonly access: string;
	readonly stored: string;
	readonly holdsNothing: boolean;
	readonly revoke: string;
}

/** A labelled card under the ledger; its body is one paragraph of inline runs. */
export interface SecurityCard {
	readonly label: string;
	readonly body: readonly SecurityInline[];
}

/** A link in the related-documents list. */
export interface SecurityRelatedLink {
	readonly label: string;
	readonly href: string;
}

/** Everything the security page says, in the order it says it. */
export interface SecurityPageText {
	readonly metadata: { readonly title: string; readonly description: string };
	/** The opening statement: a lead sentence, then the rest of the statement. */
	readonly statement: { readonly lead: string; readonly rest: string };
	readonly ledger: {
		/** The block's label. */
		readonly label: string;
		/** The table's accessible caption. */
		readonly caption: string;
		readonly columns: readonly string[];
		readonly rows: readonly SecurityLedgerRow[];
	};
	readonly cards: readonly SecurityCard[];
	readonly related: {
		/** The section's accessible label. */
		readonly label: string;
		/** The page's displayed date, rendered as written. */
		readonly lastUpdated: string;
		readonly links: readonly SecurityRelatedLink[];
		/** The closing note under the links. */
		readonly note: readonly SecurityInline[];
	};
}

/**
 * Read by `scripts/check-legal-set.mjs` as this page's displayed date — it matches the first
 * "Last updated", a middle dot, then a long date closed by a double quote — so it stays one string
 * literal in that exact shape, and no other text in this file may spell that prefix.
 */
const LAST_UPDATED = "Last updated · November 22, 2026";

/**
 * The ledger, cloud by cloud. Hetzner is the one exception: it has no federation, so its scoped
 * API token is encrypted at rest and decrypted only for the job — and a self-managed runner keeps
 * it from reaching us at all. Same terms as the pricing FAQ, which used to be the only other page
 * that stated it, and disagreed. Each row stays one object literal on one line: the register's
 * claim `security.federated-clouds-store-nothing` quotes the AWS row exactly as written.
 */
const LEDGER: readonly SecurityLedgerRow[] = [
	{ cloud: "AWS", access: "Short-lived role assumed per job (OIDC)", stored: "Nothing", holdsNothing: true, revoke: "Delete the IAM role" },
	{ cloud: "Google Cloud", access: "Workload Identity Federation per job", stored: "Nothing", holdsNothing: true, revoke: "Remove the binding" },
	{ cloud: "Azure", access: "Federated credential on your managed identity", stored: "Nothing", holdsNothing: true, revoke: "Delete the federated credential" },
	{ cloud: "Hetzner", access: "A scoped API token (no federation exists)", stored: "Encrypted at rest; never with a self-managed runner", holdsNothing: false, revoke: "Revoke the token" },
];

/** The related documents, in the order a security review reads them. */
const RELATED: readonly SecurityRelatedLink[] = [
	{ label: "Data Processing Addendum", href: "/legal/dpa" },
	{ label: "Subprocessors", href: "/legal/subprocessors" },
	{ label: "Privacy Policy", href: "/privacy" },
	{ label: "Cookie Notice", href: "/cookies" },
	{ label: "Acceptable Use Policy", href: "/acceptable-use" },
	{ label: "Self-hosting", href: "/open-source" },
];

/**
 * The public security page: one statement, then a single table of what Alethia holds and does
 * not hold, cloud by cloud, then what we do hold, certifications and disclosure.
 *
 * Deliberately makes no certification claim, because none is held. Every statement is
 * architectural and checkable against the AGPL source.
 */
export const SECURITY_PAGE: SecurityPageText = {
	metadata: {
		title: "Security",
		description:
			"The credentials Alethia deliberately never holds: exactly what is stored for AWS, Google Cloud, Azure and Hetzner, how Alethia gets in, and how you revoke it. No certification is claimed; vulnerabilities go to security@alethialabs.io.",
	},
	statement: {
		lead: "The credentials we deliberately never hold.",
		rest: "Here is exactly what Alethia stores for each cloud, and what it does not.",
	},
	ledger: {
		label: "What Alethia stores, cloud by cloud",
		caption: "What Alethia stores for each cloud, how it gets in, and how you revoke it",
		columns: ["Cloud", "How Alethia gets in", "Stored by Alethia", "How you revoke it"],
		rows: LEDGER,
	},
	cards: [
		{
			label: "What we do hold",
			body: [
				"The signing key for our identity provider: the private half never leaves the control plane, and the public keys are published. We also hold the credentials you give us for the git provider and the connectors you choose to connect.",
			],
		},
		{
			label: "Certifications",
			body: [
				"No SOC 2 or ISO 27001 today, and we will not imply otherwise. The code is open for you to check instead.",
			],
		},
		{
			label: "Report a vulnerability",
			body: [
				{ text: "security@alethialabs.io", href: "mailto:security@alethialabs.io" },
				" — acknowledged within five business days.",
			],
		},
	],
	related: {
		label: "Related documents",
		lastUpdated: LAST_UPDATED,
		links: RELATED,
		note: [
			`This page describes the Service as operated by ${CURRENT_LEGAL_OPERATOR}. It is a description of architecture, not a warranty; the binding commitments are in the `,
			{ text: "Terms", href: "/terms" },
			" and the DPA.",
		],
	},
};
