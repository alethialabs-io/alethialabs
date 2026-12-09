// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The words of the public site's chrome — the header and the footer — in each language the site
 * is offered in.
 *
 * They live beside the chrome rather than in each app's message catalogue because the chrome is
 * shared: the marketing site and the blog both render `SiteShell`, and one header must not read
 * "Цени" in one zone and "Pricing" in the other. The package takes no i18n dependency for this: an
 * app resolves its language however it does (the marketing site with next-intl) and passes the
 * `locale` to `SiteShell`.
 *
 * English is exactly the text the chrome has always carried.
 */

/** The languages the site chrome is written in. */
export type SiteLocale = "en" | "bg";

/** Every link the chrome shows, by what it points at. */
export type SiteLinkKey =
	| "news"
	| "docs"
	| "enterprise"
	| "pricing"
	| "about"
	| "openSource"
	| "brand"
	| "security"
	| "legal"
	| "contact"
	| "releases"
	| "changelog"
	| "privacy"
	| "terms"
	| "refunds"
	| "imprint"
	| "allLegal";

/** The chrome's words in one language. */
export interface SiteText {
	readonly links: Readonly<Record<SiteLinkKey, string>>;
	readonly company: string;
	readonly dashboard: string;
	readonly tryAlethia: string;
	readonly openMenu: string;
	readonly siteMenu: string;
	readonly navSite: string;
	readonly navPrimary: string;
	readonly navCompany: string;
	readonly navFooter: string;
	readonly home: string;
	readonly opensInNewTab: string;
	readonly footerProduct: string;
	readonly footerUpdates: string;
	readonly footerLegal: string;
	readonly tagline: string;
	/** "Alethia Labs elsewhere" — the label of the social icon row; takes the trading name. */
	readonly elsewhere: (tradingName: string) => string;
}

export const SITE_TEXT: Readonly<Record<SiteLocale, SiteText>> = {
	en: {
		links: {
			news: "News",
			docs: "Docs",
			enterprise: "Enterprise",
			pricing: "Pricing",
			about: "About",
			openSource: "Open source",
			brand: "Brand",
			security: "Security",
			legal: "Legal",
			contact: "Contact",
			releases: "Releases",
			changelog: "Changelog",
			privacy: "Privacy",
			terms: "Terms",
			refunds: "Refunds",
			imprint: "Imprint",
			allLegal: "All legal documents",
		},
		company: "Company",
		dashboard: "Dashboard",
		tryAlethia: "Try Alethia",
		openMenu: "Open menu",
		siteMenu: "Site menu",
		navSite: "Site",
		navPrimary: "Primary",
		navCompany: "Company",
		navFooter: "Footer",
		home: "Alethia Labs home",
		opensInNewTab: "(opens in a new tab)",
		footerProduct: "Product",
		footerUpdates: "Updates",
		footerLegal: "Legal",
		tagline: "Infrastructure, cross-examined.",
		elsewhere: (tradingName) => `${tradingName} elsewhere`,
	},
	bg: {
		links: {
			news: "Новини",
			docs: "Документация",
			enterprise: "Enterprise",
			pricing: "Цени",
			about: "За нас",
			openSource: "Отворен код",
			brand: "Бранд",
			security: "Сигурност",
			legal: "Правна информация",
			contact: "Контакт",
			releases: "Версии",
			changelog: "Списък с промени",
			privacy: "Поверителност",
			terms: "Общи условия",
			refunds: "Възстановяване на суми",
			imprint: "Данни за дружеството",
			allLegal: "Всички правни документи",
		},
		company: "Компания",
		dashboard: "Конзола",
		tryAlethia: "Опитайте Alethia",
		openMenu: "Отвори менюто",
		siteMenu: "Меню на сайта",
		navSite: "Сайт",
		navPrimary: "Основна навигация",
		navCompany: "Компания",
		navFooter: "Навигация в долната част",
		home: "Alethia Labs — начало",
		opensInNewTab: "(отваря се в нов раздел)",
		footerProduct: "Продукт",
		footerUpdates: "Новости",
		footerLegal: "Правна информация",
		// Kept in English on purpose (founder ruling 2026-12-09): no Bulgarian line beat it, and an
		// English tagline is ordinary on Bulgarian tech sites. A literal rendering read as a calque.
		tagline: "Infrastructure, cross-examined.",
		elsewhere: (tradingName) => `${tradingName} в мрежата`,
	},
};
