// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CURRENT_LEGAL_OPERATOR } from "@repo/legal/entity";
import type { SecurityLedgerRow, SecurityPageText, SecurityRelatedLink } from "./security-text";

/*
 * The Bulgarian text of the public security page.
 *
 * A SEPARATE FILE ON PURPOSE, like `privacy.bg.tsx`: `security-text.ts` is the English source that
 * `scripts/check-legal-set.mjs` reads (its displayed date and the AWS row the register quotes), so
 * the English words stay where that guard reads them and are not touched by a translation. A
 * change to the English page is a change to this file in the same edit; the shape is the same type,
 * `SecurityPageText`, and `security-text.bg.test.ts` checks that both say the same things in the
 * same order — the same clouds, which of them store nothing, the same links and the same address.
 *
 * Formal register („Вие“), like the Bulgarian legal translations: this page makes security claims.
 */

/** The page's displayed date, in Bulgarian. The English page's date is the source. */
const LAST_UPDATED_BG = "Последна актуализация · 22 ноември 2026 г.";

/** The ledger, cloud by cloud, in the English page's order. Cloud and service names stay as named. */
const LEDGER_BG: readonly SecurityLedgerRow[] = [
	{ cloud: "AWS", access: "Краткотрайна роля, поемана за всяка задача (OIDC)", stored: "Нищо", holdsNothing: true, revoke: "Изтрийте IAM ролята" },
	{ cloud: "Google Cloud", access: "Workload Identity Federation за всяка задача", stored: "Нищо", holdsNothing: true, revoke: "Премахнете връзката (binding)" },
	{ cloud: "Azure", access: "Федеративни идентификационни данни (federated credential) върху Вашата managed identity", stored: "Нищо", holdsNothing: true, revoke: "Изтрийте федеративните идентификационни данни" },
	{ cloud: "Hetzner", access: "API токен с ограничен обхват (Hetzner не поддържа федерация)", stored: "Криптиран в покой; никога при собствен (self-managed) runner", holdsNothing: false, revoke: "Отменете токена" },
];

/** The related documents, in the English page's order and to the same pages. */
const RELATED_BG: readonly SecurityRelatedLink[] = [
	{ label: "Споразумение за обработване на данни (DPA)", href: "/legal/dpa" },
	{ label: "Подизпълнители", href: "/legal/subprocessors" },
	{ label: "Политика за поверителност", href: "/privacy" },
	{ label: "Политика за бисквитките", href: "/cookies" },
	{ label: "Политика за допустимо използване", href: "/acceptable-use" },
	{ label: "Собствен хостинг", href: "/open-source" },
];

/** The public security page in Bulgarian — the same statements as `SECURITY_PAGE`, in the same order. */
export const SECURITY_PAGE_BG: SecurityPageText = {
	metadata: {
		title: "Сигурност",
		description:
			"Идентификационните данни, които Alethia съзнателно никога не държи: какво точно се съхранява за AWS, Google Cloud, Azure и Hetzner, как Alethia получава достъп и как го отнемате. Не твърдим, че имаме сертификация; уязвимостите се съобщават на security@alethialabs.io.",
	},
	statement: {
		lead: "Идентификационните данни, които съзнателно никога не държим.",
		rest: "Ето какво точно съхранява Alethia за всеки облак и какво не.",
	},
	ledger: {
		label: "Какво съхранява Alethia, облак по облак",
		caption: "Какво съхранява Alethia за всеки облак, как получава достъп и как го отнемате",
		columns: ["Облак", "Как Alethia получава достъп", "Съхранявано от Alethia", "Как го отнемате"],
		rows: LEDGER_BG,
	},
	cards: [
		{
			label: "Какво все пак държим",
			body: [
				"Ключа за подписване на нашия доставчик на идентичност: частната му половина никога не напуска control plane, а публичните ключове са публикувани. Държим и идентификационните данни, които ни предоставяте за git доставчика и за конекторите, които решите да свържете.",
			],
		},
		{
			label: "Сертификации",
			body: [
				"Към момента нямаме SOC 2 или ISO 27001 и няма да твърдим обратното. Вместо това кодът е отворен и можете да го проверите сами.",
			],
		},
		{
			label: "Съобщете за уязвимост",
			body: [
				{ text: "security@alethialabs.io", href: "mailto:security@alethialabs.io" },
				" — потвърждаваме получаването в срок до пет работни дни.",
			],
		},
	],
	related: {
		label: "Свързани документи",
		lastUpdated: LAST_UPDATED_BG,
		links: RELATED_BG,
		note: [
			`Тази страница описва Услугата така, както се предоставя от ${CURRENT_LEGAL_OPERATOR}. Тя описва архитектурата и не е гаранция; обвързващите ангажименти са в `,
			{ text: "Общите условия", href: "/terms" },
			" и в DPA.",
		],
	},
};
