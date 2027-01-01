// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E5-UI (#8650) — Settings › Single sign-on › Enforcement, state by state, as the signed-off
// design draws it: off and on for an owner, read-only (lapsed, and never bought), an admin and a
// member, no verified provider, the turn-on confirmation with who it would lock out (nobody, a few,
// more than the read names), turning off, and the read pending and failed.
//
// Org settings design 2026-12-31: the verified providers and domains are no longer repeated here
// (Δ2) — when enforced, the summary names the domains invitations are held to; only an owner sees a
// button, and who may change it is said once in the page's notice, not in a tooltip (Δ3); the lead
// says "a connected identity provider" (Δ6).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SsoProviderRow } from "@/app/server/actions/sso";
import type { SsoEnforcementState, SsoLockoutMember } from "@/lib/rpc/procedures/sso-enforcement";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	setSsoEnforcement: vi.fn(),
	toast: { success: vi.fn(), error: vi.fn() },
	handlers: {} as Record<string, FakeHandler>,
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/sso",
	useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("@/app/server/actions/sso-enforcement", () => ({ setSsoEnforcement: h.setSsoEnforcement }));
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="talk-to-sales" /> : null),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { EnforcementCard, EnforcementSection } from "@/components/settings/sso-policy/enforcement-section";
import { useSsoVerifyTarget } from "@/components/settings/sso/verify-target";
import { SSO_ENFORCEMENT_NEEDS_VERIFIED_PROVIDER } from "@/lib/validations/sso-enforcement";

/** One provider row. */
function provider(providerId: string, domainVerified = true, domain = "acme.com"): SsoProviderRow {
	return {
		id: `row-${providerId}`,
		providerId,
		domain,
		issuer: `https://${providerId}.example`,
		type: "saml",
		domainVerified,
		ssoUrl: null,
		certFingerprint: null,
		clientId: null,
		idpEntityId: null,
		cert: null,
		linkedAccounts: 0,
	};
}

/** A locked-out member. */
function locked(n: number, reason: SsoLockoutMember["reason"], name: string | null = `Member ${n}`): SsoLockoutMember {
	return { userId: `u-${n}`, name, email: `m${n}@${reason === "no_sso_identity" ? "acme.com" : "gmail.test"}`, reason };
}

/** An entitled owner's org with one verified provider, off, three locked out; `over` applied. */
function state(over: Partial<SsoEnforcementState> = {}): SsoEnforcementState {
	return {
		entitled: true,
		enforced: false,
		readOnly: false,
		canManage: true,
		ownerEmailCodeBypass: true,
		verifiedProviders: 1,
		verifiedDomains: ["acme.com"],
		updatedAt: null,
		updatedBy: null,
		wouldLockOut: {
			count: 3,
			byReason: { outside_verified_domains: 2, no_sso_identity: 1 },
			members: [
				locked(1, "no_sso_identity", "Bo Lind"),
				locked(2, "outside_verified_domains", "Cara Diaz"),
				locked(3, "outside_verified_domains", null),
			],
		},
		...over,
	};
}

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The card for `s`, with `providers`. */
function renderCard(s: SsoEnforcementState, providers: SsoProviderRow[] = [provider("okta")]) {
	return render(<EnforcementCard state={s} providers={providers} orgName="acme" orgSlug="acme" />, { wrapper });
}

beforeEach(() => {
	h.setSsoEnforcement.mockReset();
	h.toast.success.mockReset();
	h.toast.error.mockReset();
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
});

describe("the Enforcement row, by state and by who is looking", () => {
	it("owner, not enforced: a badge, Turn on…, the lock-out fact, and the owners' entry linking to Activity", () => {
		renderCard(state());
		const card = document.querySelector("[data-slot='sso-enforcement']");
		if (!(card instanceof HTMLElement)) throw new Error("no card");
		expect(within(card).getByText("Not enforced")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Turn on…" })).toBeEnabled();
		expect(within(card).getByText(/Members must sign in through a connected identity provider to enter acme\./)).toBeTruthy();
		// Δ2: the provider table above already shows each provider, its domain and its status.
		expect(within(card).queryByText("Verified providers")).toBeNull();
		expect(within(card).queryByText("Verified domains")).toBeNull();
		expect(within(card).getByText(/3 members have not signed in through okta yet\. You'll see who before you confirm\./)).toBeTruthy();
		expect(within(card).getByText(/If the identity provider breaks/)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Activity" })).toHaveAttribute(
			"href",
			"/acme/~/settings/activity?eventTokens=type%3Asession",
		);
	});

	it("owner, enforced: who turned it on and when, Turn off…, the invite note, and no lock-out row", () => {
		renderCard(
			state({
				enforced: true,
				updatedAt: new Date("2026-12-05T10:00:00Z"),
				updatedBy: { name: "Ana Petrova", email: "ana@acme.com" },
			}),
		);
		expect(screen.getByText("Enforced")).toBeTruthy();
		expect(screen.getByText(/Turned on by Ana Petrova on 5 Dec 2026\./)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Turn off…" })).toBeEnabled();
		expect(screen.getByText(/Only addresses in acme\.com can be invited while it is on\./)).toBeTruthy();
		expect(screen.queryByText("Would lock out")).toBeNull();
	});

	it("names the author by email when they never set a name", () => {
		renderCard(state({ enforced: true, updatedAt: new Date("2026-12-05T10:00:00Z"), updatedBy: { name: null, email: "ana@acme.com" } }));
		expect(screen.getByText(/Turned on by ana@acme\.com on 5 Dec 2026\./)).toBeTruthy();
	});

	it("lapsed and still enforced: no button, and why it is still on, in the open", () => {
		renderCard(state({ enforced: true, entitled: false, readOnly: true, canManage: false }));
		expect(screen.queryByRole("button", { name: "Turn off…" })).toBeNull();
		expect(screen.getByText(/Enterprise plan has ended, so this setting is read-only/)).toBeTruthy();
		expect(screen.queryByText(/Turned on by/)).toBeNull();
	});

	it("never bought: Talk to sales is the one button, and no lock-out or email-code rows", async () => {
		renderCard(state({ entitled: false, readOnly: true, canManage: false }));
		expect(screen.queryByRole("button", { name: /Turn on/ })).toBeNull();
		expect(screen.getByText(/Part of the Enterprise plan\./)).toBeTruthy();
		expect(screen.queryByText("Would lock out")).toBeNull();
		expect(screen.queryByText("Owners' email-code entry")).toBeNull();
		await userEvent.setup().click(screen.getByRole("button", { name: "Talk to sales" }));
		expect(screen.getByTestId("talk-to-sales")).toBeTruthy();
	});

	it("an admin: no button (the page's notice names the owners), and the three people named inline with Members", () => {
		renderCard(state({ canManage: false }));
		expect(screen.queryByRole("button", { name: "Turn on…" })).toBeNull();
		expect(screen.getByText(/Members must sign in through a connected identity provider to enter acme\./)).toBeTruthy();
		expect(screen.getByText(/3 members have not signed in through okta yet: Bo Lind, Cara Diaz and m3@gmail\.test\./)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Members" })).toHaveAttribute("href", "/acme/~/settings/members");
	});

	it("a member: no button at all and no lock-out row — null is 'not told', never 'nobody'", () => {
		renderCard(state({ canManage: false, enforced: true, wouldLockOut: null }));
		expect(screen.queryByRole("button")).toBeNull();
		expect(screen.getByText("You sign in to acme through okta.")).toBeTruthy();
		expect(screen.queryByText(/Owners decide/)).toBeNull();
		expect(screen.queryByText("Would lock out")).toBeNull();
		expect(screen.getByText("Owners' email-code entry")).toBeTruthy();
	});

	it("no provider connected: Turn on… disabled with the conflict sentence, and no rows", () => {
		renderCard(state({ verifiedProviders: 0, verifiedDomains: [] }), []);
		const on = screen.getByRole("button", { name: "Turn on…" });
		expect(on).toBeDisabled();
		expect(on).toHaveAccessibleDescription(SSO_ENFORCEMENT_NEEDS_VERIFIED_PROVIDER);
		expect(screen.getByText("Needs a connected identity provider with a verified domain.")).toBeTruthy();
		expect(screen.queryByText("Verified providers")).toBeNull();
	});

	it("a provider whose domain is not verified yet: points at verifying it, and asks the table for its Verify domain modal", async () => {
		useSsoVerifyTarget.setState({ id: null });
		const { container } = renderCard(state({ verifiedProviders: 0, verifiedDomains: [] }), [provider("okta", false)]);
		expect(container.textContent).toContain("Verify acme.com on okta first.");
		expect(screen.queryByText("None")).toBeNull();
		expect(screen.queryByText("Would lock out")).toBeNull();
		await userEvent.setup().click(screen.getByRole("button", { name: "Verify the domain" }));
		expect(useSsoVerifyTarget.getState().id).toBe("row-okta");
	});
});

describe("turning it on and off", () => {
	it("Turn on… confirms with the lock-out list in the CLI's words, then switches it on", async () => {
		h.setSsoEnforcement.mockResolvedValue({ ok: true, data: { enforced: true, changed: true } });
		renderCard(state());
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Turn on…" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Require single sign-on for acme?")).toBeTruthy();
		const list = within(dialog).getByRole("region", { name: "Who would be locked out" });
		expect(within(list).getByText("3 members would be locked out")).toBeTruthy();
		expect(within(list).getByText("Never signed in through the identity provider")).toBeTruthy();
		expect(within(list).getAllByText("Email outside the verified domains")).toHaveLength(2);
		expect(within(list).getByText("No name")).toBeTruthy();
		expect(within(list).getAllByRole("row").filter((r) => r.hasAttribute("data-list-item"))).toHaveLength(3);
		expect(within(list).getByText(/Members outside the verified domains never can/)).toBeTruthy();
		// Rung 3 (#10094): the organization's name is typed before it can be confirmed.
		expect(within(dialog).getByRole("button", { name: "Require single sign-on" })).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "acme");
		await user.click(within(dialog).getByRole("button", { name: "Require single sign-on" }));
		await waitFor(() => expect(h.setSsoEnforcement).toHaveBeenCalledWith({ enforced: true }));
		await waitFor(() =>
			expect(h.toast.success).toHaveBeenCalledWith(
				"Single sign-on enforced. Members must now sign in through okta.",
			),
		);
	});

	it("nobody locked out says so", async () => {
		renderCard(state({ wouldLockOut: { count: 0, byReason: { outside_verified_domains: 0, no_sso_identity: 0 }, members: [] } }));
		await userEvent.setup().click(screen.getByRole("button", { name: "Turn on…" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("No current member would be locked out.")).toBeTruthy();
		expect(within(dialog).getByText(/has an address at acme\.com and has signed in through okta/)).toBeTruthy();
	});

	it("more than the read names: the split by reason, and 'and N more', never a page", async () => {
		const members = Array.from({ length: 50 }, (_, i) => locked(i, "no_sso_identity"));
		renderCard(state({ wouldLockOut: { count: 73, byReason: { outside_verified_domains: 12, no_sso_identity: 61 }, members } }));
		await userEvent.setup().click(screen.getByRole("button", { name: "Turn on…" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("73 members would be locked out")).toBeTruthy();
		expect(within(dialog).getByText(/61 never signed in through okta/)).toBeTruthy();
		expect(within(dialog).getByText(/12 outside acme\.com/)).toBeTruthy();
		expect(within(dialog).getByText("Showing the first 50 by name. And 23 more not listed here.")).toBeTruthy();
	});

	it("a no-op closes with no toast", async () => {
		h.setSsoEnforcement.mockResolvedValue({ ok: true, data: { enforced: true, changed: false } });
		renderCard(state());
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Turn on…" }));
		const dialog = await screen.findByRole("alertdialog");
		await user.type(within(dialog).getByRole("textbox"), "acme");
		await user.click(within(dialog).getByRole("button", { name: "Require single sign-on" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(h.toast.success).not.toHaveBeenCalled();
	});

	it("Turn off… asks with no gate, then switches it off", async () => {
		h.setSsoEnforcement.mockResolvedValue({ ok: true, data: { enforced: false, changed: true } });
		renderCard(state({ enforced: true }));
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Turn off…" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Stop requiring single sign-on for acme?")).toBeTruthy();
		expect(within(dialog).queryByRole("region")).toBeNull();
		await user.click(within(dialog).getByRole("button", { name: "Stop requiring it" }));
		await waitFor(() => expect(h.setSsoEnforcement).toHaveBeenCalledWith({ enforced: false }));
		await waitFor(() =>
			expect(h.toast.success).toHaveBeenCalledWith(
				"Single sign-on no longer enforced. Members can again enter acme however they signed in.",
			),
		);
	});
});

describe("the section's read", () => {
	it("pending is a skeleton, never 'Not enforced'", () => {
		h.handlers["ssoEnforcement.state"] = () => new Promise(() => {});
		h.handlers["sso.providers"] = async () => [];
		render(<EnforcementSection orgName="acme" orgSlug="acme" />, { wrapper });
		expect(screen.queryByText("Not enforced")).toBeNull();
		expect(document.querySelector("[data-slot='sso-enforcement']")).toBeNull();
	});

	it("a failed read is this section's own error with Retry", async () => {
		h.handlers["ssoEnforcement.state"] = async () => {
			throw new Error("boom");
		};
		h.handlers["sso.providers"] = async () => [];
		render(<EnforcementSection orgName="acme" orgSlug="acme" />, { wrapper });
		expect(await screen.findByText("Couldn't load the sign-in policy")).toBeTruthy();
		expect(screen.getByText("Couldn't read whether acme enforces single sign-on.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
		expect(screen.queryByText("Not enforced")).toBeNull();
	});

	it("answers with the row once read", async () => {
		h.handlers["ssoEnforcement.state"] = async () => state();
		h.handlers["sso.providers"] = async () => [provider("okta")];
		render(<EnforcementSection orgName="acme" orgSlug="acme" />, { wrapper });
		expect(await screen.findByText("Not enforced")).toBeTruthy();
		expect(screen.getByText(/have not signed in through okta yet/)).toBeTruthy();
	});
});
