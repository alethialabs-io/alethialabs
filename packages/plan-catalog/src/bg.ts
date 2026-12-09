// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bulgarian display text of the plan catalog — for the Bulgarian interface of the pricing page
// and the console (`localizePlan` / `localizeAiPlan` in ./index.ts).
//
// ONLY WORDS live here. Ids, prices, currencies, the per-seat flag, the included credit and every
// number stay in `PLAN_CATALOG` / `AI_PLAN_CATALOG` and are never restated, so a price change is one
// edit and cannot leave a Bulgarian figure behind. Plan and product names (Hobby, Pro, Enterprise,
// AI Plus, Elench) are names, not words, and stay as they are.
//
// The shape mirrors the English entry field for field and list for list: `index.test.ts` fails when
// a Bulgarian list has a different length from its English one, which is how a feature added in
// English and forgotten here is caught.

import { cloudListLabel } from "@repo/cloud-catalog";
import type { AiPlanId, CatalogPlanId, CheckoutFeature, PlanFeatureGroup } from "./index";

/** The words of one plan entry. */
export interface PlanText {
	readonly tagline: string;
	readonly priceLabel: string;
	readonly highlights: readonly string[];
	readonly included: readonly PlanFeatureGroup[];
	readonly checkoutFeatures?: readonly CheckoutFeature[];
}

/** The words of one AI tier. */
export interface AiPlanText {
	readonly tagline: string;
	readonly priceLabel: string;
	readonly advisor: string;
	readonly highlights: readonly string[];
}

/**
 * The cloud list in Bulgarian: `cloudListLabel` joins with the English "and", which reads wrongly
 * inside a Bulgarian line, so the last " and " becomes „ и “.
 */
function cloudListBg(): string {
	const english = cloudListLabel();
	const at = english.lastIndexOf(" and ");
	return at === -1 ? english : `${english.slice(0, at)} и ${english.slice(at + " and ".length)}`;
}

export const PLAN_TEXT_BG: Readonly<Record<CatalogPlanId, PlanText>> = {
	community: {
		tagline: "Вашите собствени проекти — само за Вас.",
		priceLabel: "Безплатно",
		highlights: ["Неограничен брой лични проекти", "Инфраструктура в няколко облака", "Базов контрол на достъпа (RBAC)"],
		included: [
			{
				label: "Платформа",
				items: [
					"Неограничен брой лични проекти",
					`Инфраструктура в няколко облака (${cloudListBg()})`,
					"Каталог с интеграции",
					"Доставка на приложения чрез GitOps",
				],
			},
			{
				label: "Достъп",
				items: ["Вградени роли", "Само за Вас — един потребител"],
			},
		],
	},
	pro: {
		tagline: "Работете заедно в обща организация.",
		priceLabel: "$20 / място / мес.",
		highlights: ["Организации и екипи", "Покани за колеги", "Общи проекти", "Достъп според ролята"],
		checkoutFeatures: [
			{
				title: "Гъвкав кредит за използване",
				detail: "$20/мес. за минути на runner, таксувани според използването",
				creditSuffix: "/мес. за минути на runner, таксувани според използването",
			},
			{
				title: "Организации и екипи",
				detail: "Поканете колеги с достъп според ролята им",
			},
			{
				title: "Общи проекти",
				detail: "Работете по инфраструктурата заедно с екипа",
			},
			{
				title: "Включени минути на runner",
				detail: "500 управлявани минути за изграждане на месец",
			},
			{
				title: "Приоритетно провизиране",
				detail: "По-висока паралелност и приоритет в опашката",
			},
		],
		included: [
			{
				label: "Съвместна работа",
				items: [
					"Организации и екипи",
					"Неограничен брой поканени колеги",
					"Общи проекти",
					"Достъп до ресурси по екипи",
				],
			},
			{
				label: "Достъп",
				items: [
					"Вградени роли (owner / admin / operator / viewer)",
					"Управление на членовете",
				],
			},
		],
	},
	enterprise: {
		tagline: "Управление, сигурност и мащаб за цялата организация.",
		priceLabel: "Да поговорим",
		highlights: [
			"Всичко от Pro",
			"Персонализирани роли (детайлен RBAC)",
			"SSO / SAML",
			"Експорт на журнала за одит",
			"SLA и отделен екип за поддръжка",
		],
		included: [
			{
				label: "Управление",
				items: ["Персонализирани роли (детайлен RBAC)", "Детайлни политики за достъп"],
			},
			{
				label: "Идентичност",
				items: ["SSO / SAML", "Съпоставяне на групи от IdP към роли", "SCIM провизиране (очаквайте скоро)"],
			},
			{
				label: "Съответствие",
				items: ["Журнал за одит и експорт", "История на действията", "Пакет за съответствие (по SOC2)"],
			},
			{
				label: "Сигурност и съответствие",
				items: ["Удостоверяване без ключове (zero-key)"],
			},
			{
				label: "Поддръжка",
				items: ["Приоритетна поддръжка", "SLA и отделен екип за поддръжка", "Лиценз за самостоятелно хостване"],
			},
		],
	},
};

export const AI_PLAN_TEXT_BG: Readonly<Record<AiPlanId, AiPlanText>> = {
	ai_free: {
		tagline: "Включен във всяко работно пространство.",
		priceLabel: "Безплатно",
		advisor: "Ежедневна помощ от Elench",
		highlights: [
			"AI лимит за сесия и за седмица",
			"Сканиране на хранилища, агент и „Попитай AI“",
			"По-високи лимити по всяко време",
		],
	},
	ai_plus: {
		tagline: "За екипи, които работят с Elench всеки ден.",
		priceLabel: "$20 / мес.",
		advisor: "По-задълбочено планиране и преглед",
		highlights: [
			"Много по-високи лимити за сесия и за седмица",
			"По-задълбочено планиране и преглед при всяка заявка",
			"Допълнителни пакети с кредити, когато Ви трябват",
		],
	},
	ai_max: {
		tagline: "Най-способният ни Elench, с най-много място за работа.",
		priceLabel: "$100 / мес.",
		advisor: "Задълбочен анализ при нужда",
		highlights: [
			"5× лимитите на AI Plus",
			"Задълбочен анализ при нужда за най-трудните промени",
			"Допълнителни пакети с кредити, когато Ви трябват",
		],
	},
};
