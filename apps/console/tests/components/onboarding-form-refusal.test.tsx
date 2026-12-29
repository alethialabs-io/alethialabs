// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The onboarding form (WIZ-W6, #6929; redrawn 2026-12-29 as one question): the name, its address
// behind Edit, the terms box and Continue. One server call; every refusal shown where it belongs.
//
// History this file keeps: #5415 — an address the server refuses must be SHOWN inline (a thrown
// refusal was a production digest); #5453 — a hyphen must be typeable into the address. Both travel
// through `finishOnboarding`'s field refusals.
//
// New with the redraw: no plan and no payer facts (they moved to purchase time); the name is
// prefilled and focused; an address another org holds offers a free one in one click.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const finishOnboarding = vi.fn();
const suggestOrgSlug = vi.fn();
const toastError = vi.fn();
const replace = vi.fn();
const push = vi.fn();

vi.mock("@/app/server/actions/onboarding", () => ({
	finishOnboarding: (...args: unknown[]) => finishOnboarding(...args),
	suggestOrgSlug: (...args: unknown[]) => suggestOrgSlug(...args),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("sonner", () => ({
	toast: { error: (...args: unknown[]) => toastError(...args), success: vi.fn() },
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace, refresh: vi.fn() }),
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/org-url", () => ({ orgHost: () => "alethialabs.io" }));

import { OnboardingForm, type OnboardingFormProps } from "@/components/auth/onboarding-form";
import { unnamedControls } from "../support/accessible-names";

const RESERVED = "That slug is reserved — try another.";
const TAKEN = "That slug is taken — try another.";
const TERMS = [
	{ id: "terms", title: "Terms of Service", version: "2026-08-24", path: "/terms", firstAcceptance: true },
];

/** Renders the form for an owner's freshly provisioned primary org. */
function renderIt(overrides: Partial<OnboardingFormProps> = {}) {
	const props: OnboardingFormProps = {
		org: { id: "org-1", name: "Acme", slug: "acme", logo: null, role: "owner" },
		viewerId: "user-1",
		terms: [],
		destination: null,
		...overrides,
	};
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<OnboardingForm {...props} />
		</QueryClientProvider>,
	);
}

/** The submit button. */
function createButton() {
	return screen.getByRole("button", { name: /^continue$/i });
}

beforeEach(() => {
	vi.clearAllMocks();
	// Reset, not only cleared: a queued `mockResolvedValueOnce` must not leak into the next test.
	finishOnboarding.mockReset();
	sessionStorage.clear();
	suggestOrgSlug.mockResolvedValue({ taken: false, suggestion: null });
});

describe("OnboardingForm — the one question", () => {
	it("prefills the provisioned name, focuses it, and shows the address with Edit", () => {
		renderIt({ org: { id: "org-1", name: "Acme Cloud", slug: "acme-cloud", logo: null, role: "owner" } });

		const name = screen.getByRole("textbox", { name: "Name your organization" });
		expect(name).toHaveValue("Acme Cloud");
		expect(name).toHaveFocus();
		expect(screen.getByText("alethialabs.io/", { exact: false })).toHaveTextContent("alethialabs.io/acme-cloud");
		expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Address" })).toBeNull();
		expect(screen.queryByRole("radiogroup")).toBeNull();
	});

	it("has every control named", () => {
		const { container } = renderIt({ terms: TERMS });
		expect(unnamedControls(container)).toEqual([]);
	});

	it("moves the address with the name until the address itself is edited", async () => {
		const user = userEvent.setup();
		renderIt();

		const name = screen.getByRole("textbox", { name: "Name your organization" });
		await user.clear(name);
		await user.type(name, "Blue Fin");
		expect(screen.getByText("alethialabs.io/", { exact: false })).toHaveTextContent("alethialabs.io/blue-fin");
	});

	it("refuses an empty name under the field, without a call", async () => {
		const user = userEvent.setup();
		renderIt();

		await user.clear(screen.getByRole("textbox", { name: "Name your organization" }));
		await user.click(createButton());

		// The address follows the name, so an empty name is an empty address too: both say so.
		expect(await screen.findByText("Give it a name. You can change it later.")).toHaveAttribute("role", "alert");
		expect(finishOnboarding).not.toHaveBeenCalled();
	});
});

describe("OnboardingForm — an address someone else holds", () => {
	it("opens the address, says it is taken, and fills the free one in one click", async () => {
		finishOnboarding.mockResolvedValueOnce({
			ok: false,
			error: { kind: "validation", message: TAKEN, fields: { slug: [TAKEN] } },
		});
		finishOnboarding.mockResolvedValueOnce({ ok: true, data: { slug: "acme-cloud" } });
		suggestOrgSlug.mockResolvedValue({ taken: true, suggestion: "acme-cloud" });
		const user = userEvent.setup();
		renderIt();

		await user.click(createButton());

		expect(await screen.findByRole("button", { name: "Use acme-cloud" })).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent(TAKEN);
		await user.click(screen.getByRole("button", { name: "Use acme-cloud" }));
		expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("acme-cloud");
		await user.click(createButton());

		await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/acme-cloud/~/new"));
		expect(finishOnboarding.mock.calls[1]?.[0]).toMatchObject({ slug: "acme-cloud" });
	});
});

describe("OnboardingForm — an address the server refuses (#5415)", () => {
	it("renders the server's sentence under the address, opens it and stays on the form", async () => {
		finishOnboarding.mockResolvedValue({
			ok: false,
			error: { kind: "validation", message: RESERVED, fields: { slug: [RESERVED] } },
		});
		const user = userEvent.setup();
		renderIt();

		expect(screen.queryByRole("textbox", { name: "Address" })).toBeNull();
		await user.click(createButton());

		expect(await screen.findByRole("alert")).toHaveTextContent(RESERVED);
		expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("acme");
		expect(toastError).not.toHaveBeenCalled();
		expect(replace).not.toHaveBeenCalled();
		expect(createButton()).toBeEnabled();
	});

	it("routes a name refusal to the name field, not the slug", async () => {
		finishOnboarding.mockResolvedValue({
			ok: false,
			error: {
				kind: "validation",
				message: "Give your organization a name.",
				fields: { name: ["Give your organization a name."] },
			},
		});
		const user = userEvent.setup();
		renderIt();

		await user.click(createButton());

		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(/give your organization a name/i);
		expect(alert.id).toBe("org-name-error");
		expect(screen.queryByRole("textbox", { name: "Address" })).toBeNull();
	});

	it("toasts an unexpected failure with its reference and never presents it as a field error", async () => {
		finishOnboarding.mockResolvedValue({ ok: false, error: { kind: "unexpected", ref: "ab12cd34" } });
		const user = userEvent.setup();
		renderIt();

		await user.click(createButton());

		await vi.waitFor(() => expect(toastError).toHaveBeenCalled());
		expect(String(toastError.mock.calls[0]?.[0])).toMatch(/ab12cd34/);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(replace).not.toHaveBeenCalled();
	});
});

describe("OnboardingForm — finishing", () => {
	it("sends one call and lands on the new-project screen, replacing this page", async () => {
		finishOnboarding.mockResolvedValue({ ok: true, data: { slug: "acme" } });
		const user = userEvent.setup();
		renderIt();

		await user.click(createButton());

		await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/acme/~/new"));
		expect(push).not.toHaveBeenCalled();
		expect(finishOnboarding).toHaveBeenCalledTimes(1);
		expect(finishOnboarding.mock.calls[0]?.[0]).toMatchObject({
			name: "Acme",
			slug: "acme",
			acceptedDocuments: [],
		});
	});

	it("goes to the `next` it was given instead", async () => {
		finishOnboarding.mockResolvedValue({ ok: true, data: { slug: "acme" } });
		const user = userEvent.setup();
		renderIt({ destination: "/start?plan=team" });

		await user.click(createButton());

		await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/start?plan=team"));
	});

	it("submits once however many times the button is pressed", async () => {
		let resolve: (value: unknown) => void = () => undefined;
		finishOnboarding.mockReturnValue(
			new Promise((r) => {
				resolve = r;
			}),
		);
		const user = userEvent.setup();
		renderIt();

		await user.click(createButton());
		const busy = await screen.findByRole("button", { name: /creating/i });
		expect(busy).toBeDisabled();
		await user.click(busy);
		resolve({ ok: true, data: { slug: "acme" } });

		await vi.waitFor(() => expect(replace).toHaveBeenCalled());
		expect(finishOnboarding).toHaveBeenCalledTimes(1);
	});
});

// #5453 — the URL field re-slugged on every keystroke and trimmed a trailing dash.
describe("OnboardingForm — typing a hyphen into the address", () => {
	it("keeps the typed hyphen, and submits the slug with a trailing one trimmed", async () => {
		finishOnboarding.mockResolvedValue({ ok: true, data: { slug: "my-team" } });
		const user = userEvent.setup();
		renderIt();

		await user.click(screen.getByRole("button", { name: "Edit" }));
		const slugBox = screen.getByRole("textbox", { name: "Address" });
		await user.clear(slugBox);
		await user.type(slugBox, "my-");
		expect(slugBox).toHaveValue("my-");
		await user.type(slugBox, "team-");
		expect(slugBox).toHaveValue("my-team-");
		await user.click(createButton());

		await vi.waitFor(() => expect(finishOnboarding).toHaveBeenCalled());
		expect(finishOnboarding.mock.calls[0]?.[0]).toMatchObject({ name: "Acme", slug: "my-team" });
	});
});

describe("OnboardingForm — the inline terms box", () => {
	it("starts unticked, names the version, and refuses to submit until it is ticked", async () => {
		const user = userEvent.setup();
		renderIt({ terms: TERMS });

		const box = screen.getByRole("checkbox", {
			name: /I have read and accept the Terms of Service \(version 2026-08-24\)/,
		});
		expect(box).not.toBeChecked();
		await user.click(createButton());

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Tick the box to accept the Terms of Service.",
		);
		expect(finishOnboarding).not.toHaveBeenCalled();
	});

	it("sends the documents it showed, at the versions it printed, once ticked", async () => {
		finishOnboarding.mockResolvedValue({ ok: true, data: { slug: "acme" } });
		const user = userEvent.setup();
		renderIt({ terms: TERMS });

		await user.click(screen.getByRole("checkbox", { name: /I have read and accept/ }));
		await user.click(createButton());

		await vi.waitFor(() => expect(finishOnboarding).toHaveBeenCalled());
		const sent = finishOnboarding.mock.calls[0]?.[0];
		expect(sent).toMatchObject({ acceptedDocuments: [{ id: "terms", version: "2026-08-24" }] });
		expect(typeof sent.clientTimestamp).toBe("string");
	});

	it("links the Terms and the Privacy Policy notice", () => {
		renderIt({ terms: TERMS });

		expect(screen.getByRole("link", { name: "Terms of Service" })).toHaveAttribute(
			"href",
			expect.stringMatching(/\/terms$/),
		);
		expect(screen.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
			"href",
			expect.stringMatching(/\/privacy$/),
		);
	});

	it("shows no box when nothing is awaiting acceptance", () => {
		renderIt({ terms: [] });

		expect(screen.queryByRole("checkbox")).toBeNull();
	});
});
