// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

export type LegalDocumentLocale = "bg-BG" | "en";

export interface LegalDocumentVersion {
	readonly id: string;
	readonly title: string;
	readonly version: string;
	readonly effectiveDate: string;
	readonly path: `/${string}`;
	readonly locales: readonly LegalDocumentLocale[];
	readonly acceptanceRequired: boolean;
	/**
	 * SHA-256 of the SOURCE FILE that renders this document, lower-case hex.
	 *
	 * This is the half of a clickwrap record that makes it evidence rather than a timestamp. "The
	 * user accepted Terms v2026-08-12" is worth nothing if nobody can say what v2026-08-12 said; the
	 * hash pins the exact bytes, and `scripts/check-legal-document-hashes.mjs` reds CI the moment the
	 * source changes without this being updated.
	 *
	 * Deliberately a CHECK and not a generator: regenerating on every edit would silently re-seal a
	 * changed document under the same version, which is precisely the thing a person has to decide.
	 * A material change needs a new `version` too, or existing acceptances start pointing at text the
	 * user never saw.
	 */
	readonly contentHash: string;
	/**
	 * The source file the hash is over, repo-relative. For the five rendered pages this is the page
	 * module in `packages/legal/src/pages/`, published as `@alethialabs/legal/pages/<id>` so every
	 * site renders the sealed bytes rather than a copy of them (#7969). The file there is the one
	 * that was hashed, byte for byte: moving it changed no hash and no version.
	 */
	readonly source: string;
	/**
	 * One plain-words line saying what this version changed, shown on the `/accept-terms` gate to a
	 * person who accepted an earlier version (never to a first acceptance, #5009). English and
	 * Bulgarian, because the gate is shown in either. Optional: a version sealed before the gate had
	 * this line carries none. It is a summary for the reader, not part of the sealed text, so it is not
	 * covered by `contentHash` — the page is what a person accepts.
	 */
	readonly whatChanged?: { readonly en: string; readonly bg: string };
}

/**
 * Public document versions. Each carries the SHA-256 of the source that renders it, so a clickwrap
 * record names text that can still be produced years later — see LegalDocumentVersion.contentHash
 * and `scripts/check-legal-document-hashes.mjs`.
 */
export const LEGAL_DOCUMENTS: readonly LegalDocumentVersion[] = [
	{
		id: "terms",
		title: "Terms of Service",
		// Bumped by #2372 (2026-08-24): sections 5 and 13 stated the paid-market gating, the ordinary
		// cancellation bargain, and the consumer's statutory withdrawal right. Bumped again for the
		// move to Paddle (2026-11-24, lane L6a): section 5 names Paddle as reseller and merchant of
		// record for card purchases, keeps Enterprise contracts direct, and replaces "no refund" with
		// the Refund Policy at /refunds. That changes what a reader agrees to, so it is a NEW version —
		// every acceptance recorded against an earlier one stays pinned to the text that existed then,
		// which is the whole point of the hash.
		// Re-sealed under the SAME version on 2026-12-01 (founder ruling): the opening paragraph now
		// gives the VAT number instead of "not registered for VAT". That states a fact about the
		// operator and changes nothing a reader agrees to, so no re-acceptance is asked for.
		// Bumped for the end of Paddle (founder decision 2026-12-01, final): ALETHIA LABS is the
		// seller of every card purchase from 2027-01-01, Stripe is its payment processor, and section 5
		// states who can buy, that prices exclude VAT and VAT is added at checkout, how the contract is
		// made, payment by card, the фактура as the per-payment document (Наредба Н-18), renewal and
		// a 30-day notice of a price change. Section 13 states the immediate-performance request and
		// acknowledgement. That changes what a reader agrees to and who they contract with, so it is a
		// NEW version and every user re-accepts.
		// Still the same version, re-sealed before it took effect (explainer items 15-25, accepted
		// 2026-12-01): the Bulgarian version (#bg) is added in the same file, so this one version and
		// hash cover both languages; section 5 adds the VAT-inclusive consumer price shown beside each
		// list price, that the contract's Bulgarian text has the same force, and that credit notes are
		// emailed; section 13 links the model withdrawal form. No user had accepted it — it was not
		// deployed — so no acceptance points at the earlier bytes.
		// Re-dated 2026-12-31 → 2026-12-03 before any deployment (founder, 2026-12-02: publish the
		// pages now rather than on 31.12). Only the version, the effective date and the displayed
		// "last updated" date changed. Card sales still start only when the NRA e-shop number exists.
		// Bumped for the public beta (LEG-L2, #6949; founder ruling 2026-12-04), in both languages:
		// section 8 states the public beta, preview features, and that no plan bought through the
		// Service carries a service level or service credits; section 5 states paid plans given
		// without payment (Early Access grants, gifts, guest passes) and what happens when one ends;
		// section 2 states which clouds are federated and that a non-federated cloud's token is stored
		// encrypted; section 10 says a beta label reduces neither care nor consumer rights; section 15
		// names the re-acceptance prompt. That changes what a reader agrees to, so it is a NEW version
		// and every user re-accepts through the console gate.
		// Re-sealed under the SAME version on 2026-12-15 (founder ruling 2026-12-15), in both languages:
		// section 13 names the dispute body directly — the General Conciliation Commission, Sofia, at
		// the КЗП, with its website — and says it also hears consumers living in another EU country
		// (ЗЗП чл. 181н, ал. 2; чл. 182, ал. 2). It names the body the Consumer rights page already named,
		// which the Terms already pointed to, and changes no right or obligation, so, like the VAT-number
		// re-seal of 2026-12-01, no re-acceptance is asked for.
		// Bumped on 2026-12-30 (founder ruling 2026-12-29, "Yes, and ship it"), in both languages:
		// section 5 gains "Changes to your plan's price or what it includes". Removing or reducing an
		// included benefit now gets the same treatment as a price rise: a valid reason, at least 30
		// days' emailed notice to the owners, billing admins and billing email, the change applies from
		// the first renewal after that, and the subscriber may cancel before it (no refund beyond the
		// Refund Policy). A consumer also gets the statutory right to end the contract free of charge
		// within 30 days with a refund of the prepaid unused part (Directive (EU) 2019/770 art. 19;
		// ЗПЦСЦУПС чл. 21). A lower price or an added benefit applies by the next renewal without notice.
		// Staff switch off a paid feature for one organization only for abuse, a security incident, a
		// failed payment or a legal requirement, with a recorded reason and an email to the owners.
		// Sections 8 and 15 point to it. Sources, sentence by sentence, are recorded outside the repo
		// (terms-benefit-notice-sources-2026-12-30.md). That changes what a reader agrees to, so it is a
		// NEW version and every user re-accepts through the console gate.
		version: "2026-12-30",
		effectiveDate: "2026-12-30",
		path: "/terms",
		locales: ["en", "bg-BG"],
		acceptanceRequired: true,
		contentHash:
			"5aeaeda2cd72db1925a9131c9bc0a5506251e80ca900064c78cc33e841f9ebbb",
		source: "packages/legal/src/pages/terms.tsx",
		whatChanged: {
			en: "What changed: if we raise your plan’s price or take away something it includes, we email you at least 30 days ahead, the change starts at your first renewal after that, and you can cancel before it. We switch off a paid feature for your organization only in the cases the Terms list, such as abuse or a security incident, and we email the owners when we do.",
			bg: "Какво е променено: ако повишим цената на плана Ви или премахнем нещо, което той включва, Ви уведомяваме по имейл най-малко 30 дни предварително, промяната започва от първото Ви подновяване след това и можете да прекратите абонамента преди него. Изключваме платена функция за Вашата организация само в случаите, изброени в Общите условия, например при злоупотреба или инцидент със сигурността, и уведомяваме собствениците по имейл, когато го направим.",
		},
	},
	{
		id: "privacy",
		title: "Privacy Policy",
		// Bumped when transactional email moved from Resend to Amazon SES (eu-central-1) on 2026-11-21,
		// and again on 2026-11-24 when card purchases moved to Paddle, an independent controller: the
		// billing section and section 4 name who receives payment data.
		// Bumped again for the end of Paddle (2026-12-01 decision): Alethia is the controller of the
		// billing data of a card purchase, Stripe is its processor (and an independent controller for
		// its own fraud and AML duties), the NRA reporting duty is a legal-obligation purpose, and the
		// retention of фактури and accounting records is stated as 10 years (Accountancy Act).
		// Bumped for release emails (founder, 2026-12-03): account holders get one email per official
		// release by default, on legitimate interests with an objection in settings and in every email;
		// visitors who subscribe on /releases do so by consent (double opt-in); SES keeps the list in
		// eu-central-1 and the opt-out is kept so nobody is added again. A new purpose for every
		// account holder is a material change, so it is a NEW version: 2026-12-03 was already
		// published (promotion #8597), and its bytes stay pinned to that version.
		// Bumped with the beta Terms (LEG-L2, #6949): section 1 says which clouds are federated, that a
		// non-federated cloud's token and connector API keys are stored encrypted, and lists AI
		// assistant conversations with the project context sent with them — the two findings the
		// register (docs/legal/legal-set.json) held against the sealed 2026-12-04 text.
		version: "2026-12-07",
		effectiveDate: "2026-12-07",
		path: "/privacy",
		// "bg-BG" since 2026-12-09: the Bulgarian translation is a separate module
		// (`pages/privacy.bg.tsx`) rendered as the page's #bg section, so the sealed source and this
		// hash are unchanged.
		locales: ["en", "bg-BG"],
		acceptanceRequired: false,
		contentHash:
			"0b904c4ad739828d594f742943f07552ca2b72d934d8b61359a999bfe9747460",
		source: "packages/legal/src/pages/privacy.tsx",
	},
	{
		id: "cookies",
		title: "Cookie Notice",
		version: "2026-08-12",
		effectiveDate: "2026-08-12",
		path: "/cookies",
		// "bg-BG" since 2026-12-09: the Bulgarian translation is a separate module
		// (`pages/cookies.bg.tsx`) rendered as the page's #bg section, so the sealed source and this
		// hash are unchanged.
		locales: ["en", "bg-BG"],
		acceptanceRequired: false,
		contentHash:
			"4281a0b6539953390d67beebf34ed615e5272ed9c0b211adba6e01cbb449dae1",
		source: "packages/legal/src/pages/cookies.tsx",
	},
	{
		id: "imprint",
		title: "Company information",
		// 2026-12-03 (first sealed as 2026-12-31): adds the NRA e-shop registration number (Наредба Н-18), rendered from
		// LEGAL_ENTITY.eShopRegistrationNumber. While that is null the line is not rendered at all
		// (explainer item 22); the NRA issued the number on 2026-12-09, so the line now renders.
		version: "2026-12-03",
		effectiveDate: "2026-12-03",
		path: "/imprint",
		locales: ["en", "bg-BG"],
		acceptanceRequired: false,
		contentHash:
			"484cb09b0535dffcdcdf8430f8b6685fa86850abb10e87710f912cdca2dc7a3b",
		source: "packages/legal/src/pages/imprint.tsx",
	},
	{
		id: "consumer-rights",
		title: "Consumer rights",
		// Sealed by the maintainer's legal review of 2026-11-23 (#7351): the console withdrawal control
		// is named, the owed-refund sentence added, and the Bulgarian section (#bg) written, so the
		// one hash pins both languages. A `consumer` paid-market cell needs this seal
		// (paid-markets.ts, condition 3). Bumped on 2026-11-24 (lane L6a) in both languages: Paddle is
		// named as the seller of card purchases, withdrawal can go through Paddle or us, and the
		// voluntary money-back of the Refund Policy replaces "no discretionary refunds".
		// Bumped on 2026-12-03 (first sealed as 2026-12-31) for the end of Paddle (2026-12-01 decision), in both languages: Alethia
		// is the seller and the contracting party, Stripe is named as payment processor only, prices
		// are shown excluding VAT with the total including VAT shown before the order, the
		// confirmation carries the фактура, the immediate-start request is described, and the
		// refund is issued through Stripe with a credit note. MOR_MARKETS is no longer a route to
		// consumers; a `consumer` direct-sale cell needs this seal.
		// Re-sealed under the same version before it took effect (explainer items 15-25): both
		// languages add the model withdrawal form (Directive 2011/83/EU Annex I(B)) with our details
		// filled in, the VAT-inclusive consumer price shown beside each list price, that plans, usage
		// and AI credit packs are services, and that the credit note is emailed.
		// Bumped on 2026-12-15 (founder ruling 2026-12-15), in both languages, for consumers in other
		// EU countries: "If something goes wrong" says the General Conciliation Commission, Sofia, also
		// hears consumers living in another EU country (ЗЗП чл. 182, ал. 2), that we say in writing
		// whether we agree to use it when a complaint is not resolved (ЗЗП чл. 181н, ал. 3), names the
		// European Consumer Centres (ECC Bulgaria and the ECC-Net list) as free help that is not an ADR
		// body, and gives the ODR platform's dates (Regulation (EU) 2024/3228). New information on a
		// published page is a new version: the 2026-12-03 bytes stay pinned to their version. The page
		// takes no acceptance, so nobody is asked to re-accept.
		version: "2026-12-15",
		effectiveDate: "2026-12-15",
		path: "/consumer-rights",
		locales: ["en", "bg-BG"],
		acceptanceRequired: false,
		contentHash:
			"46b39ac3b749f6da2b56e0c3b8af92ea9bf22fe9a41ec05b1df321928d543d93",
		source: "packages/legal/src/pages/consumer-rights.tsx",
	},
];

/**
 * The exact strings the console's acceptance gate renders.
 *
 * Exported so the e2e fixture that walks the gate locates the control by CONSTANT rather than by a
 * literal it keeps in step by hand. That is not a style preference — #2371 relabelled the consent
 * buttons and the hero path's hard-coded locator broke silently, with a timeout deep in an unrelated
 * step as the first anyone knew. `CONSENT_LABELS` exists for the same reason; this is its sibling
 * for the clickwrap, and it must stay a plain string map so a Playwright spec can import it.
 */
export const ACCEPTANCE_LABELS = {
	/** The submit button, inert until the box is ticked. */
	submit: "Accept and continue",
	/** The start of the checkbox label — the locator matches on this prefix. */
	checkboxPrefix: "I have read and accept",
} as const;
