// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Heading, Link, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { text } from "@repo/email/components/theme";
import { type ConsumerLocale, WITHDRAWAL_PERIOD_DAYS } from "@repo/legal/commerce";
import type { ReactNode } from "react";
import { BillingLegal, Callout, SummaryTable } from "./billing-shared";

export interface OrderConfirmationEmailProps {
	orgName: string;
	/** What was bought, as the product names it. */
	productLabel: string;
	/** Total charged, tax-inclusive, already formatted, e.g. "€120.00". */
	totalLabel: string;
	/** Which regime applies. Consumer orders carry the statutory rights below. */
	capacity: "consumer" | "organization";
	/** Whether it renews, and the notice to stop it. */
	renewsAutomatically: boolean;
	renewalLabel?: string;
	/** Terms version in force at the order, e.g. "2026-08-24". */
	termsVersion: string;
	/** Last day of the statutory withdrawal period — consumer orders only. */
	withdrawalEndsLabel?: string;
	consumerRightsUrl?: string;
	billingUrl?: string;
	/** The model withdrawal form (CRD Annex I(B); ЗЗП Приложение № 6) on the Consumer rights page. */
	withdrawalFormUrl?: string;
	/**
	 * The language of the whole email: `bg-BG` for a consumer whose billing country is BG
	 * (`consumerLocaleFor` in `@repo/legal/commerce`, the rule the checkout uses), `en` otherwise.
	 */
	locale?: ConsumerLocale;
}

/** The subject line, per language. */
export const SUBJECT = {
	en: "Your Alethia order",
	"bg-BG": "Вашата поръчка в Alethia",
} as const satisfies Record<ConsumerLocale, string>;

/** The subject line for an order confirmation addressed in `locale`. */
export function subject(locale: ConsumerLocale = "en"): string {
	return SUBJECT[locale];
}

/**
 * The Bulgarian LEGAL sentences, each copied verbatim from Bulgarian text already in the repo. None is
 * written here: tests/lib/email/order-confirmation.test.ts reads the named source file and fails if a
 * sentence (or each part either side of a link) stops appearing in it. A sentence that carries a link
 * is split into `before` / `link` / `after`, as the source splits it around its `<Link>`.
 *
 * Sources:
 *   · terms §13 = packages/legal/src/pages/terms.tsx, section `#bg`, "13. Приложимо право, спорове и
 *     потребители".
 *   · terms §5 = the same file, `#bg`, "Подновяване и прекратяване".
 *   · consumer-rights = packages/legal/src/pages/consumer-rights.tsx, section `#bg`.
 */
export const BG_LEGAL_SENTENCES = {
	/** terms §13. */
	right: `Ако поръчвате като потребител, имате законово право да се откажете от договора в срок от ${WITHDRAWAL_PERIOD_DAYS} дни, без да посочвате причина.`,
	/** terms §13. */
	immediateStart:
		"Услугата започва веднага щом поръчате: при плащането изрично поисквате това и потвърждавате, че разбирате, че ще платите за частта, предоставена преди отказа.",
	/** consumer-rights, "Какво Ви струва отказът" (the first list item; its lead is bold on the page). */
	proportional:
		"Ако се откажете, заплащате само частта от услугата, предоставена преди отказа — изчислена ден по ден спрямо платения период — а останалото Ви възстановяваме.",
	/** consumer-rights, "Право на отказ в срок от 14 дни". */
	toldBefore: "Казваме Ви какво ще получите обратно, преди отказът да породи действие.",
	/** terms §13; the link is the model withdrawal form. */
	howToWithdraw: {
		before: "Можете да се откажете, като ни пишете, от настройките за плащане в конзолата или със",
		link: "стандартния формуляр за отказ",
		after: ".",
	},
	/** terms §13; the link is the Consumer rights page. */
	fullDetails: {
		before: "Пълните подробности, включително къде да отнесете спор, са на страницата",
		link: "Права на потребителите",
		after: ".",
	},
	/** terms §5, "Подновяване и прекратяване"; the link is billing settings. */
	cancelAnyTime: {
		before: "Можете да прекратите абонамента по всяко време от",
		link: "настройките за плащане в конзолата",
		after: ".",
	},
	/** terms §5, "Подновяване и прекратяване". */
	cancelEffect:
		"Прекратяването спира следващото подновяване, а достъпът продължава до края на вече платения период.",
} as const;

/** The links a withdrawal/cancellation paragraph points at. */
interface CopyLinks {
	consumerRightsUrl: string;
	withdrawalFormUrl: string;
	billingUrl: string;
}

/** Every word the email shows, in one language. */
interface OrderConfirmationCopy {
	preview: (productLabel: string, totalLabel: string) => string;
	eyebrow: string;
	heading: string;
	intro: { before: string; after: string };
	productLabel: string;
	totalLabel: string;
	renewsLabel: string;
	renewsAutomatically: string;
	doesNotRenew: string;
	termsVersionLabel: string;
	buyingAsLabel: string;
	consumer: string;
	organization: string;
	withdrawalLabel: string;
	withdrawal: (endsLabel: string, links: CopyLinks) => ReactNode;
	cancellingLabel: string;
	cancelling: (links: CopyLinks) => ReactNode;
}

/** `{before} <Link>{link}</Link>{after}` — a sentence split around its link. */
function linked(parts: { before: string; link: string; after: string }, href: string): ReactNode {
	return (
		<>
			{parts.before} <Link href={href}>{parts.link}</Link>
			{parts.after}
		</>
	);
}

/**
 * The email's words per language. English is the text #8519 shipped, unchanged. In Bulgarian the
 * functional words (labels, eyebrow, heading, subject, the intro) are translated here; every legal
 * sentence is {@link BG_LEGAL_SENTENCES}. The English "There is no refund for the unused part." has no
 * Bulgarian counterpart in the sealed texts, so the Bulgarian cancellation paragraph omits it.
 */
export const COPY: Readonly<Record<ConsumerLocale, OrderConfirmationCopy>> = {
	en: {
		preview: (product, total) => `Your Alethia ${product} order — ${total}.`,
		eyebrow: "Order confirmed",
		heading: "Keep this confirmation.",
		intro: {
			before: "This confirms your order for",
			after: ". It records what you bought, what you paid, and the rights that apply — keep it.",
		},
		productLabel: "Product",
		totalLabel: "Total paid (incl. tax)",
		renewsLabel: "Renews",
		renewsAutomatically: "Automatically, until cancelled",
		doesNotRenew: "No — this does not renew",
		termsVersionLabel: "Terms version",
		buyingAsLabel: "Buying as",
		consumer: "An individual (consumer)",
		organization: "An organization",
		withdrawalLabel: `Your ${WITHDRAWAL_PERIOD_DAYS}-day right to withdraw`,
		withdrawal: (endsLabel, links) => (
			<>
				You can withdraw from this contract until <strong>{endsLabel}</strong>, without giving a
				reason.{" "}
				Because you asked us to start straight away and confirmed you understood the consequence,
				you would pay only for the part supplied before you withdraw — we show you the exact amount
				before you confirm.{" "}
				Withdraw from billing settings, or read the full details at {links.consumerRightsUrl}.{" "}
				To withdraw in writing instead, you can use the model withdrawal form at{" "}
				{links.withdrawalFormUrl}.
			</>
		),
		cancellingLabel: "Cancelling later",
		cancelling: (links) => (
			<>
				Cancelling stops the next renewal and your access continues to the end of the period you
				have already paid for. There is no refund for the unused part. Manage it at{" "}
				{links.billingUrl}.
			</>
		),
	},
	"bg-BG": {
		preview: (product, total) => `Вашата поръчка на Alethia ${product} — ${total}.`,
		eyebrow: "Поръчката е потвърдена",
		heading: "Запазете това потвърждение.",
		intro: {
			before: "Това потвърждава поръчката Ви за",
			after:
				". То съдържа какво сте купили, колко сте платили и правата, които се прилагат — запазете го.",
		},
		productLabel: "Продукт",
		totalLabel: "Общо платено (с ДДС)",
		renewsLabel: "Подновяване",
		renewsAutomatically: "Автоматично, до прекратяване",
		doesNotRenew: "Не — не се подновява",
		termsVersionLabel: "Версия на Общите условия",
		buyingAsLabel: "Купувате като",
		consumer: "Физическо лице (потребител)",
		organization: "Организация",
		// The Consumer rights page's own heading for this section (#bg).
		withdrawalLabel: `Право на отказ в срок от ${WITHDRAWAL_PERIOD_DAYS} дни`,
		withdrawal: (endsLabel, links) => (
			<>
				{BG_LEGAL_SENTENCES.right} Срок за отказ: до <strong>{endsLabel}</strong>.{" "}
				{BG_LEGAL_SENTENCES.immediateStart} {BG_LEGAL_SENTENCES.proportional}{" "}
				{BG_LEGAL_SENTENCES.toldBefore}{" "}
				{linked(BG_LEGAL_SENTENCES.howToWithdraw, links.withdrawalFormUrl)}{" "}
				{linked(BG_LEGAL_SENTENCES.fullDetails, links.consumerRightsUrl)}
			</>
		),
		cancellingLabel: "Прекратяване",
		cancelling: (links) => (
			<>
				{linked(BG_LEGAL_SENTENCES.cancelAnyTime, links.billingUrl)} {BG_LEGAL_SENTENCES.cancelEffect}
			</>
		),
	},
};

/**
 * The DURABLE CONFIRMATION a consumer must receive on a distance contract (CRD art. 8(7)).
 *
 * "Durable" is what makes this an email rather than a toast: the consumer must be able to keep it,
 * unchanged, and read it back later. That also decides what it contains — the confirmation is where
 * the pre-contractual information becomes something they hold, so the total, the renewal terms, the
 * document version and the withdrawal position all have to be IN it rather than linked from it.
 *
 * A consumer order always starts straight away: since #8434 checkout refuses a consumer who has not
 * requested immediate performance and acknowledged its consequence (lib/billing/immediate-start.ts),
 * so the withdrawal block states that position and has no "you asked us to wait" form.
 *
 * The withdrawal block renders for a consumer only. An organization purchase carries no statutory
 * withdrawal right, and telling a business it has one would be a promise we then could not keep
 * consistently.
 *
 * LANGUAGE. A consumer whose billing country is BG gets the whole email in Bulgarian (ЗЗП: contract
 * information in Bulgarian); everyone else gets English. The words live in {@link COPY}.
 */
export function OrderConfirmationEmail({
	orgName,
	productLabel,
	totalLabel,
	capacity,
	renewsAutomatically,
	renewalLabel,
	termsVersion,
	withdrawalEndsLabel,
	consumerRightsUrl = "https://alethialabs.io/consumer-rights",
	billingUrl = "https://alethialabs.io/dashboard/settings/billing",
	withdrawalFormUrl = "https://alethialabs.io/consumer-rights#withdrawal-form",
	locale = "en",
}: OrderConfirmationEmailProps) {
	const copy = COPY[locale];
	const links = { consumerRightsUrl, withdrawalFormUrl, billingUrl };
	const isConsumer = capacity === "consumer";
	return (
		<EmailLayout preview={copy.preview(productLabel, totalLabel)} legal={<BillingLegal />}>
			<Text className="a-text-3" style={text.eyebrow}>
				{copy.eyebrow}
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				{copy.heading}
			</Heading>
			<Text className="a-text-2" style={text.body}>
				{copy.intro.before} <strong>{orgName}</strong>
				{copy.intro.after}
			</Text>

			<SummaryTable
				rows={[
					{ label: copy.productLabel, value: `Alethia ${productLabel}` },
					{ label: copy.totalLabel, value: totalLabel, strong: true },
					{
						label: copy.renewsLabel,
						value: renewsAutomatically
							? (renewalLabel ?? copy.renewsAutomatically)
							: copy.doesNotRenew,
					},
					{ label: copy.termsVersionLabel, value: termsVersion },
					{
						label: copy.buyingAsLabel,
						value: isConsumer ? copy.consumer : copy.organization,
					},
				]}
			/>

			{isConsumer && withdrawalEndsLabel ? (
				<Callout label={copy.withdrawalLabel}>{copy.withdrawal(withdrawalEndsLabel, links)}</Callout>
			) : null}

			<Callout label={copy.cancellingLabel}>{copy.cancelling(links)}</Callout>
		</EmailLayout>
	);
}

OrderConfirmationEmail.PreviewProps = {
	orgName: "Acme Cloud",
	productLabel: "Pro",
	totalLabel: "€120.00",
	capacity: "consumer",
	renewsAutomatically: true,
	renewalLabel: "Monthly, until cancelled",
	termsVersion: "2026-08-24",
	withdrawalEndsLabel: "Sep 7, 2026",
} satisfies OrderConfirmationEmailProps;

export default OrderConfirmationEmail;
