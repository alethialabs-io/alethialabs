// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	CONSUMER_ADR,
	CONSUMER_PAYMENT_OBLIGATION_LABEL,
	CONSUMER_PAYMENT_OBLIGATION_LABEL_BG,
	PAID_MARKETS,
	WITHDRAWAL_PERIOD_DAYS,
} from "@repo/legal/commerce";
import { CURRENT_LEGAL_OPERATOR, LEGAL_ENTITY } from "@repo/legal/entity";
import type { Metadata } from "next";
import Link from "next/link";
import { LegalShell } from "@/components/legal/legal-shell";

export const metadata: Metadata = {
	title: "Consumer rights",
	description:
		"Your statutory rights when buying Alethia as a consumer: the 14-day withdrawal right, what it costs, and where to take a dispute.",
};

/**
 * Consumer rights for a distance contract, in the words a consumer can act on.
 *
 * DERIVED, not restated. The withdrawal period, the payment-obligation wording, the dispute bodies
 * and whether we can sell to consumers at all all come from `@repo/legal/commerce` — the same module
 * the server-side gate and the withdrawal accounting read. A page that retyped them would be the
 * copy that drifts, and it would drift in the direction of whatever was easiest to write.
 *
 * TWO LANGUAGES, ONE SEAL. The Bulgarian section (`#bg`) says what the English says, for buyers in
 * Bulgaria (ЗЗП art. 52a and the Bulgarian-language rule for consumer information). Both halves are
 * in this one file, so the hash in `LEGAL_DOCUMENTS` covers both, and the withdrawal acknowledgement
 * email quotes sentences from each verbatim (tests/lib/email/withdrawal-acknowledgement.test.ts in
 * the console).
 *
 * THE MODEL WITHDRAWAL FORM (Directive 2011/83/EU Annex I(B); ЗЗП Приложение № 6) is reproduced in
 * both languages with our name, registered address and email filled in from `LEGAL_ENTITY`, so a
 * change of address reaches the form without an edit here. The Terms link to it at
 * `#withdrawal-form`.
 */
export default function ConsumerRightsPage() {
	const sellsToConsumers = PAID_MARKETS.some((c) => c.capacity === "consumer");

	return (
		<LegalShell title="Consumer rights" lastUpdated="December 15, 2026">
			<p>
				This page is for people buying Alethia as an individual, outside a trade,
				business or profession. If you are buying on behalf of a company, these
				statutory rights do not apply to you — your{" "}
				<Link href="/terms">Terms of Service</Link> govern instead. We ask which
				you are at the point of purchase and never guess, because the answer
				changes which law applies.
			</p>

			{!sellsToConsumers && (
				<>
					<h2>We are not currently selling to consumers</h2>
					<p>
						{CURRENT_LEGAL_OPERATOR} has not yet opened paid plans to individuals
						in any country, so we do not currently take payment from
						individuals. Community
						remains free and
						unlimited in time, and the Pro trial requires no card. This page
						describes the rights that will apply when consumer sales open, and
						it is published now so those rights are on the record before any
						money changes hands rather than after.
					</p>
				</>
			)}

			<h2>Before you order</h2>
			<p>
				Our price lists show prices for business buyers, excluding VAT. Next
				to each price we also show the price including VAT that you
				pay as a consumer in the European Union. Before you order, the
				checkout adds the VAT and shows the total price you will pay, including
				VAT, next to the button that places the order. We tell you whether the
				subscription renews, when, and how to stop it. The button that places the
				order says “{CONSUMER_PAYMENT_OBLIGATION_LABEL}”, because an order that
				costs money should say so on the button and not in a paragraph above it.
			</p>
			<p>
				After you order we send you a confirmation you can keep, containing what
				you bought, what you paid, and these rights, and the invoice (фактура)
				for your payment.
			</p>

			<h2>Your {WITHDRAWAL_PERIOD_DAYS}-day right to withdraw</h2>
			<p>
				You may withdraw from the contract within {WITHDRAWAL_PERIOD_DAYS} days
				of placing your order, for any reason, and you do not have to tell us
				why. You can do it by emailing{" "}
				<a href={`mailto:${LEGAL_ENTITY.contactEmail}`}>
					{LEGAL_ENTITY.contactEmail}
				</a>
				. We tell you what you will get back <em>before</em> the withdrawal
				takes effect. You can also withdraw from the billing settings in the
				console, which shows what you will get back before you confirm.
			</p>

			<h3>What withdrawing costs you</h3>
			<p>
				Everything we sell — a subscription, usage, or an AI credit pack — is a
				service, and it starts as soon as you order: a plan unlocks, and a credit
				pack can be spent, the moment you pay. That is how the service is
				provided, so the checkout asks you to request it. Before you order, you
				tick a box asking for the service to start straight away, within the{" "}
				{WITHDRAWAL_PERIOD_DAYS}-day withdrawal period, and confirming that you
				understand what withdrawing then costs. The checkout does not take a
				consumer order without it. Starting straight away does not take away
				your right to withdraw: you keep it for the full{" "}
				{WITHDRAWAL_PERIOD_DAYS} days.
			</p>
			<ul>
				<li>
					<strong>If you withdraw</strong>, you pay only for the part of the
					service we provided before you withdrew — worked out day by day against
					the period you paid for — and we refund the rest. Any fraction of a
					cent goes to you, not to us.
				</li>
				<li>
					<strong>If we ever failed to ask you to confirm that
					consequence</strong>, you owe nothing at all, even though the service
					ran. That is the law’s sanction on us for not asking properly, and we
					apply it to ourselves rather than making you argue for it.
				</li>
			</ul>
			<p>
				Withdrawing ends your access immediately, and we refund you using the
				same payment method you paid with, without a fee. If we cannot refund
				automatically, for example because there was no card payment to refund
				against, we contact you within 14 days to arrange it.
				We issue the refund through Stripe, our payment processor, and issue a
				credit note (кредитно известие) for it, which we email to you.
			</p>

			<h3 id="withdrawal-form">Model withdrawal form</h3>
			<p>
				You may use this form, but you do not have to: any clear statement that
				you withdraw is enough, by email or from the console. Complete and
				return it only if you wish to withdraw from the contract.
			</p>
			<blockquote>
				<p>
					— To: {LEGAL_ENTITY.legalName}, {LEGAL_ENTITY.registeredAddress},
					email{" "}
					<a href={`mailto:${LEGAL_ENTITY.contactEmail}`}>
						{LEGAL_ENTITY.contactEmail}
					</a>
					<br />— I/We (*) hereby give notice that I/We (*) withdraw from my/our
					(*) contract of sale of the following goods (*)/for the provision of
					the following service (*),
					<br />— Ordered on (*)/received on (*),
					<br />— Name of consumer(s),
					<br />— Address of consumer(s),
					<br />— Signature of consumer(s) (only if this form is notified on
					paper),
					<br />— Date
				</p>
				<p>(*) Delete as appropriate.</p>
			</blockquote>

			<h2>Cancelling is a different thing</h2>
			<p>
				After the {WITHDRAWAL_PERIOD_DAYS} days, you can still cancel at any
				time. Cancelling stops the next renewal and your access continues to the
				end of the period you have already paid for — you keep what you paid
				for.
			</p>
			<p>
				In addition to these statutory rights, our{" "}
				<Link href="/refunds">Refund Policy</Link> gives everyone the same
				voluntary money-back: a first subscription payment or an annual renewal
				is refunded in full if you ask within 14 days, and an unused credit pack
				within 14 days of buying it. A monthly renewal is not refunded, and usage
				charges are refunded only for a billing error, which we always correct.
				Where both the statutory right and the policy apply, you get whichever
				gives you more. The policy applies in the same way to everyone, because
				a refund that depends on who asks is not a right.
			</p>

			<h2>If something goes wrong</h2>
			<p>
				Write to us first at{" "}
				<a href={`mailto:${LEGAL_ENTITY.supportEmail}`}>
					{LEGAL_ENTITY.supportEmail}
				</a>{" "}
				— most things are faster to fix than to escalate. If that does not
				resolve it, you can take the matter to:
			</p>
			<ul>
				{CONSUMER_ADR.map((body) => (
					<li key={body.url}>
						<a href={body.url} rel="noopener noreferrer" target="_blank">
							{body.name}
						</a>{" "}
						({body.localName}) — {body.role}
					</li>
				))}
			</ul>
			<p>
				The General Conciliation Commission in Sofia hears disputes with traders
				established in Bulgaria, including disputes brought by consumers who live
				in another EU country. We are not obliged to use, and do not commit in
				advance to, any particular alternative dispute resolution body; the ones
				above are named so you know where to go. If your complaint to us is not
				resolved, we tell you in writing whether we agree to take it to the
				commission.
			</p>
			<p>
				If you live in another EU country, the European Consumer Centre in your
				country gives free help with a dispute against a trader in another EU
				country, such as us. In Bulgaria it is the 
				<a href="https://ecc.bg/" rel="noopener noreferrer" target="_blank">
					European Consumer Centre Bulgaria
				</a>
				; the European Commission lists the centre for every other country on its 
				<a
					href="https://commission.europa.eu/topics/consumers/consumer-rights-and-complaints/resolve-your-consumer-complaint/european-consumer-centres-network-ecc-net_en"
					rel="noopener noreferrer"
					target="_blank"
				>
					European Consumer Centres Network
				</a> 
				page. These centres are not dispute resolution bodies, which is why they
				are not in the list above.
			</p>
			<p>
				The European Commission’s online dispute resolution platform is not
				listed: it stopped accepting complaints on 20 March 2025 and was closed on
				20 July 2025. You may still see it cited on other traders’ sites.
			</p>

			<h2>Who you are contracting with</h2>
			<p>
				Everything you buy — a subscription, usage charges or a credit pack — is
				sold to you, and the service is provided to you, by:
			</p>
			<p>
				{LEGAL_ENTITY.legalName}, {LEGAL_ENTITY.legalForm.toLowerCase()},
				registered in {LEGAL_ENTITY.jurisdiction} under EIK{" "}
				{LEGAL_ENTITY.registrationNumber}, at {LEGAL_ENTITY.registeredAddress}.
				Full details are on the <Link href="/imprint">company information</Link>{" "}
				page. Card payments are processed for us by Stripe Payments Europe,
				Limited (Ireland), our payment processor, which is not a party to your
				contract.
			</p>

			<section id="bg" lang="bg">
				<h2>Права на потребителите (на български език)</h2>
				<p>
					Тази част е за лица, които купуват Alethia като физически лица извън
					своята търговска или професионална дейност. Ако купувате от името на
					дружество, тези законови права не се прилагат за Вас — вместо тях се
					прилагат <Link href="/terms">Общите условия</Link>. При поръчката
					питаме в какво качество купувате и никога не предполагаме, защото
					отговорът определя кой закон се прилага.
				</p>

				{!sellsToConsumers && (
					<>
						<h3>Все още не продаваме на потребители</h3>
						<p>
							{CURRENT_LEGAL_OPERATOR} все още не предлага платени планове на
							физически лица в нито една държава, затова в момента не приемаме
							плащания от физически лица. Community остава безплатен и без
							ограничение във времето, а пробният период на Pro не изисква карта.
							Тази страница описва правата, които ще се прилагат, когато започнат
							продажбите на потребители, и е публикувана сега, за да бъдат тези
							права оповестени, преди да бъдат платени каквито и да е суми, а не
							след това.
						</p>
					</>
				)}

				<h3>Преди да поръчате</h3>
				<p>
					Цените в ценоразписа ни са посочени за бизнес клиенти, без ДДС. До
					всяка цена показваме и цената с включен ДДС, която
					плащате като потребител в Европейския съюз. Преди да поръчате, при плащането
					добавяме ДДС и Ви показваме общата цена, която ще платите, с
					включен ДДС, до бутона, с който се прави поръчката. Казваме Ви дали абонаментът се подновява, кога и как да го
					спрете. Бутонът, с който се прави поръчката, гласи „
					{CONSUMER_PAYMENT_OBLIGATION_LABEL_BG}“, защото поръчка, която струва
					пари, трябва да казва това на бутона, а не в абзац над него.
				</p>
				<p>
					След поръчката Ви изпращаме потвърждение, което можете да запазите и
					което съдържа какво сте купили, колко сте платили и тези права, както
					и фактурата за плащането Ви.
				</p>

				<h3>Право на отказ в срок от {WITHDRAWAL_PERIOD_DAYS} дни</h3>
				<p>
					Можете да се откажете от договора в срок от {WITHDRAWAL_PERIOD_DAYS}{" "}
					дни от направата на поръчката, по каквато и да е причина, без да е
					необходимо да ни я посочвате. Можете да го направите, като ни пишете
					на{" "}
					<a href={`mailto:${LEGAL_ENTITY.contactEmail}`}>
						{LEGAL_ENTITY.contactEmail}
					</a>
					. Казваме Ви какво ще получите обратно, <em>преди</em> отказът да
					породи действие. Можете да се откажете и от настройките за плащане в
					конзолата, които показват какво ще получите обратно, преди да
					потвърдите.
				</p>

				<h4>Какво Ви струва отказът</h4>
				<p>
					Всичко, което продаваме — абонамент, използване или пакет кредити за
					AI — е услуга и тя започва веднага щом поръчате: планът се отключва, а
					пакетът кредити може да се използва, в момента на плащането. Така се
					предоставя услугата, затова при поръчката Ви молим да го поискате.
					Преди да поръчате, отбелязвате поле, с което искате услугата да
					започне веднага, в рамките на {WITHDRAWAL_PERIOD_DAYS}-дневния срок за
					отказ, и потвърждавате, че разбирате какво Ви струва отказът тогава.
					Без това поръчка от потребител не се приема. Започването веднага не
					отнема правото Ви на отказ: запазвате го за всичките{" "}
					{WITHDRAWAL_PERIOD_DAYS} дни.
				</p>
				<ul>
					<li>
						<strong>Ако се откажете</strong>, заплащате само частта от услугата,
						предоставена преди отказа — изчислена ден по ден спрямо платения
						период — а останалото Ви възстановяваме. Всяка част от цент остава
						за Вас, а не за нас.
					</li>
					<li>
						<strong>Ако някога не сме Ви помолили да потвърдите тази
						последица</strong>, не дължите нищо, въпреки че услугата е била
						предоставяна. Това е санкцията, която законът налага на нас, задето
						не сме попитали както трябва, и ние я прилагаме сами, вместо да Ви
						караме да я отстоявате.
					</li>
				</ul>
				<p>
					Отказът прекратява достъпа Ви незабавно и Ви възстановяваме сумата
					чрез същото платежно средство, с което сте платили, без такса. Ако не
					можем да възстановим сумата автоматично, например защото няма плащане
					с карта, срещу което да я възстановим, се свързваме с Вас в срок от 14
					дни, за да уредим възстановяването.
					Възстановяваме сумата чрез Stripe, нашия доставчик на платежни услуги,
					и издаваме кредитно известие за нея, което Ви изпращаме по имейл.
				</p>

				<h4 id="bg-withdrawal-form">
					Стандартен формуляр за упражняване на правото на отказ
				</h4>
				<p>
					Можете да използвате този формуляр, но не сте длъжни: достатъчно е
					всяко ясно изявление, че се отказвате, по имейл или от конзолата.
					Попълнете и изпратете този формуляр единствено ако желаете да се
					откажете от договора.
				</p>
				<blockquote>
					<p>
						— До: {LEGAL_ENTITY.legalNameBulgarian},{" "}
						{LEGAL_ENTITY.registeredAddressBulgarian}, електронна поща{" "}
						<a href={`mailto:${LEGAL_ENTITY.contactEmail}`}>
							{LEGAL_ENTITY.contactEmail}
						</a>
						<br />— С настоящото уведомявам/уведомяваме (*), че се
						отказвам/отказваме (*) от сключения от мен/нас (*) договор за покупка
						на следните стоки (*)/за предоставяне на следната услуга (*)
						<br />— Поръчано на (*)/получено на (*)
						<br />— Име на потребителя/потребителите
						<br />— Адрес на потребителя/потребителите
						<br />— Подпис на потребителя/потребителите (само в случай че този
						формуляр е на хартия)
						<br />— Дата
					</p>
					<p>(*) Ненужното се зачертава.</p>
				</blockquote>

				<h3>Прекратяването е нещо различно</h3>
				<p>
					След изтичането на {WITHDRAWAL_PERIOD_DAYS}-те дни можете да
					прекратите абонамента по всяко време. Прекратяването спира следващото
					подновяване, а достъпът Ви продължава до края на вече платения период
					— запазвате това, за което сте платили.
				</p>
				<p>
					В допълнение към тези законови права нашата{" "}
					<Link href="/refunds">Политика за възстановяване на суми</Link> дава
					на всички еднаква доброволна възможност за връщане на парите: първото
					плащане по абонамент или годишното подновяване се възстановява
					изцяло, ако поискате в срок от 14 дни, а неизползван пакет кредити — в
					срок от 14 дни от покупката. Месечното подновяване не се възстановява,
					а таксите за използване се възстановяват само при грешка в
					таксуването, която винаги коригираме. Когато се прилагат и законовото
					право, и политиката, получавате по-благоприятното за Вас. Политиката
					се прилага еднакво за всички, защото възстановяване, което зависи от
					това кой пита, не е право.
				</p>

				<h3>Ако нещо се обърка</h3>
				<p>
					Първо ни пишете на{" "}
					<a href={`mailto:${LEGAL_ENTITY.supportEmail}`}>
						{LEGAL_ENTITY.supportEmail}
					</a>{" "}
					— повечето проблеми се решават по-бързо така, отколкото с жалба. Ако
					това не реши въпроса, можете да се обърнете към:
				</p>
				<ul>
					{CONSUMER_ADR.map((body) => (
						<li key={body.url}>
							<a href={body.url} rel="noopener noreferrer" target="_blank">
								{body.localName}
							</a>{" "}
							— {body.localRole}
						</li>
					))}
				</ul>
				<p>
					Общата помирителна комисия в София разглежда спорове с търговци,
					установени в България, включително спорове на потребители, които живеят
					в друга държава от Европейския съюз. Не сме задължени да използваме и не
					поемаме предварително ангажимент да използваме конкретен орган за
					алтернативно решаване на спорове; посочените по-горе са изброени, за да
					знаете къде да се обърнете. Ако жалбата Ви към нас не бъде решена, ще Ви
					уведомим писмено дали сме съгласни спорът да бъде отнесен до
					помирителната комисия.
				</p>
				<p>
					Ако живеете в друга държава от Европейския съюз, Европейският
					потребителски център във Вашата държава помага безплатно при спор с
					търговец от друга държава от Европейския съюз, какъвто сме ние. В
					България това е 
					<a href="https://ecc.bg/" rel="noopener noreferrer" target="_blank">
						Европейският потребителски център – България
					</a>
					; центровете в останалите държави са посочени на страницата на
					Европейската комисия за 
					<a
						href="https://commission.europa.eu/topics/consumers/consumer-rights-and-complaints/resolve-your-consumer-complaint/european-consumer-centres-network-ecc-net_en"
						rel="noopener noreferrer"
						target="_blank"
					>
						Мрежата на европейските потребителски центрове
					</a>
					. Тези центрове не са органи за алтернативно решаване на спорове и
					затова не са в списъка по-горе.
				</p>
				<p>
					Платформата за онлайн решаване на спорове на Европейската комисия не е
					посочена: тя спря да приема жалби на 20 март 2025 г. и беше закрита на
					20 юли 2025 г. Възможно е все още да я виждате цитирана на сайтовете на
					други търговци.
				</p>

				<h3>С кого сключвате договора</h3>
				<p>
					Всичко, което купувате — абонамент, такси за използване или пакет
					кредити — Ви се продава, а услугата Ви се предоставя, от:
				</p>
				<p>
					{LEGAL_ENTITY.legalNameBulgarian},{" "}
					{LEGAL_ENTITY.legalFormBulgarian.toLowerCase()}, регистрирано в{" "}
					{LEGAL_ENTITY.jurisdictionBulgarian} с ЕИК{" "}
					{LEGAL_ENTITY.registrationNumber}, със седалище и адрес на управление{" "}
					{LEGAL_ENTITY.registeredAddressBulgarian}. Пълните данни са на
					страницата с <Link href="/imprint">информация за дружеството</Link>.
					Плащанията с карта се обработват за нас от Stripe Payments Europe,
					Limited (Ирландия), нашият доставчик на платежни услуги, който не е
					страна по договора Ви.
				</p>
			</section>
		</LegalShell>
	);
}
