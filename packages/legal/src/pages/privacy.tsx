// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CURRENT_LEGAL_OPERATOR, LEGAL_ENTITY } from "@repo/legal/entity";
import type { Metadata } from "next";
import Link from "next/link";
import { LegalShell } from "@/components/legal/legal-shell";

export const metadata: Metadata = {
	title: "Privacy Policy",
	description:
		"How Alethia collects, uses, shares, and protects personal data.",
};

/** Public GDPR privacy notice for Alethia's website and hosted service. */
export default function PrivacyPage() {
	return (
		<LegalShell title="Privacy Policy" lastUpdated="December 7, 2026">
			<p>
				This notice explains how <strong>{CURRENT_LEGAL_OPERATOR}</strong>, EIK{" "}
				{LEGAL_ENTITY.registrationNumber}, at {LEGAL_ENTITY.registeredAddress}{" "}
				(“Alethia Labs”, “we”, “us”), processes personal data for
				alethialabs.io, the hosted Alethia control plane, the alethia CLI, and
				support services (the “Service”). We are the controller for account,
				website, security, billing, and support data. When
				Alethia processes infrastructure data solely on a business customer’s
				instructions, that customer is the controller and we are its processor
				under our <Link href="/legal/dpa">Data Processing Addendum</Link>.
			</p>

			<h2>1. Data we process</h2>
			<h3>Account and organization data</h3>
			<p>
				Email address, name, avatar, provider identifier, authentication events,
				organization membership, role, and account preferences. Social sign-in
				may come from GitHub, GitLab, Bitbucket, or Google. Email sign-in uses a
				one-time code.
			</p>
			<h3>Infrastructure and service data</h3>
			<p>
				Project configuration, repositories and commit references, provisioning
				jobs, infrastructure plans, state, evidence receipts, audit events,
				operational logs, support conversations, AI assistant conversations and
				the project context sent with them, and the metadata needed to manage
				your environments. Customer-supplied content can contain personal
				data, so you should submit only what is needed.
			</p>
			<h3>Credentials and connected services</h3>
			<p>
				Git-provider OAuth tokens are encrypted at rest. Cloud connections
				retain only federation configuration such as role, tenant, project,
				audience, and issuer identifiers.{" "}
				<strong>
					On AWS, Google Cloud, Azure, and Alibaba Cloud, Alethia stores no
					cloud access key;
				</strong>{" "}
				access uses short-lived, federated credentials. Clouds without
				federation (such as Hetzner) use a scoped API token you supply, which
				we store encrypted at rest, or not at all when you run your own runner.
				API keys you enter for a connector are stored encrypted at rest.
			</p>
			<h3>Billing and payment data</h3>
			<p>
				We sell paid plans, usage charges, and AI credit packs ourselves, so we
				are the controller of the billing data for a card purchase: your name or
				company name, billing address, country, whether you buy as a consumer or
				for a business, any VAT number you give (and the answer of the European
				Commission’s VIES system about it), what you bought, the amounts, the
				VAT charged, and the invoices (фактури) and credit notes we issue.
			</p>
			<p>
				Card payments are processed by <strong>Stripe</strong> (Stripe Payments
				Europe, Limited, Ireland), which acts as our payment processor and also
				calculates the VAT on each sale.{" "}
				<strong>
					Card details are entered into Stripe’s payment form and go directly to
					Stripe; Alethia never receives or stores your card number
				</strong>
				. From Stripe we receive what we need to bill you: the card brand, its
				last four digits and expiry date, and whether each payment succeeded.
				Stripe also processes payment data as an independent controller for its
				own legal duties, such as fraud prevention and anti-money-laundering
				checks, under{" "}
				<a
					href="https://stripe.com/privacy"
					rel="noopener noreferrer"
					target="_blank"
				>
					its own privacy policy
				</a>
				.
			</p>
			<p>
				Enterprise contracts are invoiced by us directly and paid by bank
				transfer; for those we process billing contact details, organization,
				invoice, and payment records. See{" "}
				<Link href="/legal/subprocessors">Subprocessors</Link> for each
				provider’s role and location.
			</p>
			<h3>Release emails</h3>
			<p>
				We email account holders when a new official Alethia release ships,
				and anyone who subscribes on our{" "}
				<Link href="/releases">Releases page</Link>. For this we keep your
				email address and whether you are subscribed to each kind of email we
				send.
			</p>
			<h3>Device, security, and optional telemetry data</h3>
			<p>
				We process IP address, user agent, request timing, security events, and
				diagnostic logs needed to deliver and protect the Service. Product
				analytics, Web Vitals, and client-error diagnostics are optional. They
				are disabled by default and controlled through{" "}
				<strong>Privacy settings</strong> as a single choice.{" "}
				<strong>
					We do not record sessions: there is no session replay, and no choice
					that could enable one.
				</strong>{" "}
				If your browser sends <strong>Global Privacy Control</strong>, we honour
				it as a standing opt-out and optional analytics stays off — including if
				an earlier acceptance is stored on your device. Withdrawing the choice
				deletes the analytics provider’s identifiers and browser storage from
				your device. Analytics uses internal account and organization identifiers rather than
				names or email addresses. Prompts and model outputs are not sent to
				product analytics. Separately, proportionate server and migration errors
				and structured operational logs may be sent to PostHog to secure,
				diagnose, and maintain the hosted Service. Those records must not
				contain cloud credentials, prompts, model output, or customer secrets.
			</p>

			<h2>2. Purposes and legal bases</h2>
			<ul>
				<li>
					<strong>Contract:</strong> create accounts, authenticate users,
					provide the Service, execute requested deployments, provide support,
					and sell and bill paid plans.
				</li>
				<li>
					<strong>Legitimate interests:</strong> secure the Service, prevent
					abuse, maintain reliability, investigate server and migration
					failures, process proportionate operational logs, keep necessary
					business and audit records, and email account holders when a new
					official Alethia release ships. You can object to release emails at
					any time: turn off <strong>Release emails</strong> in account
					settings, or use the unsubscribe link in any release email.
				</li>
				<li>
					<strong>Legal obligation:</strong> tax, accounting, issuing and keeping
					invoices, reporting card sales to the Bulgarian National Revenue
					Agency, fraud prevention, lawful requests, and protection of legal
					rights.
				</li>
				<li>
					<strong>Consent:</strong> optional browser product analytics, Web
					Vitals, and client-error diagnostics — one choice, off until you make
					it, and withdrawable at any time through Privacy settings. Release
					emails for people who subscribe on the Releases page and confirm
					through the link we email them, withdrawable from any release email.
				</li>
			</ul>

			<h2>3. Where data is processed</h2>
			<p>
				The primary hosted control plane, PostgreSQL database, and S3-compatible
				object storage run in Hetzner’s <code>fsn1</code> location in Germany.
				Cloudflare processes edge-network and security data. Transactional email
				and release emails are delivered through Amazon Web Services (Amazon
				SES) in its Frankfurt, Germany region (eu-central-1), which also keeps
				the release-email list. PostHog EU Cloud processes the
				telemetry and operational data described above. Other active providers
				are listed on our{" "}
				<Link href="/legal/subprocessors">Subprocessors page</Link>.
			</p>

			<h2>4. Sharing and international transfers</h2>
			<p>
				We disclose data only to service providers needed to run the Service, to
				connected providers at your direction, during a lawful corporate
				transaction, to protect rights or safety, or when legally required.
				Stripe processes card payments in the EEA and, through the card
				networks, worldwide. We give the tax authority the data the law
				requires about our sales. Some providers may process data outside the
				EEA. A restricted transfer is
				enabled only where an applicable transfer mechanism and supplementary
				safeguards have been recorded. Contact us for the applicable mechanism
				and a copy of the relevant safeguards, subject to lawful redactions.
			</p>

			<h2>5. Retention</h2>
			<ul>
				<li>
					Account, organization, and project records: while the account is
					active, then deleted or anonymized after closure unless law or a
					dispute requires longer retention.
				</li>
				<li>Provisioning job logs: 30 days by default.</li>
				<li>Fleet-action records: 90 days by default.</li>
				<li>Authorization activity records: 365 days by default.</li>
				<li>
					Removed cloud inventory and capability observations: 7 days by
					default.
				</li>
				<li>
					Support and contractual correspondence: up to 3 years after the matter
					closes.
				</li>
				<li>
					Invoices (фактури), credit notes, and the accounting records behind
					them: 10 years from the start of the year after the year they were
					issued, as the Bulgarian Accountancy Act requires. Other tax records:
					the period Bulgarian tax law requires.
				</li>
				<li>
					Release-email list: your address and subscription status, until you
					unsubscribe or delete your account. After you unsubscribe we keep
					your address and that choice, so that we never add you again.
				</li>
				<li>
					PostHog product analytics, errors, and logs: for the shortest
					period needed for the stated analysis, diagnosis, security, or
					reliability purpose, subject to the configured provider retention and
					quarterly review. Current configured periods are available from
					privacy@alethialabs.io.
				</li>
			</ul>
			<p>
				Self-hosted operators choose their own retention periods and are
				responsible for their own privacy notices. Deletion from encrypted
				backups may occur on the backup rotation rather than immediately;
				restored data is re-subjected to the deletion request.
			</p>

			<h2>6. Security</h2>
			<p>
				We use encryption in transit and at rest, encrypted integration tokens,
				short-lived cloud credentials, tenant-scoped authorization, Row Level
				Security, least-privilege access, audit records, secret scrubbing, and
				bounded retention. No system is completely secure. Report suspected
				vulnerabilities to{" "}
				<a href="mailto:security@alethialabs.io">security@alethialabs.io</a>.
			</p>

			<h2>7. Your rights</h2>
			<p>
				Depending on applicable law, you may request access, correction,
				deletion, restriction, portability, or objection; withdraw consent; and
				complain to a supervisory authority. We may need to verify identity and
				may retain data where an exemption or legal duty applies. Start a
				request at <Link href="/privacy/requests">Privacy requests</Link>.
			</p>
			<p>
				In Bulgaria, the supervisory authority is the{" "}
				<a href={LEGAL_ENTITY.dpa.url}>
					{LEGAL_ENTITY.dpa.name} ({LEGAL_ENTITY.dpa.localName})
				</a>
				. You may also contact the authority where you live or work.
			</p>

			<h2>8. Automated decisions and children</h2>
			<p>
				We do not make decisions producing legal or similarly significant
				effects solely by automated means. The Service is for business and
				professional use and is not directed to children under 16.
			</p>

			<h2>9. Contact and changes</h2>
			<p>
				Privacy questions may be sent to{" "}
				<a href="mailto:privacy@alethialabs.io">privacy@alethialabs.io</a> or by
				post to {LEGAL_ENTITY.registeredAddress}. We have not appointed a Data
				Protection Officer because our current processing does not require one.
				We will update the date above and provide additional notice when a
				material change requires it.
			</p>
		</LegalShell>
	);
}
