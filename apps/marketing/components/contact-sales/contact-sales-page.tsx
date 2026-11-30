// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The contact-sales page (design c1), #8257: what Enterprise is for and what happens next on the left,
// the form on the right. It is the site's one Enterprise form; /contact keeps demos, services projects
// and everything else.

import type { Metadata } from "next";
import { SiteShell } from "@repo/brand/site-shell";
import { disp, eyebrow, mono, Wrap } from "@repo/brand/site-primitives";
import { contactSalesSiteKey } from "@/lib/contact-sales/intake";
import { ContactSalesForm } from "./contact-sales-form";

/** The metadata of the contact-sales page. */
export const CONTACT_SALES_METADATA: Metadata = {
	title: "Talk to sales",
	description:
		"Ask about Alethia Enterprise: single sign-on, custom roles, audit log export, an SLA and an annual contract. A person replies.",
	alternates: { canonical: "/contact/sales" },
};

/** What happens after Send, in order. */
const NEXT_STEPS = [
	"You confirm your email address.",
	"Someone on our team replies with answers or a call time.",
	"If it fits, we start a free 14 to 30 day pilot.",
];

/** The left column: eyebrow, heading, one sentence, the next steps, and the signed-in route. */
function Intro() {
	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 20, minWidth: 0 }}>
			<span style={eyebrow}>Enterprise</span>
			<h1
				style={{
					...disp,
					margin: 0,
					fontSize: "clamp(36px, 5vw, 48px)",
					fontWeight: 600,
					lineHeight: 1.05,
					letterSpacing: "var(--tracking-display)",
					color: "var(--text-primary)",
				}}
			>
				Talk to sales
			</h1>
			<p style={{ margin: 0, maxWidth: 420, fontSize: 16, lineHeight: 1.55, color: "var(--text-secondary)" }}>
				For SSO, custom roles, audit log export, an SLA and an annual contract. Tell us what you need and a person will reply.
			</p>
			<ol style={{ listStyle: "none", margin: "8px 0 0", padding: 0, borderTop: "1px solid var(--border)" }}>
				{NEXT_STEPS.map((step, i) => (
					<li
						key={step}
						style={{ display: "flex", gap: 16, padding: "14px 0", borderBottom: "1px solid var(--border)", fontSize: 14, color: "var(--text-secondary)" }}
					>
						<span aria-hidden="true" style={{ ...mono, flex: "0 0 22px", fontSize: 12, color: "var(--text-primary)" }}>
							{String(i + 1).padStart(2, "0")}
						</span>
						{step}
					</li>
				))}
			</ol>
			<p style={{ margin: 0, fontSize: 13, color: "var(--text-tertiary)" }}>
				Already use Alethia?{" "}
				<a href="/login" style={{ color: "var(--text-secondary)", textDecoration: "underline", textUnderlineOffset: 2 }}>
					Sign in
				</a>{" "}
				and use Talk to sales on the Billing page. Your organization is filled in for you.
			</p>
		</div>
	);
}

/**
 * The whole page. The Turnstile site key is read from the running server's environment on each request
 * (the route is dynamic), so a key added after the image was built takes effect on the next restart.
 */
export function ContactSalesPage() {
	const siteKey = contactSalesSiteKey(process.env);
	return (
		<SiteShell>
			<section style={{ position: "relative", overflow: "hidden", borderBottom: "1px solid var(--border)" }}>
				<div className="ah-grid-bg" />
				<Wrap style={{ position: "relative", paddingBlock: "64px 80px" }}>
					<div className="grid grid-cols-1 gap-10 lg:grid-cols-[1fr_460px] lg:gap-14 lg:items-start">
						<Intro />
						<div className="min-w-0">
							<ContactSalesForm siteKey={siteKey} />
						</div>
					</div>
				</Wrap>
			</section>
		</SiteShell>
	);
}
