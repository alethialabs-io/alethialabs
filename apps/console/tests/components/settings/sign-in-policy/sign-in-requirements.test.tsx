// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656) — Settings › SSO › Sign-in requirements, as the signed-off design and the
// maintainer's answers draw it: E5-UI's row pattern for the three switches (Q12), the turn-on
// confirmation naming who it steps up — counted under the PROPOSED passkeys-only setting (Q11) —, the
// owner refusal with its one action, the plan-gated and lapsed rows, the lifetimes form with presets,
// "Custom…" and the instance's own default (Q6, Q7), the member's read-only view, and the read
// pending and failed. Plus the pure rules in policy-copy.ts.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInPolicyBootstrap } from "@/lib/rpc/procedures/sign-in-policy";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	updateSignInPolicy: vi.fn(),
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/sign-in-policy", () => ({ updateSignInPolicy: h.updateSignInPolicy }));
vi.mock("@/components/shell/account-settings-dialog", () => ({
	AccountSettingsDialog: ({ open, focus }: { open: boolean; focus?: string }) =>
		open ? <div data-testid="account-dialog" data-focus={focus} /> : null,
}));
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="talk-to-sales" /> : null),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import {
	maxAgeLabel,
	minutesInWords,
	presetValueOf,
	MAX_AGE_PRESETS,
	shortens,
} from "@/components/settings/sign-in-policy/policy-copy";
import {
	SignInRequirementsEditor,
	SignInRequirementsReadOnly,
	SignInRequirementsSection,
	switchChange,
} from "@/components/settings/sign-in-policy/sign-in-requirements-section";

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** An owner's read on an entitled org with nothing set; `over` applied. */
function boot(over: Partial<SignInPolicyBootstrap> = {}): SignInPolicyBootstrap {
	return {
		organizationId: "o1",
		policy: {
			requireSecondFactor: false,
			secondFactorPhishingResistantOnly: false,
			requireIdpMfaClaim: false,
			sessionMaxAgeMinutes: null,
			sessionIdleMinutes: null,
		},
		entitlements: { requireSecondFactor: true, sessionPolicy: true },
		canEdit: true,
		wouldStepUp: {
			count: 2,
			members: [
				{ userId: "u1", name: "Ana Petrova", email: "ana@acme.com", reason: "no_second_factor" },
				{ userId: "u2", name: null, email: "bot-owner@acme.com", reason: "no_second_factor" },
			],
		},
		instanceSessionMaxAgeMinutes: 10080,
		...over,
	};
}

/** The editor for `b`. */
function renderEditor(b: SignInPolicyBootstrap) {
	return render(<SignInRequirementsEditor boot={b} orgName="acme" orgSlug="acme" />, { wrapper });
}

/** The row whose title is `title`. */
function row(title: string): HTMLElement {
	const el = screen.getByText(title).closest("[data-slot='policy-row']");
	if (!(el instanceof HTMLElement)) throw new Error(`no row ${title}`);
	return el;
}

beforeEach(() => {
	h.updateSignInPolicy.mockReset();
	h.toast.success.mockReset();
	h.calls.length = 0;
	for (const k of Object.keys(h.handlers)) delete h.handlers[k];
});

describe("the switches, as E5-UI's rows", () => {
	it("each says Off with one Turn on… button; the two that refine the first wait for it", () => {
		renderEditor(boot());
		expect(within(row("Require a second factor")).getByText("Off")).toBeInTheDocument();
		expect(within(row("Require a second factor")).getByRole("button", { name: "Turn on Require a second factor…" })).toBeEnabled();
		expect(within(row("Accept only passkeys and security keys")).getByRole("button", { name: "Turn on Accept only passkeys and security keys…" })).toBeDisabled();
		expect(screen.getAllByText("Turn on Require a second factor first.").length).toBeGreaterThan(0);
	});

	it("a switch that waits for another says so in its row's visible text, not only on the disabled button", () => {
		const first = renderEditor(boot());
		for (const title of ["Accept only passkeys and security keys", "Require MFA from your identity provider"]) {
			const reason = row(title).querySelector("[data-slot='policy-row-blocked-by']");
			expect(reason).toHaveTextContent("Turn on Require a second factor first.");
		}
		expect(row("Require a second factor").querySelector("[data-slot='policy-row-blocked-by']")).toBeNull();
		first.unmount();
		// Once the first is on, nothing waits, and no row carries the line.
		const on = boot();
		on.policy.requireSecondFactor = true;
		renderEditor(on);
		expect(document.querySelector("[data-slot='policy-row-blocked-by']")).toBeNull();
	});

	it("no switch's accessible name is SSO enforcement's bare Turn on… / Turn off…", () => {
		// The section shares Settings › SSO with `enforcement-section.tsx`, whose button is named
		// exactly "Turn on…". The destructive-control audit matches `sso.enforcement.on` by that name
		// as a substring, page-wide, so a switch here named the same made it ambiguous (release gate
		// run 47915717461, "matches 4 controls"). The match below is the audit's own shape.
		const on = boot();
		on.policy.requireSecondFactor = true;
		renderEditor(on);
		expect(screen.queryAllByRole("button", { name: /Turn on…/i })).toHaveLength(0);
		expect(screen.queryAllByRole("button", { name: /Turn off…/i })).toHaveLength(0);
	});

	it("turning on confirms first, naming who it steps up, and saves only that switch", async () => {
		h.updateSignInPolicy.mockResolvedValue({ ok: true, data: boot().policy });
		renderEditor(boot());
		await userEvent.click(within(row("Require a second factor")).getByRole("button", { name: "Turn on Require a second factor…" }));
		const dialog = screen.getByRole("alertdialog", { name: "Tighten acme's sign-in policy?" });
		expect(within(dialog).getByText("Ana Petrova")).toBeInTheDocument();
		expect(within(dialog).getByText("(no name)")).toBeInTheDocument();
		expect(within(dialog).getAllByText("No second factor")).toHaveLength(2);
		expect(h.updateSignInPolicy).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Save and apply" }));
		await waitFor(() => expect(h.updateSignInPolicy).toHaveBeenCalledWith({ requireSecondFactor: true }));
		expect(h.toast.success).not.toHaveBeenCalled(); // the switch shows the saved policy (#10094)
	});

	it("passkeys only counts who it steps up under the PROPOSED setting (Q11)", async () => {
		h.handlers["signInPolicy.policy"] = async () =>
			boot({
				wouldStepUp: {
					count: 3,
					members: [{ userId: "u3", name: "Boris Dimitrov", email: "boris@acme.com", reason: "not_phishing_resistant" }],
				},
			});
		const on = boot();
		on.policy.requireSecondFactor = true;
		renderEditor(on);
		await userEvent.click(within(row("Accept only passkeys and security keys")).getByRole("button", { name: "Turn on Accept only passkeys and security keys…" }));
		const dialog = screen.getByRole("alertdialog");
		expect(await within(dialog).findByText("Boris Dimitrov")).toBeInTheDocument();
		expect(within(dialog).getByText("App only, needs a passkey")).toBeInTheDocument();
		expect(within(dialog).getByText("And 2 more.")).toBeInTheDocument();
		expect(h.calls).toContainEqual({ path: "signInPolicy.policy", input: { proposedPhishingResistantOnly: true } });
	});

	it("the owner refusal stays at the top in the module's words, with the one action that fixes it", async () => {
		h.updateSignInPolicy.mockResolvedValue({
			ok: false,
			error: {
				kind: "conflict",
				message: "Add a passkey or security key to your own account before you require one.",
				code: "OWNER_NEEDS_PASSKEY",
			},
		});
		h.handlers["signInPolicy.policy"] = async () => boot();
		const on = boot();
		on.policy.requireSecondFactor = true;
		renderEditor(on);
		await userEvent.click(within(row("Accept only passkeys and security keys")).getByRole("button", { name: "Turn on Accept only passkeys and security keys…" }));
		const dialog = screen.getByRole("alertdialog");
		await within(dialog).findByText("Ana Petrova");
		await userEvent.click(within(dialog).getByRole("button", { name: "Save and apply" }));
		expect(await screen.findByText("Add a passkey or security key to your own account before you require one.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Add a passkey" }));
		// The dialog is loaded on its first open (components/shell/lazy-dialogs.tsx), so it arrives a tick later.
		expect(await screen.findByTestId("account-dialog")).toHaveAttribute("data-focus", "sign-in-security");
	});

	it("turning off asks once and saves only that switch", async () => {
		h.updateSignInPolicy.mockResolvedValue({ ok: true, data: boot().policy });
		const on = boot();
		on.policy.requireSecondFactor = true;
		renderEditor(on);
		expect(within(row("Require a second factor")).getByText("On")).toBeInTheDocument();
		await userEvent.click(within(row("Require a second factor")).getByRole("button", { name: "Turn off Require a second factor…" }));
		await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Turn off" }));
		await waitFor(() => expect(h.updateSignInPolicy).toHaveBeenCalledWith({ requireSecondFactor: false }));
	});
});

describe("by plan", () => {
	it("without Pro: the switches name the plan and offer the upgrade, never Turn on…", () => {
		renderEditor(boot({ entitlements: { requireSecondFactor: false, sessionPolicy: false } }));
		expect(within(row("Require a second factor")).getByText("Pro")).toBeInTheDocument();
		expect(within(row("Require a second factor")).queryByRole("button")).not.toBeInTheDocument();
		// Δ4 (org settings design 2026-12-31): the lifetimes are text, with no plan badge and no sales
		// link of their own — the page's one upsell below says session limits come with Enterprise.
		const lifetimes = document.querySelector("[data-slot='sign-in-lifetimes-text']");
		if (!(lifetimes instanceof HTMLElement)) throw new Error("no lifetimes");
		expect(within(lifetimes).getByText("Instance default (7 days)")).toBeInTheDocument();
		expect(within(lifetimes).getByText("None")).toBeInTheDocument();
		expect(within(lifetimes).queryByText("Enterprise")).toBeNull();
		expect(screen.queryByText(/Talk to sales/)).toBeNull();
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it("a lapsed plan keeps what it set and offers only the relaxing move", async () => {
		const lapsed = boot({ entitlements: { requireSecondFactor: false, sessionPolicy: false } });
		lapsed.policy.requireSecondFactor = true;
		lapsed.policy.sessionMaxAgeMinutes = 720;
		h.updateSignInPolicy.mockResolvedValue({ ok: true, data: boot().policy });
		renderEditor(lapsed);
		expect(within(row("Require a second factor")).getByText(/Your plan no longer includes this/)).toBeInTheDocument();
		expect(within(row("Require a second factor")).getByRole("button", { name: "Turn off Require a second factor…" })).toBeInTheDocument();
		expect(screen.getByText(/Not in your plan. You can set it back to the instance default. Now: 12 hours./)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Set back to the defaults" }));
		await waitFor(() =>
			expect(h.updateSignInPolicy).toHaveBeenCalledWith({ sessionMaxAgeMinutes: null, sessionIdleMinutes: null }),
		);
	});
});

describe("the lifetimes form", () => {
	it("prints the instance's own lifetime, and offers Save only once something changed", async () => {
		renderEditor(boot());
		expect(screen.getAllByText("Instance default (7 days)").length).toBeGreaterThan(0);
		expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
	});

	it("asks before a shorter lifetime, naming what changes and that it includes your session", async () => {
		h.updateSignInPolicy.mockResolvedValue({ ok: true, data: boot().policy });
		const set = boot();
		set.policy.sessionMaxAgeMinutes = 1440;
		renderEditor(set);
		await userEvent.click(screen.getByRole("combobox", { name: "Session lifetime" }));
		await userEvent.click(await screen.findByRole("option", { name: "12 hours" }));
		await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Tighten acme's sign-in policy?" });
		expect(
			within(dialog).getByText(
				"Session lifetime: 24 hours → 12 hours. Sessions older than that end at their next request in acme, including yours.",
			),
		).toBeInTheDocument();
		expect(h.updateSignInPolicy).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Save and apply" }));
		await waitFor(() => expect(h.updateSignInPolicy).toHaveBeenCalledWith({ sessionMaxAgeMinutes: 720 }));
	});

	it("checks a custom number of minutes against the bounds before anything is sent", async () => {
		renderEditor(boot());
		await userEvent.click(screen.getByRole("combobox", { name: "Idle timeout" }));
		await userEvent.click(await screen.findByRole("option", { name: "Custom…" }));
		await userEvent.type(screen.getByLabelText("Minutes"), "5");
		await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
		expect(await screen.findByText("The idle timeout is a whole number of minutes from 15 to 10080.")).toBeInTheDocument();
		expect(h.updateSignInPolicy).not.toHaveBeenCalled();
	});
});

describe("a member's view", () => {
	it("reads the same rows with no control, and the lifetimes as text; no owner-only lead of its own", () => {
		const member = boot({ canEdit: false, wouldStepUp: null });
		member.policy.requireSecondFactor = true;
		member.policy.sessionMaxAgeMinutes = 720;
		render(<SignInRequirementsReadOnly boot={member} />, { wrapper });
		// Who can change it is said once, in the page's notice (Δ3).
		expect(screen.queryByText(/Only an owner/)).toBeNull();
		expect(within(row("Require a second factor")).getByText("On")).toBeInTheDocument();
		expect(
			screen.getByText(/SAML providers do not report it, so their members confirm a factor in Alethia\./),
		).toBeInTheDocument();
		expect(screen.getByText("12 hours")).toBeInTheDocument();
		expect(screen.getByText("None")).toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});
});

describe("the section's read", () => {
	it("says a failed read with a retry, and draws the member's view for a member", async () => {
		h.handlers["signInPolicy.policy"] = async () => {
			throw new Error("boom");
		};
		const { unmount } = render(<SignInRequirementsSection orgName="acme" orgSlug="acme" />, { wrapper });
		expect(await screen.findByText("Couldn't load the sign-in policy")).toBeInTheDocument();
		unmount();
		h.handlers["signInPolicy.policy"] = async () => boot({ canEdit: false, wouldStepUp: null });
		render(<SignInRequirementsSection orgName="acme" orgSlug="acme" />, { wrapper });
		expect(await screen.findByText("Require a second factor")).toBeInTheDocument();
		expect(document.querySelector("[data-slot='sign-in-requirements-readonly']")).not.toBeNull();
	});
});

describe("policy-copy", () => {
	it("says a lifetime in words, and the instance default with its value", () => {
		expect(minutesInWords(60)).toBe("1 hour");
		expect(minutesInWords(720)).toBe("12 hours");
		expect(minutesInWords(1440)).toBe("24 hours");
		expect(minutesInWords(10080)).toBe("7 days");
		expect(minutesInWords(45)).toBe("45 minutes");
		expect(minutesInWords(90)).toBe("1h 30m");
		expect(maxAgeLabel(null, 10080)).toBe("Instance default (7 days)");
	});

	it("finds a stored lifetime's preset, or Custom", () => {
		expect(presetValueOf(null, MAX_AGE_PRESETS)).toBe("default");
		expect(presetValueOf(720, MAX_AGE_PRESETS)).toBe("720");
		expect(presetValueOf(90, MAX_AGE_PRESETS)).toBe("custom");
	});

	it("calls a change shorter only when sessions would end sooner", () => {
		expect(shortens(null, 720, 10080)).toBe(true);
		expect(shortens(null, 43200, 10080)).toBe(false);
		expect(shortens(720, 1440, 10080)).toBe(false);
		expect(shortens(60, null, 10080)).toBe(false);
		expect(shortens(null, 30, null)).toBe(true);
	});

	it("a pressed switch writes that one setting", () => {
		expect(switchChange({ key: "secondFactorPhishingResistantOnly", on: true })).toEqual({ secondFactorPhishingResistantOnly: true });
		expect(switchChange({ key: "requireIdpMfaClaim", on: false })).toEqual({ requireIdpMfaClaim: false });
	});
});
