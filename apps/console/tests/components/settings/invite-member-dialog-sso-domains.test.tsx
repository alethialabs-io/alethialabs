// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E5-UI (#8650 Q5). While the organization enforces single sign-on, the invite dialog says up
// front which domains can be invited, from the Enforcement read, so ee's per-row refusal is rarely
// reached. Not enforced, or not told: no hint.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler> }));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/auth/client", () => ({ authClient: { organization: { inviteMember: vi.fn() } } }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("@/lib/query/use-members-query", () => ({ useInviteContextQuery: () => ({ data: undefined }) }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});

import { InviteMemberDialog } from "@/components/settings/members/invite-member-dialog";

/** The dialog, open, inside a fresh query client. */
function renderOpen() {
	return render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<InviteMemberDialog open onOpenChange={() => {}} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
});

describe("the invite dialog's verified-domain hint", () => {
	it("names the verified domains while single sign-on is enforced", async () => {
		h.handlers["ssoEnforcement.state"] = async () => ({ enforced: true, verifiedDomains: ["acme.com", "eu.acme.com"] });
		renderOpen();
		expect(
			await screen.findByText("While single sign-on is enforced, only addresses at acme.com or eu.acme.com can be invited."),
		).toBeTruthy();
	});

	it("says nothing while it is not enforced", async () => {
		const read = vi.fn(async () => ({ enforced: false, verifiedDomains: ["acme.com"] }));
		h.handlers["ssoEnforcement.state"] = read;
		renderOpen();
		await vi.waitFor(() => expect(read).toHaveBeenCalled());
		expect(document.querySelector("[data-slot='invite-sso-domains']")).toBeNull();
	});
});
