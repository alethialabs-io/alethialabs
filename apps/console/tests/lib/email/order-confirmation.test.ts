// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The order confirmation (CRD art. 8(7)) states ONE withdrawal position for a consumer: the service
// started straight away. Since #8434 checkout refuses a consumer order without the immediate-start
// request (lib/billing/immediate-start.ts can only produce `performanceStart: "immediate"`), so the
// "you asked us to wait" form had no producer and was removed. These cases pin what is left.

import { render } from "@react-email/components";
import { describe, expect, it } from "vitest";
import { OrderConfirmationEmail, type OrderConfirmationEmailProps } from "@/emails/order-confirmation";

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
