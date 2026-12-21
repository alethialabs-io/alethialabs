// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6953: the sign-in form runs on the wizard engine (components/auth/sign-in.wizard.ts).
//
//   - the step is the URL's `?step=`, so a link opens a step and browser Back moves between steps;
//   - sending the code is the email step's irreversible gate: only this tab's record of the
//     server's answer moves the form past it, so a refresh on the code step, Back, or a second
//     Continue with the same address never emails a second code. A different address is a new send;
//   - the "no account" answer is a step of its own, behind the same gate;
//   - on an OAuth resume, Back works the same and the signed query the auth client sends is untouched.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	/** The page's query: written to the address bar, which the form's steps read and write. */
	set search(value: string) {
		window.history.replaceState(null, "", value ? `/login?${value}` : "/login");
	},
	get search(): string {
		return window.location.search.replace(/^\?/, "");
	},
	push: vi.fn(),
	sendVerificationOtp: vi.fn(),
	signInEmailOtp: vi.fn(),
	requestEmailCode: vi.fn(),
	hardNavigate: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(window.location.search),
	useRouter: () => ({ push: h.push, replace: vi.fn() }),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		signIn: { social: vi.fn(), emailOtp: h.signInEmailOtp },
		emailOtp: { sendVerificationOtp: h.sendVerificationOtp },
	},
}));
vi.mock("@/app/server/actions/auth", () => ({ requestEmailCode: h.requestEmailCode }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("@/components/shell/hard-navigate", () => ({ hardNavigate: h.hardNavigate }));

import { AuthForm } from "@/components/auth/auth-form";
import { readPrefillEmail, writePrefillEmail } from "@/components/auth/prefill-email";
import { clearSentCode, readSentCode, writeSentCode } from "@/components/auth/sent-code";
import { signInWizard } from "@/components/auth/sign-in.wizard";
import { signedOAuthQuery } from "@/lib/auth/oauth-resume";
import { STEP_PARAM } from "@/lib/query/view-url-params";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

beforeEach(() => {
	document.elementFromPoint = () => null;
	localStorage.clear();
	sessionStorage.clear();
	clearSentCode();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	h.search = "";
	for (const fn of [h.push, h.sendVerificationOtp, h.signInEmailOtp, h.requestEmailCode, h.hardNavigate]) {
		fn.mockReset();
	}
	h.requestEmailCode.mockResolvedValue({ outcome: "send-otp" });
	h.sendVerificationOtp.mockResolvedValue({ data: { success: true }, error: null });
});

/** Lets the wizard engine finish booting: it asks the email step's gate before it moves anywhere. */
async function booted(): Promise<void> {
	await act(async () => {});
}

/** The browser's Back button: a history traversal, which fires `popstate`. */
async function browserBack(): Promise<void> {
	await act(async () => {
		const traversed = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
		window.history.back();
		await traversed;
	});
}

/** The step the address bar names. */
function urlStep(): string | null {
	return new URLSearchParams(window.location.search).get(STEP_PARAM);
}

/** Each step, by its heading. */
const onProviders = () => screen.findByRole("heading", { name: "Sign in to Alethia" });
const onEmail = () => screen.findByRole("heading", { name: "Sign in with email" });
const onCode = () => screen.findByRole("heading", { name: /enter your code/i });
const onNoAccount = () => screen.findByRole("heading", { name: /no account for this email/i });

/** Clicks the email step's Continue. */
function continueWithEmail(): void {
	fireEvent.click(screen.getByRole("button", { name: /^continue with email/i }));
}

/** Opens the form on the email step for `email` and sends it a code. Returns its unmount. */
async function sendCodeTo(email: string): Promise<() => void> {
	h.search = `email=${encodeURIComponent(email)}`;
	const { unmount } = render(<AuthForm mode="login" />);
	await booted();
	continueWithEmail();
	await onCode();
	return unmount;
}

describe("the definition", () => {
	it("is providers, email, code and no-account, with the send as the email step's revisitable gate", () => {
		expect(signInWizard.steps.map((step) => step.id)).toEqual(["providers", "email", "code", "no-account"]);
		const gates = signInWizard.steps.map((step) =>
			step.gate?.kind === "irreversible" ? { id: step.id, revisitable: step.gate.revisitable } : null,
		);
		expect(gates.filter((gate) => gate !== null)).toEqual([{ id: "email", revisitable: true }]);
		expect(signInWizard.draft).toBeNull();
	});
});

describe("the step comes from the URL", () => {
	it.each([
		["", "Sign in to Alethia"],
		["step=providers", "Sign in to Alethia"],
		["step=email", "Sign in with email"],
		["email=ada%40example.com", "Sign in with email"],
		["step=nonsense", "Sign in to Alethia"],
	])("?%s opens on %s", async (search, heading) => {
		h.search = search;
		render(<AuthForm mode="login" />);
		await booted();
		expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
	});

	it("never opens a step past the email step without this tab's record of a send", async () => {
		h.search = "email=ada%40example.com&step=no-account";
		render(<AuthForm mode="login" />);
		await booted();
		await onEmail();
		expect(urlStep()).toBe("email");
	});
});

describe("browser Back moves between steps", () => {
	it("goes back from the email step to the sign-in options", async () => {
		render(<AuthForm mode="login" />);
		await booted();
		fireEvent.click(screen.getByRole("button", { name: /^continue with email/i }));
		await onEmail();
		expect(urlStep()).toBe("email");

		await browserBack();

		await onProviders();
	});

	it("goes back from the code to the email step, and Continue with the same address sends nothing", async () => {
		await sendCodeTo("ada@example.com");
		expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1);

		await browserBack();
		await onEmail();
		expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com");

		continueWithEmail();
		await onCode();
		expect(h.requestEmailCode).toHaveBeenCalledTimes(1);
		expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1);
	});

	it("sends again for a different address", async () => {
		await sendCodeTo("ada@example.com");
		await browserBack();
		await onEmail();

		fireEvent.change(screen.getByLabelText("Work email"), { target: { value: "grace@example.com" } });
		continueWithEmail();

		await waitFor(() => expect(h.sendVerificationOtp).toHaveBeenCalledTimes(2));
		await onCode();
		expect(screen.getByText("grace@example.com")).toBeInTheDocument();
		// The address is the tab's record's, never the URL's (no personal data in the address bar).
		expect(new URLSearchParams(window.location.search).get("email")).toBeNull();
	});

	it("'Change' is a step of its own: Back returns to the code", async () => {
		await sendCodeTo("ada@example.com");
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		await onEmail();

		await browserBack();

		await onCode();
		expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1);
	});
});

describe("the Resend wait survives a refresh (#8271)", () => {
	/** Opens the form on the code step for an address this tab sent a code to `agoMs` ago. */
	async function reopenedAfter(agoMs: number, resends = 0): Promise<HTMLElement> {
		writeSentCode("login", "ada@example.com", "code", Date.now() - agoMs, resends);
		h.search = "email=ada%40example.com&step=code";
		render(<AuthForm mode="login" />);
		await booted();
		await onCode();
		return screen.getByRole("button", { name: /^resend/i });
	}

	it("shows the seconds really left, closed, instead of an open Resend", async () => {
		const resend = await reopenedAfter(10_000);
		expect(resend.textContent).toMatch(/^Resend in 0:(19|20)$/);
		expect(resend).toBeDisabled();
		fireEvent.click(resend);
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();
	});

	it("keeps the escalated wait of a code that was itself a resend", async () => {
		const resend = await reopenedAfter(30_000, 2);
		expect(resend.textContent).toMatch(/^Resend in 1:(29|30)$/);
		expect(resend).toBeDisabled();
	});

	it("a sent code reopened in the same tab is still waiting", async () => {
		const unmount = await sendCodeTo("ada@example.com");
		unmount();
		render(<AuthForm mode="login" />);
		await booted();
		await onCode();
		expect(screen.getByRole("button", { name: /^resend/i }).textContent).toMatch(/^Resend in 0:(29|30)$/);
	});

	it("a Resend writes its count into the record, so the next wait escalates", async () => {
		const resend = await reopenedAfter(60_000);
		expect(resend.textContent).toBe("Resend code");
		fireEvent.click(resend);
		await waitFor(() => expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1));
		expect(readSentCode("login", "ada@example.com")).toMatchObject({ resends: 1 });
		await waitFor(() =>
			expect(screen.getByRole("button", { name: /^resend/i }).textContent).toMatch(/^Resend in (1:00|0:59)$/),
		);
	});
});

describe("a refresh on the code step never sends again", () => {
	it("reopens on the code field and sends nothing", async () => {
		const unmount = await sendCodeTo("ada@example.com");
		expect(urlStep()).toBe("code");

		// The reload: a fresh form on the same address, in the same tab.
		unmount();
		render(<AuthForm mode="login" />);
		await booted();

		await onCode();
		expect(h.requestEmailCode).toHaveBeenCalledTimes(1);
		expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1);
	});

	it("only a deliberate Resend asks for another code", async () => {
		writeSentCode("login", "ada@example.com", "code", Date.now() - 60_000);
		h.search = "email=ada%40example.com&step=code";
		render(<AuthForm mode="login" />);
		await booted();
		await onCode();
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "Resend code" }));

		await waitFor(() => expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1));
	});

	it("a wrong code keeps the person on the code step with the refusal shown", async () => {
		h.signInEmailOtp.mockResolvedValue({
			data: null,
			error: { status: 400, statusText: "", code: "INVALID_OTP", message: "server text" },
		});
		await sendCodeTo("ada@example.com");
		fireEvent.paste(window, { clipboardData: { getData: () => "000000" } });

		expect((await screen.findByRole("alert")).textContent).toBe("That code didn’t work — try again.");
		expect(urlStep()).toBe("code");
	});

	it("a verified code forgets the record", async () => {
		h.signInEmailOtp.mockResolvedValue({ data: { user: {} }, error: null });
		await sendCodeTo("ada@example.com");
		fireEvent.paste(window, { clipboardData: { getData: () => "123456" } });

		await waitFor(() => expect(h.push).toHaveBeenCalledWith("/dashboard"));
		expect(readSentCode("login", "ada@example.com")).toBeNull();
	});
});

describe("no account for this address", () => {
	beforeEach(() => {
		h.requestEmailCode.mockResolvedValue({ outcome: "no-account" });
	});

	it("is a step in the URL, a refresh stays on it, and the prompt is not emailed twice", async () => {
		h.search = "email=ada%40example.com";
		const { unmount } = render(<AuthForm mode="login" />);
		await booted();
		continueWithEmail();
		await onNoAccount();
		expect(urlStep()).toBe("no-account");

		unmount();
		render(<AuthForm mode="login" />);
		await booted();

		await onNoAccount();
		expect(h.requestEmailCode).toHaveBeenCalledTimes(1);
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();
	});

	it("'Use a different email' goes back to the email step", async () => {
		h.search = "email=ada%40example.com";
		render(<AuthForm mode="login" />);
		await booted();
		continueWithEmail();
		await onNoAccount();

		fireEvent.click(screen.getByRole("button", { name: /use a different email/i }));

		await onEmail();
		expect(urlStep()).toBe("email");
	});

	it("an answer on /login never stands in for a send on /signup", async () => {
		writeSentCode("login", "ada@example.com", "no-account");
		h.requestEmailCode.mockResolvedValue({ outcome: "send-otp" });
		h.search = "email=ada%40example.com";
		render(<AuthForm mode="signup" />);
		await booted();

		continueWithEmail();

		await waitFor(() => expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1));
		await screen.findByRole("heading", { name: /enter your code/i });
	});
});

describe("the address never rides in the URL between the auth pages", () => {
	it("an inbound ?email= fills the field, leaves the address bar, and is handed over in the tab", async () => {
		h.search = "email=ada%40example.com&next=%2Facme";
		render(<AuthForm mode="login" />);
		await booted();
		await onEmail();
		expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com");
		await waitFor(() => expect(window.location.search).not.toContain("example.com"));
		expect(urlStep()).toBe("email");
		expect(new URLSearchParams(window.location.search).get("next")).toBe("/acme");
		expect(readPrefillEmail()).toBe("ada@example.com");
	});

	it("'Create an account' from no-account goes to /signup with no address in the URL", async () => {
		h.requestEmailCode.mockResolvedValue({ outcome: "no-account" });
		h.search = "email=ada%40example.com&next=%2Facme";
		render(<AuthForm mode="login" />);
		await booted();
		continueWithEmail();
		await onNoAccount();

		fireEvent.click(screen.getByRole("button", { name: "Create an account" }));

		expect(h.push).toHaveBeenCalledWith("/signup?next=%2Facme");
		for (const [href] of h.push.mock.calls) expect(String(href)).not.toContain("example.com");
		expect(readPrefillEmail()).toBe("ada@example.com");
	});

	it("the page opened next in the tab starts on the email step with the handed-over address", async () => {
		writePrefillEmail("ada@example.com");
		h.search = "";
		render(<AuthForm mode="signup" />);
		await booted();

		await screen.findByRole("heading", { name: "Sign up with email" });
		expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com");
		expect(urlStep()).toBe("email");
		expect(window.location.search).not.toContain("example.com");
	});

	it("a handed-over address wins over the remembered one", async () => {
		useAuthPrefsStore.setState({ lastMethod: "email", lastEmail: "bob@example.com" });
		writePrefillEmail("ada@example.com");
		render(<AuthForm mode="signup" />);
		await booted();
		await screen.findByRole("heading", { name: "Sign up with email" });
		expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com");
	});

	it("a verified sign-in forgets the hand-off", async () => {
		h.signInEmailOtp.mockResolvedValue({ data: { user: {} }, error: null });
		await sendCodeTo("ada@example.com");
		expect(readPrefillEmail()).toBe("ada@example.com");
		fireEvent.paste(window, { clipboardData: { getData: () => "123456" } });
		await waitFor(() => expect(h.push).toHaveBeenCalledWith("/dashboard"));
		expect(readPrefillEmail()).toBeNull();
	});
});

describe("on an OAuth resume", () => {
	/** The provider's signed-out redirect to /login (placeholder values), with an address. */
	const SIGNED =
		"response_type=code&client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s" +
		"&exp=4102444800&ba_iat=1&ba_param=client_id&ba_param=exp&sig=abc&email=ada%40example.com";

	it("Back works the same, nothing is sent twice, and the signed query never moves", async () => {
		h.search = SIGNED;
		const signed = signedOAuthQuery(window.location.search);
		render(<AuthForm mode="login" />);
		await booted();
		continueWithEmail();
		await onCode();

		await browserBack();
		await onEmail();
		continueWithEmail();
		await onCode();

		expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1);
		expect(signed).not.toBeNull();
		expect(signedOAuthQuery(window.location.search)).toBe(signed);
	});
});
