// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { PAID_MARKETS, WITHDRAWAL_PERIOD_DAYS } from "@repo/legal/commerce";
import { CURRENT_LEGAL_OPERATOR, LEGAL_ENTITY } from "@repo/legal/entity";
import { PAID_AI_PLANS, planMeta } from "@repo/plan-catalog";
import type { Metadata } from "next";
import Link from "next/link";
import { LegalShell } from "@/components/legal/legal-shell";

export const metadata: Metadata = {
	title: "Refund policy",
	description:
		"When Alethia refunds a payment, how to ask for one, and who processes it.",
};

/**
 * The money-back window this policy promises, in days.
 *
 * A COMMERCIAL promise, deliberately not `WITHDRAWAL_PERIOD_DAYS`: that constant is the statutory
 * consumer withdrawal period and feeds the withdrawal accounting. The two happen to be equal today;
 * reusing one for the other would let a change to either silently rewrite the other.
 */
const MONEY_BACK_DAYS = 14;

/** Joins names as "A, B and C" (or, with `and` = "и", "A, B и C" for the Bulgarian section). */
function listOf(names: readonly string[], and = "and"): string {
	if (names.length <= 1) return names.join("");
	return `${names.slice(0, -1).join(", ")} ${and} ${names[names.length - 1]}`;
}

/**
 * The public refund policy: what is refunded, how to ask, and who processes the refund.
 *
 * DERIVED where a value already has a home. The plan names come from `@repo/plan-catalog`, the
 * support address and operator from `@repo/legal/entity`, and whether anything is on sale at all
 * from `PAID_MARKETS` — the same gate the checkout reads — so the page is true before launch and
 * stays true after it without an edit.
 *
 * TWO LANGUAGES. The Bulgarian section (`#bg`) says what the English says, for consumers in
 * Bulgaria, as on the Consumer rights page; it is the same policy, not a second one.
 */
export default function RefundPolicyPage() {
	const onSale = PAID_MARKETS.length > 0;
	const planNames = [planMeta("pro").name, ...PAID_AI_PLANS.map((plan) => plan.name)];
	const subscriptionPlans = listOf(planNames);
	const subscriptionPlansBg = listOf(planNames, "и");
	const support = (
		<a href={`mailto:${LEGAL_ENTITY.supportEmail}`}>{LEGAL_ENTITY.supportEmail}</a>
	);

	return (
		<LegalShell title="Refund policy" lastUpdated="December 31, 2026">
			<p>
				This policy explains when we refund a payment for Alethia, how to ask
				for a refund, and how the money gets back to you. It is written to be
				read once and acted on, so each kind of purchase has its own section.
			</p>

			{!onSale && (
				<>
					<h2>Paid plans are not yet on sale</h2>
					<p>
						{CURRENT_LEGAL_OPERATOR} has not yet opened paid plans in any
						country, so we do not currently take payment and there is nothing to
						refund. Community remains free, and the Pro trial requires no card.
						This policy is published now so the terms are on the record before
						any money changes hands, and it applies from the first paid order.
					</p>
				</>
			)}

			<h2>What this policy covers</h2>
			<p>It covers every purchase of a paid Alethia plan:</p>
			<ul>
				<li>subscriptions to {subscriptionPlans}, billed monthly or annually;</li>
				<li>
					metered runner minutes used beyond the amount your plan includes; and
				</li>
				<li>prepaid credit packs.</li>
			</ul>

			<h2>Who refunds you</h2>
			<p>
				{CURRENT_LEGAL_OPERATOR} sells every card purchase, so we decide and
				issue every refund. Card payments, and their refunds, are processed for
				us by Stripe, our payment processor. For each refund we also issue a
				credit note (кредитно известие) that corrects the invoice (фактура) for
				the payment, and we email it to you when we issue it.
			</p>
			<p>
				Enterprise contracts paid by bank transfer are governed by their order
				form or contract, which sets out its own refund terms.
			</p>

			<h2>{MONEY_BACK_DAYS}-day money-back</h2>
			<p>
				If Alethia is not right for you, ask within {MONEY_BACK_DAYS} days of
				your first payment for a subscription and we refund it in full. The same
				applies within {MONEY_BACK_DAYS} days of an annual renewal. You do not
				have to give a reason.
			</p>

			<h2>Monthly renewals</h2>
			<p>
				Monthly renewals are not refunded. You can cancel at any time from the
				billing settings in the console. Your plan then stays active until the
				end of the period you have already paid for, and you are not charged
				again.
			</p>

			<h2>Prepaid credit packs</h2>
			<p>
				A credit pack is refundable within {MONEY_BACK_DAYS} days of purchase if
				none of it has been used. A pack that has been partly used is not
				refunded.
			</p>

			<h2>Usage and overage charges</h2>
			<p>
				Charges for runner minutes beyond the amount your plan includes pay for
				work that has already run, so they are not refundable — except where the
				charge is a billing error, which we always correct.
			</p>

			<h2>Billing errors and duplicate charges</h2>
			<p>
				If you were charged the wrong amount, charged twice, or charged for
				something you did not order, we refund the incorrect charge in full,
				whenever you tell us.
			</p>

			<h2>How to ask for a refund</h2>
			<p>
				Write to us at {support} with the email address on your account and,
				if you have it, the number of the invoice (фактура) for the payment.
			</p>

			<h2>How you get your money back</h2>
			<p>
				Refunds go back to the card you paid with. The refund includes the VAT
				you paid on the refunded amount. How long they take
				to appear depends on your card issuer or bank — typically 5 to 10
				business days after the refund is issued.
			</p>

			<h2>If you are a consumer</h2>
			<p>
				If you buy as an individual in the EU, nothing in this policy
				limits your statutory rights. In particular, you have a{" "}
				{WITHDRAWAL_PERIOD_DAYS}-day right to withdraw from the contract, and
				what withdrawing costs you if you asked the service to start straight
				away is set out on the <Link href="/consumer-rights">Consumer rights</Link>{" "}
				page.
			</p>
			<section id="bg" lang="bg">
				<h2>Политика за възстановяване на суми (на български език)</h2>
				<p>
					Тази политика обяснява кога възстановяваме плащане за Alethia, как да
					поискате възстановяване и как парите се връщат при Вас. Написана е така,
					че да се прочете веднъж и да може да се действа по нея, затова всеки вид
					покупка има свой раздел.
				</p>

				{!onSale && (
					<>
						<h3>Платените планове все още не се продават</h3>
						<p>
							{CURRENT_LEGAL_OPERATOR} все още не предлага платени планове в нито
							една държава, затова в момента не приемаме плащания и няма какво да
							бъде възстановено. Community остава безплатен, а пробният период на
							Pro не изисква карта. Политиката е публикувана сега, за да бъдат
							условията оповестени, преди да бъдат платени каквито и да е суми, и се
							прилага от първата платена поръчка.
						</p>
					</>
				)}

				<h3>Какво обхваща тази политика</h3>
				<p>Тя обхваща всяка покупка на платен план на Alethia:</p>
				<ul>
					<li>
						абонаменти за {subscriptionPlansBg}, таксувани месечно или годишно;
					</li>
					<li>
						минути на runner, използвани над количеството, включено в плана Ви; и
					</li>
					<li>предплатени пакети кредити.</li>
				</ul>

				<h3>Кой Ви възстановява сумата</h3>
				<p>
					{CURRENT_LEGAL_OPERATOR} продава всяка покупка с карта, затова ние
					решаваме за всяко възстановяване и го извършваме. Плащанията с карта и
					възстановяванията по тях се обработват за нас от Stripe, нашия доставчик
					на платежни услуги. За всяко възстановяване издаваме и кредитно известие,
					което коригира фактурата за плащането, и Ви го изпращаме по имейл, когато
					го издадем.
				</p>
				<p>
					Договорите Enterprise, които се плащат по банков път, се уреждат от
					своята поръчка или договор, в които са посочени собствените им условия
					за възстановяване.
				</p>

				<h3>Връщане на парите в срок от {MONEY_BACK_DAYS} дни</h3>
				<p>
					Ако Alethia не е подходящ за Вас, поискайте в срок от {MONEY_BACK_DAYS}{" "}
					дни от първото плащане по абонамент и ще Ви го възстановим изцяло. Същото
					важи в срок от {MONEY_BACK_DAYS} дни от годишно подновяване. Не е
					необходимо да посочвате причина.
				</p>

				<h3>Месечни подновявания</h3>
				<p>
					Месечните подновявания не се възстановяват. Можете да прекратите
					абонамента по всяко време от настройките за плащане в конзолата. Планът
					Ви остава активен до края на вече платения период и не Ви таксуваме
					отново.
				</p>

				<h3>Предплатени пакети кредити</h3>
				<p>
					Пакет кредити се възстановява, ако го поискате в срок от{" "}
					{MONEY_BACK_DAYS} дни от покупката и нищо от него не е използвано.
					Частично използван пакет не се възстановява.
				</p>

				<h3>Такси за използване и за превишение</h3>
				<p>
					Таксите за минути на runner над количеството, включено в плана Ви,
					заплащат работа, която вече е извършена, затова не се възстановяват —
					освен ако таксата е грешка в таксуването, която винаги коригираме.
				</p>

				<h3>Грешки в таксуването и двойни плащания</h3>
				<p>
					Ако сте таксувани с грешна сума, таксувани два пъти или таксувани за
					нещо, което не сте поръчали, възстановяваме изцяло неправилната такса,
					когато и да ни уведомите.
				</p>

				<h3>Как да поискате възстановяване</h3>
				<p>
					Пишете ни на {support}, като посочите имейл адреса на акаунта си и, ако
					го имате, номера на фактурата за плащането.
				</p>

				<h3>Как получавате парите си обратно</h3>
				<p>
					Сумите се възстановяват по картата, с която сте платили.
					Възстановяването включва и ДДС, платен върху възстановената сума. Колко
					време отнема, докато сумата се появи, зависи от издателя на картата или
					от банката Ви — обикновено от 5 до 10 работни дни след възстановяването.
				</p>

				<h3>Ако сте потребител</h3>
				<p>
					Ако купувате като физическо лице в ЕС, нищо в тази политика не
					ограничава законовите Ви права. По-специално имате право да се откажете
					от договора в срок от {WITHDRAWAL_PERIOD_DAYS} дни, а какво Ви струва
					отказът, ако сте поискали услугата да започне веднага, е описано на
					страницата <Link href="/consumer-rights#bg">Права на потребителите</Link>
					.
				</p>
			</section>
		</LegalShell>
	);
}
