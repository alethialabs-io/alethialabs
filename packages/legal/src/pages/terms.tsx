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

/** Public hosted-service terms, distinct from the software licences. */
export default function TermsPage() {
	return (
		<LegalShell title="Terms of Service" lastUpdated="December 31, 2026">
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
				informational; review a plan before applying it. Alethia uses
				short-lived federation and does not store static cloud access keys.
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
				Before you place an order, the checkout shows the total price you will
				pay, including VAT, the billing period, whether the subscription renews,
				and how to end it.
			</p>

			<h3>How the contract is made</h3>
			<p>
				A plan shown on our website or in the console is an invitation to order,
				not an offer. You order by completing the checkout: you choose the plan,
				give your billing details, check and correct them, and press the button
				that places the order. The contract is made when the payment succeeds.
				We then confirm the order by email. The contract is concluded in
				English. We keep a record of your order and of the version of these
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
				for a period of the same length. If we change the price of your plan, we
				tell you at least 30 days before the new price applies to a renewal, and
				you can cancel before then. You can cancel at any time from the billing
				settings in the console. Cancellation stops the next renewal, and access
				continues to the end of the period you have already paid for.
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
				фактура. If you are a consumer, this is in addition to — and does not
				replace — your statutory right to withdraw, described in section 13 and
				on the <Link href="/consumer-rights">Consumer rights</Link> page.
			</p>

			<h3>Enterprise and services</h3>
			<p>
				Enterprise subscriptions and professional services agreed in a signed
				order are concluded directly with {CURRENT_LEGAL_OPERATOR} and paid by
				bank transfer against our фактура. The signed order sets their price,
				term, and refund terms.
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

			<h2>8. Service changes and availability</h2>
			<p>
				We may improve or change the Service and may discontinue a material
				feature on reasonable notice when practicable. No service-level
				commitment applies unless stated in a signed order. We may perform
				maintenance and may suspend the Service for security, legal,
				non-payment, or operational reasons.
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
				permitted by law.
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
				the contract within 14 days without giving a reason. At checkout you
				choose whether the service starts straight away or after those 14 days.
				If you choose to start straight away, we ask you to request it expressly
				and to confirm that you understand you will pay for the part supplied
				before you withdraw. If you then withdraw, you pay only for that part; if
				we did not ask you to confirm it, you owe nothing. You can withdraw by
				writing to us or from the billing settings in the console. Full details,
				including where to take a dispute, are on the{" "}
				<Link href="/consumer-rights">Consumer rights</Link> page. We do not
				commit to any particular alternative dispute resolution body.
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
				acceptance where permitted by law.
			</p>
		</LegalShell>
	);
}
