// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The order confirmation (CRD art. 8(7)) states ONE withdrawal position for a consumer: the service
// started straight away. Since #8434 checkout refuses a consumer order without the immediate-start
// request (lib/billing/immediate-start.ts can only produce `performanceStart: "immediate"`), so the
// "you asked us to wait" form had no producer and was removed. These cases pin what is left.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { render } from "@react-email/components";
import { formatDate } from "@repo/format";
import { WITHDRAWAL_PERIOD_DAYS } from "@repo/legal/commerce";
import { describe, expect, it } from "vitest";
import {
	BG_LEGAL_SENTENCES,
	COPY,
	EN_LEGAL_SENTENCES,
	OrderConfirmationEmail,
	type OrderConfirmationEmailProps,
	SUBJECT,
	subject,
} from "@/emails/order-confirmation";
import { BG_FOOTER_LINK_LABELS } from "@/emails/billing-shared";

const ORDER: OrderConfirmationEmailProps = {
	orgName: "Acme Cloud",
	productLabel: "Pro",
	totalLabel: "€120.00",
	capacity: "consumer",
	renewsAutomatically: true,
	termsVersion: "2026-08-24",
	withdrawalEndsLabel: "Sep 7, 2026",
};

/** The email for `props`, rendered to plain text with whitespace runs collapsed. */
async function plain(props: OrderConfirmationEmailProps): Promise<string> {
	const out = await render(OrderConfirmationEmail(props), { plainText: true });
	return out.replace(/\s+/g, " ");
}

describe("OrderConfirmationEmail withdrawal block", () => {
	it("tells a consumer the service started straight away and the withdrawal is proportional", async () => {
		const text = await plain(ORDER);
		expect(text).toContain("Your 14-day right to withdraw");
		expect(text).toContain(
			"Because you asked us to start straight away and confirmed you understood the consequence, " +
				"you would pay only for the part supplied before you withdraw",
		);
		expect(text).not.toContain("asked us to wait");
	});

	it("carries no withdrawal block for an organization", async () => {
		const text = await plain({ ...ORDER, capacity: "organization", withdrawalEndsLabel: undefined });
		expect(text).not.toContain("right to withdraw");
		expect(text).not.toContain("start straight away");
	});
});

/**
 * A sealed legal page's source as prose: JSX tags stripped, `{" "}` and the withdrawal-period constant
 * resolved, whitespace collapsed — so a sentence the page wraps across lines or around a `<strong>`
 * still matches.
 */
function pageProse(page: "terms" | "consumer-rights"): string {
	const file = fileURLToPath(
		new URL(`../../../../../packages/legal/src/pages/${page}.tsx`, import.meta.url),
	);
	return readFileSync(file, "utf8")
		.replace(/\{" "\}/g, " ")
		.replace(/\{WITHDRAWAL_PERIOD_DAYS\}/g, String(WITHDRAWAL_PERIOD_DAYS))
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.replace(/ ([.,:])/g, "$1");
}

/** The Bulgarian section (`#bg`) of a sealed page's prose. */
function bgSection(page: "terms" | "consumer-rights"): string {
	const raw = readFileSync(
		fileURLToPath(new URL(`../../../../../packages/legal/src/pages/${page}.tsx`, import.meta.url)),
		"utf8",
	);
	expect(raw).toContain('<section id="bg" lang="bg">');
	const prose = pageProse(page);
	// The prose loses the tag, so anchor on the section's first Bulgarian heading instead.
	const anchor = page === "terms" ? "Общи условия (на български език)" : "Права на потребителите (на български език)";
	const at = prose.indexOf(anchor);
	expect(at).toBeGreaterThan(-1);
	return prose.slice(at);
}

const BG_ORDER: OrderConfirmationEmailProps = {
	...ORDER,
	locale: "bg-BG",
	consumerRightsUrl: "https://alethialabs.io/consumer-rights#bg",
	withdrawalFormUrl: "https://alethialabs.io/consumer-rights#bg-withdrawal-form",
	refundPolicyUrl: "https://alethialabs.io/refunds#bg",
};

describe("OrderConfirmationEmail in English", () => {
	it("the English refunds sentence is the sealed English Terms' own, verbatim", () => {
		const prose = pageProse("terms");
		const english = prose.slice(0, prose.indexOf("Общи условия (на български език)"));
		const R = EN_LEGAL_SENTENCES.refunds;
		expect(english).toContain(`${R.before} ${R.link}${R.after}`);
	});
});

describe("OrderConfirmationEmail in Bulgarian", () => {
	it("every Bulgarian legal sentence is in the Bulgarian Terms or Consumer rights page, verbatim", () => {
		const terms = bgSection("terms");
		const rights = bgSection("consumer-rights");
		const S = BG_LEGAL_SENTENCES;
		for (const sentence of [S.right, S.immediateStart]) expect(terms).toContain(sentence);
		for (const sentence of [S.proportional, S.toldBefore]) expect(rights).toContain(sentence);
		for (const parts of [S.howToWithdraw, S.fullDetails]) {
			expect(terms).toContain(`${parts.before} ${parts.link}${parts.after}`);
		}
		expect(terms).toContain(`${S.cancelAnyTime.before} ${S.cancelAnyTime.link}${S.cancelAnyTime.after}`);
		expect(terms).toContain(S.cancelEffect);
		// Terms §5 „Възстановяване на суми“ — the refunds sentence (#8542).
		expect(terms).toContain(`${S.refunds.before} ${S.refunds.link}${S.refunds.after}`);
		// The Bulgarian footer names the Terms and the Privacy Policy as the Bulgarian Terms do.
		expect(terms).toContain(BG_FOOTER_LINK_LABELS.terms);
		expect(terms).toContain(BG_FOOTER_LINK_LABELS.privacy);
		// The withdrawal callout's label is the Consumer rights page's own Bulgarian heading.
		expect(rights).toContain(COPY["bg-BG"].withdrawalLabel);
	});

	it("renders a BG consumer's confirmation in Bulgarian, with the Bulgarian rights links", async () => {
		const out = await plain(BG_ORDER);
		const bg = COPY["bg-BG"];
		for (const label of [bg.productLabel, bg.totalLabel, bg.renewsLabel, bg.termsVersionLabel, bg.buyingAsLabel]) {
			expect(out).toContain(label);
		}
		expect(out).toContain(bg.consumer);
		expect(out).toContain(BG_LEGAL_SENTENCES.right);
		expect(out).toContain(BG_LEGAL_SENTENCES.immediateStart);
		expect(out).toContain(BG_LEGAL_SENTENCES.proportional);
		expect(out).toContain(BG_LEGAL_SENTENCES.cancelEffect);
		expect(out).toContain(BG_LEGAL_SENTENCES.refunds.after);
		expect(out).toContain("https://alethialabs.io/refunds#bg");
		expect(out).toContain("Sep 7, 2026");
		expect(out).toContain("https://alethialabs.io/consumer-rights#bg-withdrawal-form");
		expect(out).toContain("https://alethialabs.io/consumer-rights#bg");
		// No English wording leaks into the Bulgarian email.
		expect(out).not.toContain("right to withdraw");
		expect(out).not.toContain("Total paid");
		expect(out).not.toContain("There is no refund for the unused part");
		expect(out).not.toContain("Refunds follow our");
		// The footer says why the email came, in Bulgarian too (#8542).
		expect(out).toContain("Получавате този имейл, защото управлявате плащанията на организация в Alethia.");
		expect(out).not.toContain("manage billing for an Alethia organization");
	});

	it("prints a Bulgarian withdrawal deadline without a doubled full stop", async () => {
		const ends = formatDate("2026-12-16T10:00:00Z", "date", "UTC", "bg-BG");
		expect(ends).toBe("16.12.2026 г.");
		const out = await plain({ ...BG_ORDER, withdrawalEndsLabel: ends });
		expect(out).toContain("Срок за отказ: до 16.12.2026 г. ");
		expect(out).not.toContain("г..");
		// An English-shaped label still gets its full stop.
		expect(await plain(BG_ORDER)).toContain("Срок за отказ: до Sep 7, 2026.");
	});

	it("marks the Bulgarian email's language and localises its footer", async () => {
		const html = await render(OrderConfirmationEmail(BG_ORDER));
		expect(html).toContain('lang="bg"');
		expect(html).toContain("https://alethialabs.io/terms#bg");
		const out = await plain(BG_ORDER);
		expect(out).toContain(BG_FOOTER_LINK_LABELS.terms);
		expect(out).toContain(BG_FOOTER_LINK_LABELS.privacy);
		expect(out).toContain("Документация");
		const en = await render(OrderConfirmationEmail(ORDER));
		expect(en).toContain('lang="en"');
		expect(en).not.toContain("terms#bg");
	});

	it("renders a non-BG consumer's confirmation in English, unchanged", async () => {
		const out = await plain(ORDER);
		expect(out).toContain("Order confirmed");
		expect(out).toContain(
			"You can withdraw from this contract until Sep 7, 2026, without giving a reason.",
		);
		expect(out).toContain(
			"To withdraw in writing instead, you can use the model withdrawal form at https://alethialabs.io/consumer-rights#withdrawal-form.",
		);
		expect(out).toContain(
			"Cancelling stops the next renewal and your access continues to the end of the period you have already paid for.",
		);
		// #8542: the Terms §5 refunds sentence replaced "There is no refund for the unused part.",
		// which contradicted it for a first payment.
		expect(out).not.toContain("There is no refund for the unused part");
		expect(out).toContain(EN_LEGAL_SENTENCES.refunds.after);
		expect(out).toContain("https://alethialabs.io/refunds");
		expect(out).toContain("Total paid (incl. tax)");
		expect(out).not.toContain(BG_LEGAL_SENTENCES.right);
	});

	it("the subject follows the locale, and both languages cover every word", () => {
		expect(subject()).toBe("Your Alethia order");
		expect(subject("en")).toBe(SUBJECT.en);
		expect(subject("bg-BG")).toBe("Вашата поръчка в Alethia");
		expect(Object.keys(COPY["bg-BG"]).sort()).toEqual(Object.keys(COPY.en).sort());
	});
});
