// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CURRENT_LEGAL_OPERATOR, LEGAL_ENTITY } from "@repo/legal/entity";
import type { Metadata } from "next";
import Link from "next/link";
import { LegalShell } from "@/components/legal/legal-shell";

export const metadata: Metadata = {
	title: "Terms of Service",
	description: "Terms governing use of Alethia's hosted service.",
};

/**
 * Public hosted-service terms, distinct from the software licences.
 *
 * TWO LANGUAGES, ONE SEAL. The Bulgarian section (`#bg`) is the Bulgarian version of the same Terms,
 * for consumers in Bulgaria (pre-contract information in Bulgarian, ЗЗП), as on the Consumer rights
 * page. Both halves are in this one file, so the hash and the version in `LEGAL_DOCUMENTS` cover
 * both, and an acceptance of a version is an acceptance of both texts. A change to one half is a
 * change to the other in the same edit.
 */
export default function TermsPage() {
	return (
		<LegalShell title="Terms of Service" lastUpdated="December 30, 2026">
			<p>
				These Terms govern the hosted Alethia control plane, websites, support,
				and related services (the “Service”) provided by{" "}
				<strong>{CURRENT_LEGAL_OPERATOR}</strong>, a{" "}
				{LEGAL_ENTITY.legalForm.toLowerCase()}
				registered in Bulgaria under EIK {LEGAL_ENTITY.registrationNumber}, at{" "}
				{LEGAL_ENTITY.registeredAddress}. Its VAT number is {LEGAL_ENTITY.vatNumber}.
				By creating an account, placing an order, or using the Service, you
				agree to these Terms.
			</p>

			<h2>1. Eligibility and accounts</h2>
			<p>
				You must have legal capacity to contract and be at least 18. If you use
				the Service for an organization, you represent that you can bind it.
				Keep your sign-in account secure, provide accurate information, and
				promptly report unauthorized use.
			</p>

			<h2>2. The Service and your cloud accounts</h2>
			<p>
				Alethia configures and operates infrastructure in accounts you
				authorize. You control those accounts and are responsible for
				permissions, approvals, workloads, lawful use, backups, and all charges
				billed by cloud or other providers. Estimates and generated plans are
				informational; review a plan before applying it. On AWS, Google
				Cloud, Azure, and Alibaba Cloud, Alethia uses short-lived, federated
				credentials and stores no cloud access key. A cloud without federation,
				such as Hetzner, uses a scoped API token you give us, which we store
				encrypted, or do not store at all if you run your own runner.
			</p>

			<h2>3. Your content</h2>
			<p>
				You retain rights in configurations, code, data, and instructions you
				submit. You grant us a non-exclusive, worldwide licence to host, copy,
				transmit, and process that content only as needed to provide, secure,
				and support the Service. You represent that you have the necessary
				rights and will not submit unlawful material or secrets where they are
				not requested.
			</p>

			<h2>4. Acceptable use</h2>
			<p>
				You must comply with our{" "}
				<Link href="/acceptable-use">Acceptable Use Policy</Link>. We may
				investigate abuse and suspend access where reasonably necessary to
				protect the Service, other customers, or third parties.
			</p>

			<h2>5. Plans, prices, payment, and taxes</h2>
			<h3>Who sells to you</h3>
			<p>
				{CURRENT_LEGAL_OPERATOR} sells every paid plan, usage charge, and AI
				credit pack bought through the Service, and is the other party to that
				contract. Card payments are processed for us by Stripe Payments Europe,
				Limited (Ireland), our payment processor. Stripe is not a party to your
				contract with us.
			</p>

			<h3>Who can buy</h3>
			<p>
				We sell by card to consumers who live in a member state of the European
				Union, and to businesses in any country. A business in a member state
				other than Bulgaria must give a VAT number that is valid in the
				European Commission’s VIES system when it orders. We do not sell to
				consumers outside the European Union. Before you order, we ask whether
				you buy as a consumer or for a business, and in which country. Paid
				plans open per country and per type of buyer, and only where the tax,
				payment, contractual, and consumer-rights conditions are in place. Where
				a plan is not open to you, no order can be placed.
			</p>

			<h3>Prices and VAT</h3>
			<p>
				Prices on our website and in the console are shown{" "}
				<strong>excluding VAT</strong>. VAT is added at checkout, depending on
				who you are and where you are:
			</p>
			<ul>
				<li>
					a consumer in the European Union, and any buyer in Bulgaria, pays VAT
					at the rate that applies to the sale (Bulgarian VAT at 20% today);
				</li>
				<li>
					a business in another member state that gives a valid VAT number pays
					no VAT: the reverse charge applies, and the business accounts for the
					VAT in its own country;
				</li>
				<li>
					a business outside the European Union pays no Bulgarian VAT, because
					the service is supplied where the business is established. Any tax
					due there is the business’s to account for.
				</li>
			</ul>
			<p>
				Our listed prices are the prices for business buyers. Because a consumer
				pays VAT on top of them, next to each price we also show the price
				including VAT that a consumer in the European Union pays. Before you
				place an order, the checkout shows the total price you will pay,
				including VAT, the billing period, whether the subscription renews, and
				how to end it.
			</p>

			<h3>How the contract is made</h3>
			<p>
				A plan shown on our website or in the console is an invitation to order,
				not an offer. You order by completing the checkout: you choose the plan,
				give your billing details, check and correct them, and press the button
				that places the order. The contract is made when the payment succeeds.
				We then confirm the order by email. The contract is concluded in
				English; the Bulgarian version of these Terms below has the same force,
				and a consumer may rely on either. We keep a record of your order and of the version of these
				Terms you accepted, and your orders and invoices stay available in the
				console’s billing settings.
			</p>

			<h3>Payment</h3>
			<p>
				You pay by card. You enter your card details into Stripe’s payment
				form, and they go to Stripe; we never receive or store your card number.
				A subscription is charged at the start of each billing period to the
				card on file until it ends. Usage beyond what your plan includes is
				charged for the period in which it occurred. If a payment fails, we tell
				you, and we may suspend paid features until it is paid, as section 8
				allows.
			</p>

			<h3>Your invoice (фактура)</h3>
			<p>
				For every card payment we issue a Bulgarian VAT invoice (фактура). It
				is also the document Bulgarian law requires an online shop to give for
				each card payment (Наредба Н-18), so it carries our e-shop registration
				number and a QR code. We email it to you when the payment is made, and
				you can download it from the console’s billing settings. It shows the
				VAT charged, or says why none is charged.
			</p>

			<h3>Renewal and cancellation</h3>
			<p>
				A subscription renews automatically at the end of each billing period,
				for a period of the same length. You can cancel at any time from the
				billing settings in the console. Cancellation stops the next renewal, and
				access continues to the end of the period you have already paid for.
			</p>

			<h3>Changes to your plan’s price or what it includes</h3>
			<p>
				Your plan includes what its plan page or your order says it includes
				when you buy or renew it: its features, limits, quotas, included usage,
				and credits (its “included benefits”). Something we add for a stated
				time only, such as a trial of a feature, is not an included benefit,
				and it ends when we said it would.
			</p>
			<p>
				We raise a plan’s price, or remove or reduce its included benefits, only
				for a valid reason: a change in what it costs us to provide the plan,
				including our suppliers’ prices; a change in the law, or in what a court
				or an authority requires of us; a security or abuse risk; a change by
				one of our suppliers that we cannot reasonably avoid; or a change to the
				plans we offer that applies to everyone on the plan, such as moving a
				feature to another plan or retiring it. If we do, for your paid plan:
			</p>
			<ul>
				<li>
					we email a notice to your organization’s owners, its billing admins,
					and its billing email address at least 30 days before the change
					applies to you. The notice says what changes, why, from which date,
					and what you can do;
				</li>
				<li>
					the change applies from your first renewal that is at least 30 days
					after the notice. Until then, your plan stays as it is;
				</li>
				<li>
					before that renewal, you can cancel from the billing settings in the
					console. Your plan then ends at the end of the period you have already
					paid for and is not renewed. Cancelling gives no refund for that
					period, except as our <Link href="/refunds">Refund Policy</Link>{" "}
					allows;
				</li>
				<li>
					if you are a consumer and the change removes or reduces an included
					benefit in more than a minor way, you may also end the contract free of
					charge within 30 days after the change applies to you. We then refund
					the part of the price you paid in advance for the time after you end
					it, within 14 days, to the card you paid with. This right comes from
					the law (Directive (EU) 2019/770, article 19, and article 21 of the
					Bulgarian Act on the Supply of Digital Content and Digital Services and
					on the Sale of Goods), and it is in addition to everything above.
				</li>
			</ul>
			<p>
				A lower price, or something added to what your plan includes, applies
				from your next renewal at the latest, with no notice period.
			</p>
			<p>
				We switch off a feature your paid plan includes, for your organization,
				only to stop abuse of the Service, to contain a security incident, for
				a failed payment as described under Payment above, or where a law, a
				court, or an authority requires it. When we do, we record the reason,
				and we email your organization’s owners what we switched off and why:
				at the time, or, if telling you at once would help an abuse or an attack
				continue, as soon as it no longer would. We switch the feature back on
				when the reason has gone.
			</p>

			<h3>Refunds</h3>
			<p>
				Refunds follow our <Link href="/refunds">Refund Policy</Link>: a first
				subscription payment and an annual renewal are refunded in full if you
				ask within 14 days; a monthly renewal is not refunded, but you can
				cancel it so that it ends at the end of the period; an unused AI credit
				pack is refunded if you ask within 14 days of buying it; usage and
				overage charges are not refunded, except for a billing error; and a
				billing error is always refunded. We return the money to the card you
				paid with and issue a credit note (кредитно известие) against the
				фактура. We email you the credit note when we issue it. If you are a
				consumer, this is in addition to — and does not replace — your
				statutory right to withdraw, described in section 13 and on the <Link href="/consumer-rights">Consumer rights</Link> page.
			</p>

			<h3>Enterprise and services</h3>
			<p>
				Enterprise subscriptions and professional services agreed in a signed
				order are concluded directly with {CURRENT_LEGAL_OPERATOR} and paid by
				bank transfer against our фактура. The signed order sets their price,
				term, and refund terms.
			</p>

			<h3>Paid plans without payment: grants, gifts, and guest passes</h3>
			<p>
				We may give an organization a paid plan for a set time without payment:
				an Early Access grant, a gift from us, or a guest pass that another
				customer sends you. Each of these is a grant, not a purchase.
			</p>
			<ul>
				<li>
					A grant is free. We never charge for it, and you do not need a card to
					redeem it.
				</li>
				<li>
					It lasts for the time shown when you redeem it. A guest pass gives Pro
					for 14 days.
				</li>
				<li>
					A gift or guest-pass link can be used once, and it expires if it is
					not used in time. The link says when.
				</li>
				<li>
					A guest pass is only for someone whose organizations have never paid
					for a plan, and each person can redeem one guest pass, ever.
				</li>
				<li>A grant cannot be sold, or exchanged for money or credit.</li>
				<li>
					Before a grant ends, we email the organization’s owners and billing
					admins. When it ends, the organization moves to the free Hobby plan,
					unless someone has chosen to pay to keep the plan. We never charge a
					card that was not added for that purpose. Nothing is deleted when a
					grant ends: the owner keeps using what Hobby includes, and everything
					else, including other members’ access, becomes read-only until the
					plan is paid for again.
				</li>
				<li>
					We may end a grant early if it was obtained by abuse or by mistake, or
					if you breach these Terms. Otherwise it runs to its end date.
				</li>
			</ul>
			<p>
				Because a grant is free, the paid terms above (prices, payment,
				invoices, renewal, and refunds) do not apply to it.
			</p>

			<h2>6. Open-source and enterprise software</h2>
			<p>
				The community core is licensed under <strong>GNU AGPL v3.0 only</strong>
				. Enterprise modules are subject to the commercial licence in the source
				repository or your order. Software licence terms govern copying,
				modification, and distribution; these Terms govern the hosted Service.
				See <Link href="/legal/source">Source and licences</Link>.
			</p>

			<h2>7. Data protection</h2>
			<p>
				Our <Link href="/privacy">Privacy Policy</Link> explains controller
				processing. If we process personal data on behalf of a business
				customer, the <Link href="/legal/dpa">Data Processing Addendum</Link>{" "}
				applies and is incorporated into these Terms.
			</p>

			<h2>8. Service changes, availability, and the beta</h2>
			<p>
				We may improve or change the Service and may discontinue a material
				feature on reasonable notice when practicable. We may perform
				maintenance and may suspend the Service for security, legal,
				non-payment, or operational reasons. For a paid plan, section 5
				(“Changes to your plan’s price or what it includes”) governs a change
				that removes or reduces what the plan includes, and when we may switch
				off one of its features for your organization.
			</p>

			<h3>The public beta</h3>
			<p>
				Alethia is in public beta until we announce that it is generally
				available. During the beta:
			</p>
			<ul>
				<li>
					features may be unfinished or have bugs, and they may change or be
					removed. We give notice when we can, but a fix for security or
					stability may not wait;
				</li>
				<li>
					a feature we mark as preview or experimental may be withdrawn at any
					time, and we may never release it in full;
				</li>
				<li>
					a bug could make the Service act in a way you did not expect in your
					cloud accounts, including an unexpected change or cost. Review each
					plan before you apply it, keep backups of what matters, and use your
					cloud provider’s budget alerts;
				</li>
				<li>
					paid plans are full contracts. Sections 5 and 13 (price, renewal,
					refunds, and the right to withdraw) apply in full. If a change during
					the beta takes away something material that you have paid for, you
					may end the plan and we refund the unused part of the period you paid
					for.
				</li>
			</ul>
			<p>
				If you send us feedback or suggestions, we may use them freely, without
				paying you and without any duty to you. You keep the rights in your own
				content (section 3).
			</p>

			<h3>No service level</h3>
			<p>
				We do not promise any uptime, response time, or support time on any
				plan bought through the Service, including Pro, and we do not give
				service credits. We work to keep the Service running and to fix
				problems quickly. A service level applies only if a signed order states
				one.
			</p>

			<h2>9. Confidentiality</h2>
			<p>
				Each party will protect non-public information identified as
				confidential or that should reasonably be understood to be confidential,
				use it only for the agreement, and disclose it only to personnel and
				providers who need it and are bound to protect it. This does not cover
				information lawfully public, already known without restriction,
				independently developed, or rightfully received from another source.
			</p>

			<h2>10. Warranties and disclaimers</h2>
			<p>
				We will provide the Service with reasonable care and skill. Except for
				that commitment and rights that cannot legally be excluded, the Service
				is provided “as is” and “as available.” We disclaim implied warranties
				of merchantability, fitness for a particular purpose, non-infringement,
				and uninterrupted or error-free operation to the maximum extent
				permitted by law. Calling the Service, or a feature, beta or preview does
				not reduce that care and skill, or any right the law gives you as a
				consumer.
			</p>

			<h2>11. Liability</h2>
			<p>
				Neither party is liable for indirect, incidental, special, exemplary,
				punitive, or consequential loss, or lost profit, revenue, goodwill, or
				data, to the extent permitted by law. Each party’s total aggregate
				liability arising from the Service is limited to the greater of EUR 100
				and the fees paid or payable for the Service in the 12 months before the
				event giving rise to liability. These exclusions do not apply to fraud,
				wilful misconduct, death or personal injury caused by negligence, breach
				of confidentiality, your payment obligations, or liability that law does
				not permit us to limit.
			</p>

			<h2>12. Term and termination</h2>
			<p>
				You may stop using the Service and request account closure at any time.
				We may terminate for material breach if it is not cured within 15 days
				after notice, or immediately for serious abuse, illegality, insolvency,
				or an urgent security risk. On termination, access ends and outstanding
				fees remain due. You should export content before termination. We will
				delete or return personal data as described in the DPA and Privacy
				Policy.
			</p>

			<h2>13. Law, disputes, and consumers</h2>
			<p>
				Bulgarian law governs these Terms, excluding conflict rules. The
				competent courts in Sofia, Bulgaria have exclusive jurisdiction, except
				where mandatory consumer law gives you another venue or right. Nothing
				in these Terms limits mandatory rights available to consumers.
			</p>
			<p>
				If you order as a consumer, you have a statutory right to withdraw from
				the contract within 14 days without giving a reason. The service starts
				as soon as you order: at checkout you request that expressly and confirm
				that you understand you will pay for the part supplied before you
				withdraw. Starting straight away does not end your right to withdraw. If
				you withdraw within the 14 days, you pay only for the part supplied and
				we refund the rest; if we did not ask you to confirm it, you owe nothing.
				You can withdraw by
				writing to us, from the billing settings in the console, or with the{" "}
				<Link href="/consumer-rights#withdrawal-form">model withdrawal form</Link>
				. Full details, including where to take a dispute, are on the{" "}
				<Link href="/consumer-rights">Consumer rights</Link> page.
			</p>
			<p>
				A consumer dispute with us can be taken to the General Conciliation
				Commission, Sofia, at the Commission for Consumer Protection (
				<a
					href="https://kzp.bg/bg/pomiritelna-komisiya"
					rel="noopener noreferrer"
					target="_blank"
				>
					kzp.bg/bg/pomiritelna-komisiya
				</a>
				), the alternative dispute resolution body for traders established in
				Bulgaria, including by a consumer who lives in another EU country. We do
				not commit in advance to any particular alternative dispute resolution
				body.
			</p>

			<h2>14. General</h2>
			<p>
				Neither party may assign the agreement without the other’s consent,
				except to an affiliate or in connection with a merger, reorganization,
				or sale of substantially all relevant assets. Neither party is liable
				for delay caused by events outside reasonable control. If a provision is
				unenforceable, the remaining provisions continue. Failure to enforce is
				not a waiver. These Terms, the AUP, DPA, order, and referenced policies
				form the entire agreement between you and us.
			</p>

			<h2>15. Contact and changes</h2>
			<p>
				Contact <a href="mailto:legal@alethialabs.io">legal@alethialabs.io</a>.
				We may update these Terms. Material changes apply prospectively after
				reasonable notice; continued use after the effective date constitutes
				acceptance where permitted by law. For a material change, we also ask
				you to accept the new version the next time you sign in to the console.
				A change to these Terms that raises the price of your paid plan, or
				removes or reduces what it includes, also follows section 5.
			</p>
			<section id="bg" lang="bg">
				<h2>Общи условия (на български език)</h2>
				<p>
					Тези Общи условия уреждат хостваната контролна равнина Alethia,
					уебсайтовете, поддръжката и свързаните с тях услуги („Услугата“),
					предоставяни от <strong>{LEGAL_ENTITY.legalNameBulgarian}</strong>,{" "}
					{LEGAL_ENTITY.legalFormBulgarian.toLowerCase()}, регистрирано в{" "}
					{LEGAL_ENTITY.jurisdictionBulgarian} с ЕИК{" "}
					{LEGAL_ENTITY.registrationNumber}, със седалище и адрес на управление{" "}
					{LEGAL_ENTITY.registeredAddressBulgarian}. Идентификационният му номер
					по ДДС е {LEGAL_ENTITY.vatNumber}. Като създавате акаунт, правите
					поръчка или използвате Услугата, Вие приемате тези Общи условия.
				</p>

				<h3>1. Право на ползване и акаунти</h3>
				<p>
					Трябва да имате дееспособност да сключвате договори и да сте навършили
					18 години. Ако използвате Услугата за организация, Вие декларирате, че
					можете да я обвързвате. Пазете акаунта си за вход защитен, предоставяйте
					точна информация и ни уведомявайте незабавно за неразрешено използване.
				</p>

				<h3>2. Услугата и Вашите облачни акаунти</h3>
				<p>
					Alethia конфигурира и управлява инфраструктура в акаунти, за които ни
					упълномощите. Вие контролирате тези акаунти и отговаряте за
					разрешенията, одобренията, работните натоварвания, законосъобразното
					използване, резервните копия и всички такси, начислени от облачни или
					други доставчици. Прогнозите и генерираните планове имат информационен
					характер; прегледайте плана, преди да го приложите. При AWS, Google
					Cloud, Azure и Alibaba Cloud Alethia използва краткотрайни федеративни
					идентификационни данни и не съхранява ключ за достъп до облака. Облак
					без федерация, например Hetzner, използва ограничен API токен, който
					ни предоставяте и който съхраняваме криптиран, или изобщо не
					съхраняваме, ако използвате собствен runner.
				</p>

				<h3>3. Вашето съдържание</h3>
				<p>
					Запазвате правата си върху конфигурациите, кода, данните и
					инструкциите, които подавате. Предоставяте ни неизключителна,
					валидна за целия свят лицензия да хостваме, копираме, предаваме и
					обработваме това съдържание само доколкото е необходимо, за да
					предоставяме, защитаваме и поддържаме Услугата. Декларирате, че имате
					необходимите права и няма да подавате незаконни материали, нито тайни,
					където такива не са поискани.
				</p>

				<h3>4. Допустима употреба</h3>
				<p>
					Трябва да спазвате нашата{" "}
					<Link href="/acceptable-use">Политика за допустима употреба</Link>.
					Можем да проверяваме злоупотреби и да спираме достъпа, когато това е
					разумно необходимо, за да защитим Услугата, други клиенти или трети лица.
				</p>

				<h3>5. Планове, цени, плащане и данъци</h3>
				<h4>Кой Ви продава</h4>
				<p>
					{LEGAL_ENTITY.legalNameBulgarian} продава всеки платен план, всяка такса
					за използване и всеки пакет кредити за AI, закупени чрез Услугата, и е
					другата страна по този договор. Плащанията с карта се обработват за нас
					от Stripe Payments Europe, Limited (Ирландия), нашия доставчик на
					платежни услуги. Stripe не е страна по договора Ви с нас.
				</p>

				<h4>Кой може да купува</h4>
				<p>
					Продаваме с карта на потребители, които живеят в държава — членка на
					Европейския съюз, и на предприятия във всяка държава. Предприятие в
					държава членка, различна от България, трябва при поръчката да посочи
					идентификационен номер по ДДС, който е валиден в системата VIES на
					Европейската комисия. Не продаваме на потребители извън Европейския
					съюз. Преди да поръчате, Ви питаме дали купувате като потребител или за
					предприятие и в коя държава. Платените планове се отварят за всяка
					държава и за всеки вид купувач поотделно и само където са изпълнени
					данъчните, платежните, договорните и потребителските условия. Където
					даден план не е достъпен за Вас, поръчка не може да бъде направена.
				</p>

				<h4>Цени и ДДС</h4>
				<p>
					Цените на нашия уебсайт и в конзолата са посочени{" "}
					<strong>без ДДС</strong>. ДДС се добавя при плащането в зависимост от
					това кой сте и къде се намирате:
				</p>
				<ul>
					<li>
						потребител в Европейския съюз и всеки купувач в България плаща ДДС по
						ставката, приложима за продажбата (днес българският ДДС е 20%);
					</li>
					<li>
						предприятие в друга държава членка, което посочи валиден
						идентификационен номер по ДДС, не плаща ДДС: прилага се обратно
						начисляване и предприятието отчита ДДС в своята държава;
					</li>
					<li>
						предприятие извън Европейския съюз не плаща български ДДС, защото
						мястото на изпълнение на услугата е там, където е установено
						предприятието. Всеки дължим там данък се отчита от предприятието.
					</li>
				</ul>
				<p>
					Посочените от нас цени са цените за бизнес клиенти. Тъй като
					потребителят плаща ДДС върху тях, до всяка цена показваме и цената с
					включен ДДС, която плаща потребител в Европейския съюз. Преди да
					направите поръчка, при плащането Ви показваме общата цена, която ще
					платите, с включен ДДС, периода на таксуване, дали абонаментът се
					подновява и как да го прекратите.
				</p>

				<h4>Как се сключва договорът</h4>
				<p>
					Планът, показан на нашия уебсайт или в конзолата, е покана за
					отправяне на поръчка, а не предложение. Поръчвате, като завършите
					плащането: избирате плана, въвеждате данните си за фактуриране,
					проверявате ги и ги коригирате и натискате бутона, с който се прави
					поръчката. Договорът е сключен, когато плащането е успешно. След това
					потвърждаваме поръчката по имейл. Договорът се сключва на английски
					език; този български текст на Общите условия има същата сила и
					потребителят може да се позове на всеки от двата текста. Пазим запис
					на поръчката Ви и на версията на тези Общи условия, която сте приели, а
					поръчките и фактурите Ви остават достъпни в настройките за плащане в
					конзолата.
				</p>

				<h4>Плащане</h4>
				<p>
					Плащате с карта. Въвеждате данните на картата си във формата за
					плащане на Stripe и те отиват при Stripe; ние никога не получаваме и не
					съхраняваме номера на картата Ви. Абонаментът се таксува в началото на
					всеки период на таксуване по записаната карта, докато не бъде
					прекратен. Използването над включеното в плана Ви се таксува за
					периода, в който е извършено. Ако плащане не бъде успешно, Ви
					уведомяваме и можем да спрем платените функции, докато то не бъде
					извършено, както позволява раздел 8.
				</p>

				<h4>Вашата фактура</h4>
				<p>
					За всяко плащане с карта издаваме фактура по българския Закон за данъка
					върху добавената стойност. Тя е и документът, който българското право
					изисква от електронен магазин за всяко плащане с карта (Наредба Н-18),
					затова съдържа регистрационния номер на електронния ни магазин и QR
					код. Изпращаме Ви я по имейл, когато плащането бъде извършено, и можете
					да я изтеглите от настройките за плащане в конзолата. В нея е посочен
					начисленият ДДС или причината да не е начислен.
				</p>

				<h4>Подновяване и прекратяване</h4>
				<p>
					Абонаментът се подновява автоматично в края на всеки период на
					таксуване за период със същата продължителност. Можете да прекратите
					абонамента по всяко време от настройките за плащане в конзолата.
					Прекратяването спира следващото подновяване, а достъпът продължава до
					края на вече платения период.
				</p>

				<h4>Промени в цената на плана Ви или в това, което той включва</h4>
				<p>
					Планът Ви включва това, което страницата на плана или поръчката Ви
					посочва, че включва, към момента на покупката или подновяването:
					функциите, ограниченията, квотите, включеното използване и кредитите
					(„включените предимства“). Нещо, което добавяме само за посочен срок,
					например пробно ползване на функция, не е включено предимство и
					приключва, когато сме казали.
				</p>
				<p>
					Повишаваме цената на план или премахваме или намаляваме включените в
					него предимства само по основателна причина: промяна в разходите ни за
					предоставяне на плана, включително в цените на нашите доставчици;
					промяна в закона или в това, което съд или орган изисква от нас; риск
					за сигурността или от злоупотреба; промяна от наш доставчик, която не
					можем разумно да избегнем; или промяна в предлаганите от нас планове,
					която важи за всички с този план, например преместване на функция в
					друг план или прекратяването ѝ. Ако направим това, за платения Ви план:
				</p>
				<ul>
					<li>
						изпращаме уведомление по имейл до собствениците на организацията Ви,
						до нейните администратори по плащанията и до имейл адреса ѝ за
						плащания най-малко 30 дни преди промяната да се приложи за Вас. В
						уведомлението посочваме какво се променя, защо, от коя дата и какво
						можете да направите;
					</li>
					<li>
						промяната се прилага от първото Ви подновяване, което настъпва
						най-малко 30 дни след уведомлението. Дотогава планът Ви остава
						същият;
					</li>
					<li>
						преди това подновяване можете да прекратите абонамента от
						настройките за плащане в конзолата. Тогава планът Ви приключва в края
						на вече платения период и не се подновява. Прекратяването не дава
						право на възстановяване на сума за този период, освен доколкото го
						позволява нашата{" "}
						<Link href="/refunds#bg">Политика за възстановяване на суми</Link>;
					</li>
					<li>
						ако сте потребител и промяната премахва или намалява включено
						предимство в повече от незначителна степен, можете също да развалите
						договора безплатно в срок от 30 дни, след като промяната се приложи за
						Вас. Тогава Ви възстановяваме частта от цената, платена предварително
						за времето след развалянето, в срок от 14 дни, по картата, с която сте
						платили. Това право Ви дава законът (чл. 19 от Директива (ЕС)
						2019/770 и чл. 21 от Закона за предоставяне на цифрово съдържание и
						цифрови услуги и за продажба на стоки) и то е в допълнение към всичко
						по-горе.
					</li>
				</ul>
				<p>
					По-ниска цена или нещо, добавено към включеното в плана Ви, се прилага
					най-късно от следващото Ви подновяване, без срок на предизвестие.
				</p>
				<p>
					Изключваме функция, включена в платения Ви план, за Вашата
					организация само за да спрем злоупотреба с Услугата, за да ограничим
					инцидент със сигурността, при неуспешно плащане, както е описано в
					„Плащане“ по-горе, или когато закон, съд или орган го изисква. Когато
					го направим, записваме причината и изпращаме имейл до собствениците на
					организацията Ви какво сме изключили и защо: веднага или, ако
					незабавното уведомяване би помогнало злоупотребата или атаката да
					продължи, веднага щом това вече не е така. Включваме функцията отново,
					когато причината отпадне.
				</p>

				<h4>Възстановяване на суми</h4>
				<p>
					Възстановяването на суми се урежда от нашата{" "}
					<Link href="/refunds#bg">Политика за възстановяване на суми</Link>:
					първото плащане по абонамент и годишното подновяване се възстановяват
					изцяло, ако поискате в срок от 14 дни; месечното подновяване не се
					възстановява, но можете да прекратите абонамента, така че той да
					приключи в края на периода; неизползван пакет кредити за AI се
					възстановява, ако поискате в срок от 14 дни от покупката; таксите за
					използване и за превишение не се възстановяват, освен при грешка в
					таксуването; а грешка в таксуването винаги се възстановява. Връщаме
					парите по картата, с която сте платили, и издаваме кредитно известие
					към фактурата. Изпращаме Ви кредитното известие по имейл, когато го
					издадем. Ако сте потребител, това е в допълнение към — и не заменя —
					законовото Ви право на отказ, описано в раздел 13 и на страницата{" "}
					<Link href="/consumer-rights#bg">Права на потребителите</Link>.
				</p>

				<h4>Enterprise и услуги</h4>
				<p>
					Абонаментите Enterprise и професионалните услуги, договорени с
					подписана поръчка, се сключват пряко с{" "}
					{LEGAL_ENTITY.legalNameBulgarian} и се плащат по банков път срещу наша
					фактура. Подписаната поръчка определя тяхната цена, срок и условия за
					възстановяване.
				</p>

				<h4>Платени планове без плащане: безвъзмездни периоди, подаръци и гост-пропуски</h4>
				<p>
					Можем да предоставим на организация платен план за определен срок без
					плащане: безвъзмезден период по програмата Early Access, подарък от
					нас или гост-пропуск, който Ви изпраща друг клиент. Всяко от тях е
					безвъзмездно предоставяне, а не покупка.
				</p>
				<ul>
					<li>
						Безвъзмездното предоставяне е безплатно. Никога не го таксуваме и не
						Ви е нужна карта, за да го активирате.
					</li>
					<li>
						То продължава за срока, показан при активирането. Гост-пропускът дава
						Pro за 14 дни.
					</li>
					<li>
						Връзката за подарък или гост-пропуск може да се използва веднъж и
						изтича, ако не бъде използвана навреме. Във връзката е посочено кога.
					</li>
					<li>
						Гост-пропуск може да използва само лице, чиито организации никога не
						са плащали за план, и всяко лице може да използва само един
						гост-пропуск.
					</li>
					<li>
						Безвъзмездното предоставяне не може да се продава, нито да се заменя
						за пари или кредит.
					</li>
					<li>
						Преди края му изпращаме имейл до собствениците и администраторите по
						плащанията на организацията. Когато приключи, организацията преминава
						към безплатния план Hobby, освен ако някой е избрал да плати, за да
						запази плана. Никога не таксуваме карта, която не е добавена за тази
						цел. При края нищо не се изтрива: собственикът продължава да използва
						включеното в Hobby, а всичко останало, включително достъпът на
						другите членове, става само за четене, докато планът не бъде платен
						отново.
					</li>
					<li>
						Можем да прекратим безвъзмездното предоставяне предсрочно, ако е
						получено чрез злоупотреба или по грешка или ако нарушите тези Общи
						условия. В останалите случаи то продължава до крайната си дата.
					</li>
				</ul>
				<p>
					Тъй като безвъзмездното предоставяне е безплатно, платените условия
					по-горе (цени, плащане, фактури, подновяване и възстановяване на суми)
					не се прилагат за него.
				</p>

				<h3>6. Софтуер с отворен код и корпоративен софтуер</h3>
				<p>
					Общностното ядро се лицензира при условията на{" "}
					<strong>GNU AGPL v3.0 only</strong>. Корпоративните модули се уреждат
					от търговския лиценз в хранилището с изходния код или от Вашата
					поръчка. Условията на софтуерните лицензи уреждат копирането,
					изменението и разпространението; тези Общи условия уреждат хостваната
					Услуга. Вижте <Link href="/legal/source">Изходен код и лицензи</Link>.
				</p>

				<h3>7. Защита на данните</h3>
				<p>
					Нашата <Link href="/privacy">Политика за поверителност</Link> описва
					обработването, което извършваме като администратор. Ако обработваме
					лични данни от името на бизнес клиент, се прилага{" "}
					<Link href="/legal/dpa">Споразумението за обработване на данни</Link>,
					което е част от тези Общи условия.
				</p>

				<h3>8. Промени и достъпност на Услугата; бета версия</h3>
				<p>
					Можем да подобряваме или променяме Услугата и можем да прекратим
					съществена функционалност с разумно предизвестие, когато това е
					възможно. Можем да извършваме поддръжка и да спираме Услугата по
					съображения, свързани със сигурността, правни съображения, неплащане
					или оперативни съображения. За платен план раздел 5 („Промени в цената
					на плана Ви или в това, което той включва“) урежда промяна, която
					премахва или намалява включеното в плана, и кога можем да изключим
					някоя от функциите му за Вашата организация.
				</p>

				<h4>Публичната бета версия</h4>
				<p>
					Alethia е в публична бета версия, докато не обявим, че е общодостъпна.
					По време на бета версията:
				</p>
				<ul>
					<li>
						функциите може да са незавършени или да имат грешки и може да бъдат
						променяни или премахвани. Уведомяваме предварително, когато можем, но
						поправка, свързана със сигурността или стабилността, може да не
						търпи отлагане;
					</li>
					<li>
						функция, която обозначаваме като предварителна (preview) или
						експериментална, може да бъде оттеглена по всяко време и е възможно
						никога да не бъде пусната изцяло;
					</li>
					<li>
						грешка може да накара Услугата да действа по неочакван за Вас начин
						в облачните Ви акаунти, включително да предизвика неочаквана промяна
						или разход. Преглеждайте всеки план, преди да го приложите, пазете
						резервни копия на важното и използвайте известията за бюджет на
						облачния си доставчик;
					</li>
					<li>
						платените планове са пълноценни договори. Раздели 5 и 13 (цена,
						подновяване, възстановяване на суми и правото на отказ) се прилагат
						изцяло. Ако промяна по време на бета версията отнеме нещо
						съществено, за което сте платили, можете да прекратите плана и ние
						Ви възстановяваме сумата за неизползваната част от платения период.
					</li>
				</ul>
				<p>
					Ако ни изпратите отзиви или предложения, можем да ги използваме
					свободно, без да Ви плащаме и без задължения към Вас. Запазвате
					правата върху собственото си съдържание (раздел 3).
				</p>

				<h4>Без ниво на обслужване</h4>
				<p>
					Не обещаваме определено време на работа, време за отговор или време
					за поддръжка за нито един план, закупен чрез Услугата, включително Pro,
					и не предоставяме компенсации под формата на кредити. Полагаме усилия
					Услугата да работи и да отстраняваме проблемите бързо. Ниво на
					обслужване се прилага само ако е посочено в подписана поръчка.
				</p>

				<h3>9. Поверителност</h3>
				<p>
					Всяка страна защитава непублична информация, обозначена като
					поверителна или за която разумно може да се приеме, че е поверителна,
					използва я само за целите на договора и я разкрива само на служители и
					доставчици, които се нуждаят от нея и са длъжни да я пазят. Това не се
					отнася до информация, която е законно публично достъпна, вече е
					известна без ограничение, е създадена независимо или е получена
					правомерно от друг източник.
				</p>

				<h3>10. Гаранции и отказ от гаранции</h3>
				<p>
					Ще предоставяме Услугата с разумна грижа и умение. С изключение на
					този ангажимент и на права, които не могат да бъдат изключени по закон,
					Услугата се предоставя „във вида, в който е“ и „според наличността“.
					Доколкото законът позволява, отказваме подразбиращите се гаранции за
					търговска годност, годност за определена цел, ненарушаване на права и
					непрекъсната или безгрешна работа. Това, че наричаме Услугата или
					някоя функция бета или предварителна версия, не намалява тази грижа и
					умение, нито някое право, което законът Ви дава като потребител.
				</p>

				<h3>11. Отговорност</h3>
				<p>
					Доколкото законът позволява, никоя от страните не отговаря за непреки,
					случайни, особени, примерни, наказателни или последващи вреди, нито за
					пропуснати ползи, приходи, репутация или данни. Общият размер на
					отговорността на всяка от страните във връзка с Услугата е ограничен до
					по-голямата от двете суми: 100 евро или таксите, платени или дължими за
					Услугата през 12-те месеца преди събитието, пораждащо отговорността.
					Тези изключения не се прилагат за измама, умишлено неправомерно
					поведение, смърт или телесна повреда, причинени поради небрежност,
					нарушаване на поверителността, Вашите задължения за плащане, нито за
					отговорност, която законът не позволява да бъде ограничена.
				</p>

				<h3>12. Срок и прекратяване</h3>
				<p>
					Можете да спрете да използвате Услугата и да поискате закриване на
					акаунта си по всяко време. Можем да прекратим договора при съществено
					нарушение, ако то не бъде отстранено в срок от 15 дни след уведомление,
					или незабавно при сериозна злоупотреба, незаконосъобразност,
					несъстоятелност или неотложен риск за сигурността. При прекратяване
					достъпът се прекратява, а неплатените такси остават дължими. Трябва да
					експортирате съдържанието си преди прекратяването. Ще изтрием или
					върнем личните данни, както е описано в Споразумението за обработване
					на данни и в Политиката за поверителност.
				</p>

				<h3>13. Приложимо право, спорове и потребители</h3>
				<p>
					Тези Общи условия се уреждат от българското право, без неговите
					стълкновителни норми. Изключително компетентни са съдилищата в София,
					България, освен когато императивните норми за
					защита на потребителите Ви дават друга подсъдност или друго право. Нищо
					в тези Общи условия не ограничава императивните права на потребителите.
				</p>
				<p>
					Ако поръчвате като потребител, имате законово право да се откажете от
					договора в срок от 14 дни, без да посочвате причина. Услугата започва
					веднага щом поръчате: при плащането изрично поисквате това и
					потвърждавате, че разбирате, че ще платите за частта, предоставена
					преди отказа. Започването веднага не отнема правото Ви на отказ. Ако се
					откажете в срока от 14 дни, плащате само предоставената част, а
					останалото Ви възстановяваме; ако не сме Ви помолили да потвърдите
					това, не дължите нищо.
					Можете да се откажете, като ни пишете, от настройките за плащане в
					конзолата или със{" "}
					<Link href="/consumer-rights#bg-withdrawal-form">
						стандартния формуляр за отказ
					</Link>
					. Пълните подробности, включително къде да отнесете спор, са на
					страницата <Link href="/consumer-rights#bg">Права на потребителите</Link>
					.
				</p>
				<p>
					Потребителски спор с нас може да бъде отнесен до Общата помирителна
					комисия в София към Комисията за защита на потребителите (
					<a
						href="https://kzp.bg/bg/pomiritelna-komisiya"
						rel="noopener noreferrer"
						target="_blank"
					>
						kzp.bg/bg/pomiritelna-komisiya
					</a>
					) – органът за алтернативно решаване на спорове с търговци, установени
					в България, включително от потребител, който живее в друга държава от
					Европейския съюз. Не поемаме предварително ангажимент към конкретен
					орган за алтернативно решаване на спорове.
				</p>

				<h3>14. Общи разпоредби</h3>
				<p>
					Никоя от страните не може да прехвърля договора без съгласието на
					другата, освен на свързано лице или във връзка със сливане,
					преобразуване или продажба на всички или почти всички съответни
					активи. Никоя от страните не отговаря за забава, причинена от събития
					извън разумния ѝ контрол. Ако някоя разпоредба е неприложима,
					останалите разпоредби продължават да действат. Неупражняването на право
					не е отказ от него. Тези Общи условия, Политиката за допустима
					употреба, Споразумението за обработване на данни, поръчката и
					посочените политики представляват целия договор между Вас и нас.
				</p>

				<h3>15. Контакт и промени</h3>
				<p>
					Свържете се с нас на{" "}
					<a href="mailto:legal@alethialabs.io">legal@alethialabs.io</a>. Можем
					да изменяме тези Общи условия. Съществените промени се прилагат занапред
					след разумно предизвестие; продължаването на използването след датата,
					от която промяната е в сила, представлява приемане, когато законът
					позволява това. При съществена промяна Ви молим и да приемете новата
					версия при следващото си влизане в конзолата. Промяна в тези Общи
					условия, която повишава цената на платения Ви план или премахва или
					намалява включеното в него, също следва раздел 5.
				</p>
			</section>
		</LegalShell>
	);
}
