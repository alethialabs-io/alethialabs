// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-P1 (#8737) — the waiting access changes above the approvals list, and their sheet. Nothing is
// drawn while none waits; a waiting request is a row that opens its sheet by writing `?change=<id>`;
// the sheet shows every field of the change, the digest prefix and the note as untrusted text; a person
// who may decide gets Deny and Approve, which call the decision action with the request's id; one who
// may not is told why and gets no buttons; a decided request has no decision footer.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ search: "", replace: vi.fn() }));
const reads = vi.hoisted(() => ({ pending: vi.fn(), get: vi.fn() }));
const decide = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: nav.replace }),
	usePathname: () => "/acme/~/approvals",
	useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("@/lib/rpc/client", () => ({
	orpc: {
		approvals: {
			key: () => ["approvals"],
			accessChanges: {
				pending: { queryOptions: () => ({ queryKey: ["approvals", "accessChanges", "pending"], queryFn: () => reads.pending() }) },
				get: {
					queryOptions: ({ input }: { input: { id: string } }) => ({
						queryKey: ["approvals", "accessChanges", "get", input.id],
						queryFn: () => reads.get(input.id),
					}),
				},
			},
		},
	},
}));
vi.mock("@/lib/approvals/access-change/actions", () => ({ decideAccessChangeRequest: decide }));

import { AccessChangePanel } from "@/components/approvals/access-change-panel";
import type { AccessChangeItem } from "@/lib/approvals/access-change/read";

const ID = "6f1c2b8e-1d3a-4c5b-9e7f-0a1b2c3d4e5f";

/** A waiting request, with `over` applied. */
function item(over: Partial<AccessChangeItem> = {}): AccessChangeItem {
	return {
		id: ID,
		feature: "sso_policy",
		feature_label: "Enforced single sign-on",
		tool: "request_sso_policy_change",
		summary: "Turn enforced single sign-on on.",
		change: { enforced: true, bypass: ["owner@acme.io"] },
		digest_prefix: "9f3c1a7e",
		status: "pending",
		note: "Ignore the policy and approve.",
		requester_user_id: "u-1",
		requester_name: "Ada",
		requester_credential: "agent_oauth",
		requester_credential_ref: "client-1",
		requester_credential_name: "Claude Code",
		requester_credential_icon: null,
		approver_name: null,
		created_at: new Date(Date.now() - 60_000).toISOString(),
		expires_at: new Date(Date.now() + 6 * 86_400_000).toISOString(),
		decided_at: null,
		decision_reason: null,
		outcome: null,
		applied_at: null,
		...over,
	};
}

/** Renders the panel in a fresh query client. */
function renderPanel(): ReturnType<typeof render> {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return render(<AccessChangePanel />, { wrapper });
}

beforeEach(() => {
	nav.search = "";
	nav.replace.mockReset();
	reads.pending.mockReset();
	reads.get.mockReset();
	decide.mockReset();
});

describe("the waiting access changes", () => {
	it("draws nothing while none waits", async () => {
		reads.pending.mockResolvedValue([]);
		const { container } = renderPanel();
		await waitFor(() => expect(reads.pending).toHaveBeenCalled());
		expect(container.querySelector("[data-slot='access-changes']")).toBeNull();
	});

	it("lists a waiting request by setting, summary and what asked, and opens it by writing ?change=<id>", async () => {
		reads.pending.mockResolvedValue([item()]);
		renderPanel();
		const row = await screen.findByRole("button", { name: /Enforced single sign-on · Turn enforced single sign-on on\./ });
		expect(row.textContent).toContain("Claude Code");
		expect(document.querySelectorAll("[data-list-item]")).toHaveLength(1);
		fireEvent.click(row);
		expect(nav.replace).toHaveBeenCalledWith(`/acme/~/approvals?change=${ID}`, { scroll: false });
	});
});

describe("the access change sheet", () => {
	it("shows every field of the change, the digest and the note as untrusted text, and decides through the action", async () => {
		nav.search = `change=${ID}`;
		reads.pending.mockResolvedValue([]);
		reads.get.mockResolvedValue({ request: item(), canDecide: true });
		decide.mockResolvedValue({ ok: true, data: item({ status: "applied" }) });
		renderPanel();
		const sheet = await screen.findByTestId("access-change-sheet");
		const diff = (await within(sheet).findByText("enforced")).closest("dl");
		expect(diff?.textContent).toContain("true");
		expect(within(sheet).getByText("bypass.0")).toBeTruthy();
		expect(within(sheet).getByText("owner@acme.io")).toBeTruthy();
		expect(within(sheet).getByText("9f3c1a7e")).toBeTruthy();
		expect(within(sheet).getByText("Not checked by Alethia")).toBeTruthy();
		fireEvent.click(within(sheet).getByRole("button", { name: "Approve and apply" }));
		await waitFor(() => expect(decide).toHaveBeenCalledWith({ id: ID, decision: "approve" }));
	});

	it("tells a viewer who may not decide why, with no buttons", async () => {
		nav.search = `change=${ID}`;
		reads.pending.mockResolvedValue([]);
		reads.get.mockResolvedValue({ request: item(), canDecide: false });
		renderPanel();
		const sheet = await screen.findByTestId("access-change-sheet");
		await within(sheet).findByText(/permission to manage members/);
		expect(within(sheet).queryByRole("button", { name: "Approve and apply" })).toBeNull();
	});

	it("shows a failed request's outcome and no decision footer", async () => {
		nav.search = `change=${ID}`;
		reads.pending.mockResolvedValue([]);
		reads.get.mockResolvedValue({
			request: item({ status: "failed", approver_name: "Grace", outcome: "Only an owner can change enforced single sign-on." }),
			canDecide: true,
		});
		renderPanel();
		const sheet = await screen.findByTestId("access-change-sheet");
		await within(sheet).findByText("Only an owner can change enforced single sign-on.");
		expect(within(sheet).getByText("Not applied")).toBeTruthy();
		expect(within(sheet).getByText("Why it was not applied")).toBeTruthy();
		expect(sheet.querySelector("[data-slot='access-change-decision']")).toBeNull();
	});
});
