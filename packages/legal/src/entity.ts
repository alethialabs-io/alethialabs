// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/** Registered operator and controller for Alethia's hosted services. */
export const LEGAL_ENTITY = {
	tradingName: "Alethia Labs",
	legalName: "ALETHIA LABS",
	legalNameBulgarian: "АЛЕТИЯ ЛАБС",
	legalForm: "Single-member variable capital company",
	legalFormBulgarian: "Еднолично дружество с променлив капитал",
	registrationNumber: "208913663",
	registeredAt: "2026-08-11T17:48:00+03:00",
	status: "active",
	/**
	 * The commerce switch, NOT the registration itself: whether sales are invoiced as a VAT-registered
	 * supplier (the фактура ground, the tax-ID rule, the complimentary Early Access gate). The company
	 * IS registered under ЗДДС чл. 100, ал. 1 from `vatRegisteredFrom` (act served 01.12.2026), but it
	 * makes no supply in 2026 (management VAT tracker, D11), so this flips with paid launch on
	 * 2027-01-01, together with direct card sales through Stripe.
	 */
	vatRegistered: false,
	/** The company's Bulgarian VAT number (BG + ЕИК), shown on the imprint and in the Terms. */
	vatNumber: "BG208913663",
	/** The day the VAT registration took effect: the date the registration act was served. */
	vatRegisteredFrom: "2026-12-01",
	/**
	 * The NRA registration number of the e-shop (Наредба Н-18, Прил. 33), shown on the
	 * imprint. NULL UNTIL THE NRA ISSUES IT: the imprint then omits the line entirely (explainer
	 * item 22), never a guessed number or a "pending" placeholder. Once issued it must equal the deploy's `NRA_ESHOP_NUMBER` (the console's
	 * lib/billing/provider/direct-card.ts), which is what the фактура prints and what switches direct
	 * card checkout on.
	 */
	eShopRegistrationNumber: null,
	jurisdiction: "Bulgaria",
	jurisdictionBulgarian: "България",
	governingLaw: "Bulgaria",
	manager: "Borislav Ventsislavov Borisov",
	managerBulgarian: "Борислав Венциславов Борисов",
	registeredAddress:
		"9 Sirak Skitnik Street, entrance A, floor 4, apartment 7, Slatina District, 1111 Sofia, Bulgaria",
	registeredAddressBulgarian:
		"гр. София 1111, р-н Слатина, ул. Сирак Скитник № 9, вх. А, ет. 4, ап. 7, България",
	contactEmail: "legal@alethialabs.io",
	privacyEmail: "privacy@alethialabs.io",
	securityEmail: "security@alethialabs.io",
	supportEmail: "support@alethialabs.io",
	publicPhoneEnvironmentVariable: "ALETHIA_PUBLIC_PHONE",
	copyrightYears: "2026-present",
	dpa: {
		name: "Commission for Personal Data Protection",
		localName: "Комисия за защита на личните данни (КЗЛД)",
		url: "https://www.cpdp.bg/en/",
	},
};

/** Current service operator; named separately for readable public legal copy. */
export const CURRENT_LEGAL_OPERATOR = LEGAL_ENTITY.legalName;
