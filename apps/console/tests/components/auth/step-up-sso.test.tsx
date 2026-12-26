// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E5-UI (#8650) — the SSO step-up screen, state by state as the design draws it: a member (the
// provider button, where they come back to, the way out), an owner (the email-code route, said before
// it is used), the code step (a refused code is the field's error; a good one enters), a failed
// provider, and two verified providers.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	send: vi.fn(),
	signIn: vi.fn(),
	navigate: vi.fn(),
}));

vi.mock("next-runtime-env", () => ({ env: () => undefined }));
vi.mock("@/lib/auth/client", () => ({
	authClient: { emailOtp: { sendVerificationOtp: h.send }, signIn: { emailOtp: h.signIn } },
}));
vi.mock("@/components/shell/hard-navigate", () => ({ hardNavigate: h.navigate }));
vi.mock("@/components/auth/auth-form", () => ({ SignupChallenge: () => null }));

import { StepUpSso, type StepUpSsoProps } from "@/components/auth/step-up-sso";
import { EN_MESSAGES } from "@/i18n/messages";

/** The screen's sentences, from the English catalogue the test translator renders. */
const STEP_UP_CODE_REFUSED = EN_MESSAGES.auth.stepUpSso.codeRefused;
const STEP_UP_CODE_SEND_FAILED = EN_MESSAGES.auth.stepUpSso.codeSendFailed;
import { SSO_REQUIRED_MESSAGE } from "@/lib/validations/sso-enforcement";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

/** A member of acme with one verified provider, returning to a project; `over` applied. */
function props(over: Partial<StepUpSsoProps> = {}): StepUpSsoProps {
	return {
		org: { id: ORG, name: "acme" },
		email: "bo@acme.com",
		owner: false,
		providers: [{ providerId: "okta", domains: ["acme.com"] }],
		next: "/acme/projects/web",
		fallback: "/acme",
		failed: null,
		personalHref: "/~",
		...over,
	};
}

beforeEach(() => {
	// input-otp asks the layout engine where its slots are; jsdom has none.
	document.elementFromPoint = () => null;
	h.send.mockReset();
	h.signIn.mockReset();
	h.navigate.mockReset();
});

describe("the SSO step-up screen", () => {
	it("a member: the gate's sentence, Continue with the provider, where they return, and the way out", async () => {
		render(<StepUpSso {...props()} />);
		expect(screen.getByRole("heading", { level: 1, name: "Sign in through acme's identity provider" })).toBeTruthy();
		expect(screen.getByText(SSO_REQUIRED_MESSAGE)).toBeTruthy();
		expect(screen.getByText("/acme/projects/web")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /email code/ })).toBeNull();
		expect(screen.getByRole("link", { name: "Go to your personal organization" })).toHaveAttribute("href", "/~");
		await userEvent.setup().click(screen.getByRole("button", { name: "Continue with okta" }));
		expect(h.navigate).toHaveBeenCalledWith(
			`/step-up/sso/start?org=${ORG}&provider=okta&next=%2Facme%2Fprojects%2Fweb`,
		);
		expect(screen.getByRole("button", { name: "Opening okta…" })).toHaveAttribute("aria-busy", "true");
	});

	it("an owner: the email-code route, with what it records said before it is used", () => {
		render(<StepUpSso {...props({ owner: true, email: "ana@acme.com" })} />);
		const route = document.querySelector("[data-slot='step-up-owner-route']");
		if (!(route instanceof HTMLElement)) throw new Error("no owner route");
		expect(within(route).getByText("or, as an owner")).toBeTruthy();
		expect(within(route).getByRole("button", { name: "Enter with an email code" })).toBeTruthy();
		expect(route.textContent).toContain("We'll send a code to ana@acme.com");
		expect(route.textContent).toContain("Your entry is written to the activity log and every owner of acme is emailed.");
		expect(screen.queryByRole("link", { name: "Go to your personal organization" })).toBeNull();
	});

	it("the owner's code: sent to the signed-in address; a refused code is the field's error; a good one enters", async () => {
		h.send.mockResolvedValue({ error: null });
		h.signIn.mockResolvedValueOnce({ error: { code: "INVALID_OTP", status: 400 } }).mockResolvedValueOnce({ error: null });
		render(<StepUpSso {...props({ owner: true, email: "ana@acme.com" })} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Enter with an email code" }));
		await screen.findByRole("heading", { level: 1, name: "Enter the code we emailed you" });
		expect(h.send).toHaveBeenCalledWith({ email: "ana@acme.com", type: "sign-in" });
		expect(screen.getByText("This entry will be written to the activity log and emailed to every owner of acme.")).toBeTruthy();

		// The sixth digit submits on its own, as the sign-in form's code step does.
		await user.keyboard("123456");
		expect(await screen.findByText(STEP_UP_CODE_REFUSED)).toBeTruthy();
		expect(h.signIn).toHaveBeenCalledTimes(1);
		expect(h.signIn).toHaveBeenCalledWith({ email: "ana@acme.com", otp: "123456" });
		expect(h.navigate).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Enter acme" }));
		await waitFor(() => expect(h.navigate).toHaveBeenCalledWith("/acme/projects/web"));
	});

	it("a code that could not be sent stays on the first step and says so", async () => {
		h.send.mockResolvedValue({ error: { status: 500 } });
		render(<StepUpSso {...props({ owner: true })} />);
		await userEvent.setup().click(screen.getByRole("button", { name: "Enter with an email code" }));
		expect(await screen.findByText(STEP_UP_CODE_SEND_FAILED)).toBeTruthy();
		expect(screen.queryByRole("heading", { name: "Enter the code we emailed you" })).toBeNull();
	});

	it("a failed provider: one generic sentence, and Try it again", () => {
		render(<StepUpSso {...props({ failed: { providerId: "okta" } })} />);
		expect(screen.getByRole("alert").textContent).toBe(
			"Couldn't sign you in through okta. It may be unavailable, or it refused the sign-in. Try again, or ask your identity provider's admin.",
		);
		expect(screen.getByRole("button", { name: "Try okta again" })).toBeTruthy();
	});

	it("two verified providers: one button each, in the order given (the domain match first), with their domains", () => {
		render(
			<StepUpSso
				{...props({
					providers: [
						{ providerId: "okta", domains: ["acme.com"] },
						{ providerId: "entra", domains: ["eu.acme.com"] },
					],
				})}
			/>,
		);
		const buttons = screen.getAllByRole("button", { name: /Continue with/ });
		expect(buttons.map((b) => b.textContent)).toEqual(["Continue with oktaacme.com", "Continue with entraeu.acme.com"]);
		expect(screen.getByText(/comes first/)).toBeTruthy();
	});
});
