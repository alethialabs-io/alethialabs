// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The contact-sales form and its confirmation page (#8257), against the console's public intake
// (apps/console/app/api/enterprise/leads/**). What must hold: every answer the intake gives turns into a
// state the form can show in plain English; the form sends exactly the body the intake reads; the
// confirmation page takes its token from the fragment, sends it in the body, and tells confirmed,
// already-confirmed, expired and broken links apart.

import { describe, expect, it, vi } from "vitest";
import {
	CONTACT_SALES_CONFIRM_PATH,
	CONTACT_SALES_CONFIRM_ROUTE,
	confirmContactSales,
	confirmCopy,
	confirmOutcome,
	messageExcerpt,
	tokenFromHash,
} from "../lib/contact-sales/confirm";
import {
	CONTACT_SALES_INTAKE_PATH,
	contactSalesSchema,
	contactSalesSiteKey,
	intakeErrorMessage,
	intakeOutcome,
	submitContactSales,
	type IntakeOutcome,
} from "../lib/contact-sales/intake";

/** A fetch stub answering `status` with `body` as JSON, recording its calls. */
function answering(status: number, body: unknown) {
	return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** The JSON body a stubbed fetch was called with. */
function sentBody(stub: ReturnType<typeof answering>): unknown {
	const init = stub.mock.calls[0]?.[1];
	return typeof init?.body === "string" ? JSON.parse(init.body) : null;
}

const REQUEST = { email: "ana@kestrel.example", company: "Kestrel Freight", message: "SSO with Okta" };

describe("the form's fields", () => {
	it("accepts what the intake accepts, trimmed", () => {
		const parsed = contactSalesSchema.parse({ email: " ana@kestrel.example ", company: " Kestrel ", message: " SSO ", name: "" });
		expect(parsed).toEqual({ email: "ana@kestrel.example", company: "Kestrel", message: "SSO", name: "" });
	});

	it("says what is wrong with each field, in plain words", () => {
		const result = contactSalesSchema.safeParse({ email: "ana", company: "", message: "x".repeat(2001) });
		expect(result.success).toBe(false);
		const messages = result.success ? {} : Object.fromEntries(result.error.issues.map((i) => [i.path.join("."), i.message]));
		expect(messages).toEqual({
			email: "Enter a valid email address.",
			company: "Enter your company's name.",
			message: "At most 2,000 characters.",
		});
	});
});

describe("sending the form", () => {
	it("posts the fields and the token to the intake, leaving out an empty name", async () => {
		const stub = answering(202, { ok: true });
		expect(await submitContactSales({ ...REQUEST, name: "  " }, "tok", stub)).toEqual({ kind: "sent" });
		expect(stub.mock.calls[0]?.[0]).toBe(CONTACT_SALES_INTAKE_PATH);
		expect(stub.mock.calls[0]?.[1]?.method).toBe("POST");
		expect(sentBody(stub)).toEqual({ ...REQUEST, turnstileToken: "tok" });
	});

	it("sends a name when one was given", async () => {
		const stub = answering(202, { ok: true });
		await submitContactSales({ ...REQUEST, name: "Ana" }, "tok", stub);
		expect(sentBody(stub)).toEqual({ ...REQUEST, name: "Ana", turnstileToken: "tok" });
	});

	it("is a network failure when the request never arrives", async () => {
		const stub = vi.fn<typeof fetch>(async () => {
			throw new TypeError("offline");
		});
		expect(await submitContactSales(REQUEST, "tok", stub)).toEqual({ kind: "network" });
	});

	it("reads every answer the intake gives", () => {
		expect(intakeOutcome(202, { ok: true })).toEqual({ kind: "sent" });
		expect(intakeOutcome(429, { error: "rate_limited" })).toEqual({ kind: "rate_limited" });
		expect(intakeOutcome(400, { error: "challenge_failed" })).toEqual({ kind: "challenge_failed" });
		expect(intakeOutcome(503, { error: "challenge_failed" })).toEqual({ kind: "unavailable" });
		expect(intakeOutcome(503, { error: "unavailable" })).toEqual({ kind: "unavailable" });
		expect(intakeOutcome(400, { error: "Tell us what you need." })).toEqual({ kind: "invalid", message: "Tell us what you need." });
		expect(intakeOutcome(403, { error: "origin_not_allowed" })).toEqual({ kind: "unavailable" });
		expect(intakeOutcome(404, { error: "not_found" })).toEqual({ kind: "unavailable" });
		expect(intakeOutcome(500, null)).toEqual({ kind: "unavailable" });
		expect(intakeOutcome(400, null)).toEqual({ kind: "unavailable" });
	});

	it("explains each failure in plain English, pointing at the inbox when the form cannot help", () => {
		const failures: Exclude<IntakeOutcome, { kind: "sent" }>[] = [
			{ kind: "challenge_failed" },
			{ kind: "invalid", message: "Company is required." },
			{ kind: "rate_limited" },
			{ kind: "unavailable" },
			{ kind: "network" },
		];
		const lines = failures.map(intakeErrorMessage);
		expect(lines[0]).toBe("The bot check did not go through. Try sending again.");
		expect(lines[1]).toBe("Company is required.");
		for (const line of [lines[2], lines[3], lines[4]]) expect(line).toContain("sales@alethialabs.io");
		for (const line of lines) expect(line).not.toMatch(/rate_limited|unavailable|challenge_failed|503|429/);
	});
});

describe("the Turnstile site key", () => {
	it("is the form's own key, else the sign-in widget's, else none", () => {
		expect(contactSalesSiteKey({ CONTACT_SALES_TURNSTILE_SITE_KEY: " own ", NEXT_PUBLIC_TURNSTILE_SITE_KEY: "shared" })).toBe("own");
		expect(contactSalesSiteKey({ CONTACT_SALES_TURNSTILE_SITE_KEY: "", NEXT_PUBLIC_TURNSTILE_SITE_KEY: "shared" })).toBe("shared");
		expect(contactSalesSiteKey({})).toBeNull();
	});
});

describe("the confirmation page", () => {
	it("lives where the deploy points ENTERPRISE_LEAD_CONFIRM_URL", () => {
		expect(CONTACT_SALES_CONFIRM_ROUTE).toBe("/contact/sales/confirm");
	});

	it("takes the token from the fragment the console writes", () => {
		expect(tokenFromHash("#token=abc.def")).toBe("abc.def");
		expect(tokenFromHash("token=a%2Bb")).toBe("a+b");
		expect(tokenFromHash("#utm=x&token=abc")).toBe("abc");
		expect(tokenFromHash("")).toBeNull();
		expect(tokenFromHash("#token=")).toBeNull();
	});

	it("sends the token in the body, never the URL", async () => {
		const stub = answering(200, { ok: true, alreadyConfirmed: false, request: REQUEST });
		expect(await confirmContactSales("abc", stub)).toEqual({ kind: "confirmed", request: REQUEST });
		expect(stub.mock.calls[0]?.[0]).toBe(CONTACT_SALES_CONFIRM_PATH);
		expect(sentBody(stub)).toEqual({ token: "abc" });
	});

	it("tells each answer apart", () => {
		expect(confirmOutcome(200, { ok: true, alreadyConfirmed: true, request: REQUEST })).toEqual({ kind: "already_confirmed", request: REQUEST });
		expect(confirmOutcome(200, { ok: true })).toEqual({ kind: "confirmed", request: null });
		expect(confirmOutcome(200, { nonsense: 1 })).toEqual({ kind: "unavailable" });
		expect(confirmOutcome(410, { error: "expired" })).toEqual({ kind: "expired" });
		expect(confirmOutcome(404, { error: "not_found" })).toEqual({ kind: "not_found" });
		expect(confirmOutcome(429, { error: "rate_limited" })).toEqual({ kind: "rate_limited" });
		expect(confirmOutcome(500, null)).toEqual({ kind: "unavailable" });
	});

	it("is unavailable when the request never arrives", async () => {
		const stub = vi.fn<typeof fetch>(async () => {
			throw new TypeError("offline");
		});
		expect(await confirmContactSales("abc", stub)).toEqual({ kind: "unavailable" });
	});

	it("repeats what was sent once confirmed", () => {
		const copy = confirmCopy({ kind: "confirmed", request: REQUEST });
		expect(copy).toMatchObject({ title: "Request confirmed", replyTo: "ana@kestrel.example", confirmed: true });
		expect(copy.text).toBe("Thanks, it's with our team now. We'll reply to");
		expect(copy.summary).toEqual([
			{ label: "Company", value: "Kestrel Freight" },
			{ label: "Message", value: "SSO with Okta" },
		]);
	});

	it("says a second open was already confirmed, and copes without the echo", () => {
		const copy = confirmCopy({ kind: "already_confirmed", request: null });
		expect(copy.title).toBe("Already confirmed");
		expect(copy.replyTo).toBeNull();
		expect(copy.text).toContain("We'll reply to the address you gave.");
		expect(copy.summary).toEqual([]);
	});

	it("offers to send the form again for an expired or broken link", () => {
		for (const kind of ["expired", "not_found"] as const) {
			const copy = confirmCopy({ kind });
			expect(copy.confirmed).toBe(false);
			expect(copy.actions).toEqual([{ label: "Send the form again", href: "/contact/sales", primary: true }]);
		}
		expect(confirmCopy({ kind: "expired" }).title).toBe("This link has expired");
		expect(confirmCopy({ kind: "not_found" }).title).toBe("This link doesn't work");
	});

	it("shortens a long message for the summary", () => {
		expect(messageExcerpt("a  b\n c")).toBe("a b c");
		const long = messageExcerpt("word ".repeat(100), 20);
		expect(long.endsWith("…")).toBe(true);
		expect(long.length).toBeLessThanOrEqual(21);
	});
});
