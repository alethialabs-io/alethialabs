// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The two refund events through the REAL registered invoice document port (#7972, design PR 2):
// lib/billing/factura/register.ts, lib/billing/invoice-documents.ts and the `issuesFacturi()` gate
// all load unmocked; only the credit-note issuer below them is a spy. Every other webhook test
// replaces the port, which is how the integration suite's 500 (a config mock without
// `deploymentMode`, read by the port on every call) reached the merge queue unseen.
//
//   SELF-MANAGED  both refund events resolve, issue no credit note and make no Stripe read: the
//                 community default is a clean no-op.
//   HOSTED        the same events reach the credit-note issuer, so the self-managed case is not
//                 passing because the port is never consulted.

import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The deployment mode the mocked config answers; each case sets it. */
interface ModeBox {
	current: "hosted" | "self-managed";
}
const mode = vi.hoisted((): ModeBox => ({ current: "self-managed" }));
const stripeReads = vi.hoisted(() => ({ refundsList: vi.fn(), paymentIntentsRetrieve: vi.fn(), invoicesRetrieve: vi.fn() }));

vi.mock("@/lib/billing/config", () => ({
	deploymentMode: () => mode.current,
	isStripeConfigured: () => true,
	getStripeConfig: () => ({ webhookSecret: "whsec_test" }),
}));
vi.mock("@/lib/billing/stripe", () => ({
	getStripe: () => ({
		refunds: { list: stripeReads.refundsList },
		paymentIntents: { retrieve: stripeReads.paymentIntentsRetrieve },
		invoices: { retrieve: stripeReads.invoicesRetrieve },
	}),
}));
vi.mock("@/lib/billing/factura/credit-note", () => ({
	issueCreditNotesForCharge: vi.fn(async () => []),
	issueCreditNoteForRefund: vi.fn(async () => []),
}));
vi.mock("@/lib/billing/invoice-facts", () => ({
	markRefundedInvoice: vi.fn(async () => {}),
	recordInvoiceFacts: vi.fn(async () => {}),
}));
vi.mock("@/lib/analytics/server", () => ({ captureServer: vi.fn(), captureServerException: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ grantAiCredits: vi.fn() }));
vi.mock("@/lib/billing/invoices", () => ({ mirrorPaidInvoice: vi.fn(), setInvoiceStatus: vi.fn() }));
vi.mock("@/lib/billing/payment-methods", () => ({ attemptBackupPayment: vi.fn(async () => null) }));
vi.mock("@/lib/billing/sync", () => ({ syncSubscriptionToBilling: vi.fn(async () => "ignored") }));
vi.mock("@/lib/email/billing-email", () => ({
	sendCreditPackReceiptEmail: vi.fn(),
	sendPaymentFailedEmail: vi.fn(),
	sendReceiptEmail: vi.fn(),
	sendSubscriptionCanceledEmail: vi.fn(),
	sendTrialEndingEmail: vi.fn(),
}));
vi.mock("@/lib/billing/payment-holds/sweeper", () => ({ wakePaymentHoldSweeper: vi.fn() }));
// The shadow experiment's live hook (lib/billing/shadow/schedule.ts): a spy, so the order is observable.
vi.mock("@/lib/billing/shadow/schedule", () => ({ scheduleShadowCreditNotes: vi.fn(), scheduleShadowExperiment: vi.fn() }));

import { issueCreditNoteForRefund, issueCreditNotesForCharge } from "@/lib/billing/factura/credit-note";
import { hostedInvoiceDocuments } from "@/lib/billing/factura/register";
import { getInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { scheduleShadowCreditNotes } from "@/lib/billing/shadow/schedule";
import { handleStripeEvent, type WebhookHoldPort } from "@/lib/billing/webhook-handler";

/** A hold port with no holds: the refund cases here are about the document, not the nudge. */
function noHolds(): WebhookHoldPort {
	return {
		heldInvoice: vi.fn(async () => null),
		holdNamesSubscription: vi.fn(async () => false),
		nudgeSubscription: vi.fn(async () => 0),
		nudgeRefund: vi.fn(async () => 0),
	};
}

/** A Stripe event of `type` around `object`, typed the way the dispatcher receives it. */
function eventOf(type: "charge.refunded" | "charge.refund.updated", object: unknown): Stripe.Event {
	const raw: unknown = { id: `evt_${type}`, object: "event", type, created: 1_790_856_000, data: { object } };
	return JSON.parse(JSON.stringify(raw));
}

const CHARGE = { id: "ch_1", object: "charge", payment_intent: "pi_1", refunded: true, refunds: { data: [] } };
const REFUND = { id: "re_1", object: "refund", charge: "ch_1", payment_intent: "pi_1", status: "succeeded", metadata: {} };

beforeEach(() => {
	mode.current = "self-managed";
	vi.mocked(issueCreditNoteForRefund).mockClear();
	vi.mocked(issueCreditNotesForCharge).mockClear();
	vi.mocked(scheduleShadowCreditNotes).mockClear();
	for (const read of Object.values(stripeReads)) read.mockClear();
});

describe("refund events through the registered invoice document port", () => {
	it("the webhook handler's import registered the per-call hosted port", () => {
		expect(getInvoiceDocuments()).toBe(hostedInvoiceDocuments);
	});

	it("SELF-MANAGED: charge.refund.updated resolves and issues no credit note", async () => {
		await expect(handleStripeEvent(eventOf("charge.refund.updated", REFUND), { holds: noHolds() })).resolves.toBeDefined();
		expect(issueCreditNoteForRefund).not.toHaveBeenCalled();
		for (const read of Object.values(stripeReads)) expect(read).not.toHaveBeenCalled();
	});

	it("SELF-MANAGED: charge.refunded resolves and issues no credit note", async () => {
		await expect(handleStripeEvent(eventOf("charge.refunded", CHARGE), { holds: noHolds() })).resolves.toBeDefined();
		expect(issueCreditNotesForCharge).not.toHaveBeenCalled();
		for (const read of Object.values(stripeReads)) expect(read).not.toHaveBeenCalled();
	});

	it("HOSTED: both refund events reach the credit-note issuer", async () => {
		mode.current = "hosted";
		await handleStripeEvent(eventOf("charge.refund.updated", REFUND), { holds: noHolds() });
		await handleStripeEvent(eventOf("charge.refunded", CHARGE), { holds: noHolds() });
		expect(issueCreditNoteForRefund).toHaveBeenCalledTimes(1);
		expect(issueCreditNotesForCharge).toHaveBeenCalledTimes(1);
	});

	it("HOSTED: each refund event schedules the shadow experiment with the source the port got, after it", async () => {
		mode.current = "hosted";
		vi.mocked(issueCreditNoteForRefund).mockImplementationOnce(async () => {
			expect(scheduleShadowCreditNotes).not.toHaveBeenCalled();
			return [];
		});
		await handleStripeEvent(eventOf("charge.refund.updated", REFUND), { holds: noHolds() });
		expect(scheduleShadowCreditNotes).toHaveBeenLastCalledWith({ providerChargeId: "ch_1", providerRefundId: "re_1", raw: REFUND });
		await handleStripeEvent(eventOf("charge.refunded", CHARGE), { holds: noHolds() });
		expect(scheduleShadowCreditNotes).toHaveBeenLastCalledWith({ providerChargeId: "ch_1", raw: CHARGE });
		expect(scheduleShadowCreditNotes).toHaveBeenCalledTimes(2);
	});

	it("does not schedule the shadow experiment when the live credit-note path throws", async () => {
		mode.current = "hosted";
		vi.mocked(issueCreditNotesForCharge).mockRejectedValueOnce(new Error("store down"));
		await expect(handleStripeEvent(eventOf("charge.refunded", CHARGE), { holds: noHolds() })).rejects.toThrow("store down");
		expect(scheduleShadowCreditNotes).not.toHaveBeenCalled();
	});
});
