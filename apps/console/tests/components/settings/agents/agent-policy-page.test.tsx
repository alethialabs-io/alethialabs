// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The agent policy page, state by state, as the org-settings design of 2026-12-31 draws it (agents
// Δ1–Δ5): on, off, Pro, Enterprise, read-only, loading, error and a refused read — plus the
// interactions (each control saves on change, optimistic, rolled back on a failure that is said under
// its card; turning access off asks first and says a failure inside the dialog; turning it on does
// not ask) and the accessibility notes (switches named by their title and described by their one
// sentence; the TTL presets a labelled group with `aria-pressed`).

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPolicySettings } from "@/lib/agents/policy";
import type { AgentPolicyRead, PermissionHolders } from "@/lib/rpc/procedures/agents";

const h = vi.hoisted(() => {
	const state: { policy: () => Promise<unknown> } = { policy: async () => ({}) };
	return state;
});
const updateAgentPolicy = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/acme/~/settings/agents",
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc({ "agents.policy": () => h.policy() }).orpc };
});
vi.mock("@/app/server/actions/agents/policy", () => ({ updateAgentPolicy }));
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesButton: ({ children, need }: { children: ReactNode; need?: string }) => (
		<button type="button" data-testid="talk-to-sales" data-need={need}>
			{children}
		</button>
	),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { AgentPolicyPage, withPolicyPatch } from "@/components/settings/agents/agent-policy-page";

/** The settings, at every default unless `extra` says otherwise. */
function settings(extra: Partial<AgentPolicySettings> = {}): AgentPolicySettings {
	return {
		agentAccessEnabled: true,
		agentsMayNotApplyToProduction: true,
		approvalTtlMinutes: 60,
		requireDifferentApprover: false,
		allowedOauthClientIds: null,
		updatedBy: { id: "u-1", name: "Dana Okoye" },
		updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
		...extra,
	};
}

/** The read's answer: a manager on Enterprise unless told otherwise. */
function policyRead(
	extra: Partial<AgentPolicySettings> = {},
	opts: { canManage?: boolean; entitled?: boolean; managers?: PermissionHolders | null; orgName?: string | null } = {},
): AgentPolicyRead {
	const canManage = opts.canManage ?? true;
	return {
		settings: settings(extra),
		canManage,
		ttlPresets: [15, 30, 60, 240, 1440],
		orgName: opts.orgName === undefined ? "Acme Cloud" : opts.orgName,
		entitled: opts.entitled ?? true,
		managers: opts.managers === undefined ? (canManage ? null : { names: ["Dana Okoye"], more: 0 }) : opts.managers,
	};
}

/** Renders the page under a fresh client. */
function renderPage() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
	return render(<AgentPolicyPage />, { wrapper });
}

/** The switch named `name`. */
function switchNamed(name: string): HTMLElement {
	return screen.getByRole("switch", { name });
}

/** The text of the element(s) a control's `aria-describedby` names. */
function descriptionOf(el: HTMLElement): string {
	return (el.getAttribute("aria-describedby") ?? "")
		.split(" ")
		.map((id) => document.getElementById(id)?.textContent ?? "")
		.join(" ");
}

const ACCESS_ON =
	"Connected agents (Claude Code, Cursor and other MCP apps) and the Alethia assistant act for the person who connected them, within that person's access. Every deploy and destroy waits for a person.";
const NO_PROD_ON =
	"Agents can plan production. A request from an agent to deploy or destroy it is refused at once; the CLI and service tokens still ask for approval.";
const UPSELL = "Enterprise adds two controls: a different person must approve, and only chosen agent apps may connect.";

beforeEach(() => {
	vi.clearAllMocks();
	h.policy = async () => policyRead();
});

describe("AgentPolicyPage — the read's states", () => {
	it("loading: the page-shaped skeleton, with the toolbar line and both section names", () => {
		h.policy = () => new Promise(() => {});
		const { container } = renderPage();
		expect(container.querySelector('[data-skeleton="agent-policy"]')).not.toBeNull();
		expect(container.querySelector('[data-slot="page-toolbar-skeleton"]')).not.toBeNull();
		expect(screen.getByText("Agent access")).toBeTruthy();
		expect(screen.getByText("Approvals")).toBeTruthy();
	});

	it("error: a region error saying the current settings still apply", async () => {
		h.policy = async () => {
			throw new Error("boom");
		};
		renderPage();
		expect(await screen.findByText("Couldn't load agent settings", undefined, { timeout: 4000 })).toBeTruthy();
		expect(screen.getByText("Your current settings still apply. Try again in a moment.")).toBeTruthy();
	});

	it("refused: a calm state, not an error", async () => {
		h.policy = async () => {
			throw new ORPCError("FORBIDDEN", { defined: true });
		};
		renderPage();
		expect(await screen.findByText("Agent settings aren't available")).toBeTruthy();
		expect(screen.queryByText("Couldn't load agent settings")).toBeNull();
	});
});

describe("AgentPolicyPage — Proposed (on, Enterprise, a manager)", () => {
	it("has the toolbar description, no page heading, and one sentence per row (Δ1)", async () => {
		renderPage();
		const access = await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" });
		expect(access.getAttribute("aria-checked")).toBe("true");
		expect(access.getAttribute("aria-disabled")).not.toBe("true");
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(screen.getByText("What agents may do in Acme Cloud, and how long an approval request stays open.")).toBeTruthy();
		expect(descriptionOf(access)).toBe(ACCESS_ON);
		const noProd = switchNamed("Keep agents off production");
		expect(noProd.getAttribute("aria-checked")).toBe("true");
		expect(descriptionOf(noProd)).toBe(NO_PROD_ON);
		// The old static bodies and "On." lines are gone.
		expect(screen.queryByText("On.")).toBeNull();
		expect(screen.queryByText(/When this is on, agents act/)).toBeNull();
		expect(
			screen.getByText(
				"For every request: CLI, agents, the assistant and service tokens. A request must be approved and used within this time. A change applies to new requests.",
			),
		).toBeTruthy();
	});

	it("draws no Enterprise rows on Enterprise until their write path lands (Δ2)", async () => {
		renderPage();
		await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" });
		expect(screen.queryByRole("switch", { name: "Require a different person to approve" })).toBeNull();
		expect(screen.queryByText("Allowed agent apps")).toBeNull();
		expect(screen.queryByText(UPSELL, { exact: false })).toBeNull();
		expect(screen.getAllByRole("switch")).toHaveLength(2);
	});

	it("the footer names the last change and links the activity log", async () => {
		renderPage();
		await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" });
		const link = screen.getByRole("link", { name: "activity log" });
		expect(link.getAttribute("href")).toBe("/acme/~/settings/activity");
		expect(link.closest("p")?.textContent).toMatch(
			/^Last changed by Dana Okoye · .+\. Every change is written to the activity log\.$/,
		);
	});

	it("an org that never changed a default: only the activity sentence", async () => {
		h.policy = async () => policyRead({ updatedAt: null, updatedBy: null });
		renderPage();
		const link = await screen.findByRole("link", { name: "activity log" });
		expect(link.closest("p")?.textContent).toBe("Every change is written to the activity log.");
	});

	it("the TTL presets are a labelled group with aria-pressed on the current one", async () => {
		renderPage();
		const group = await screen.findByRole("group", { name: "Request lifetime" });
		const buttons = within(group).getAllByRole("button");
		expect(buttons.map((b) => b.textContent)).toEqual(["15 min", "30 min", "1 hour · default", "4 hours", "24 hours"]);
		expect(within(group).getByRole("button", { name: "1 hour · default" }).getAttribute("aria-pressed")).toBe("true");
		expect(within(group).getByRole("button", { name: "4 hours" }).getAttribute("aria-pressed")).toBe("false");
	});

	it("a preset saves on click, optimistically", async () => {
		let resolve: (v: unknown) => void = () => {};
		updateAgentPolicy.mockReturnValue(new Promise((r) => (resolve = r)));
		renderPage();
		const group = await screen.findByRole("group", { name: "Request lifetime" });
		fireEvent.click(within(group).getByRole("button", { name: "4 hours" }));
		await waitFor(() => expect(updateAgentPolicy).toHaveBeenCalledWith({ approvalTtlMinutes: 240 }));
		await waitFor(() =>
			expect(within(group).getByRole("button", { name: "4 hours" }).getAttribute("aria-pressed")).toBe("true"),
		);
		resolve({ ok: true, data: settings({ approvalTtlMinutes: 240 }) });
	});

	it("a failed preset save says the lifetime it keeps and the one it did not take", async () => {
		updateAgentPolicy.mockResolvedValue({ ok: false, error: { kind: "forbidden", message: "Your role no longer includes Manage agents." } });
		renderPage();
		const group = await screen.findByRole("group", { name: "Request lifetime" });
		fireEvent.click(within(group).getByRole("button", { name: "4 hours" }));
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("A request still stays open for 1 hour: changing it to 4 hours didn't go through.");
		expect(alert.closest("section")?.textContent).toContain("How long a request stays open");
	});

	it("while a save is in flight the chosen preset keeps its ink; the others go to the disabled tier", async () => {
		updateAgentPolicy.mockReturnValue(new Promise(() => {}));
		renderPage();
		const group = await screen.findByRole("group", { name: "Request lifetime" });
		fireEvent.click(within(group).getByRole("button", { name: "4 hours" }));
		await waitFor(() => expect(within(group).getByRole("button", { name: "4 hours" }).hasAttribute("disabled")).toBe(true));
		const chosen = within(group).getByRole("button", { name: "4 hours" });
		expect(chosen.className).toContain("text-text-primary");
		expect(chosen.className).not.toContain("text-text-disabled");
		expect(within(group).getByRole("button", { name: "15 min" }).className).toContain("text-text-disabled");
	});

	it("a refused save rolls the switch back and says why under its card, not in a toast", async () => {
		let refuse: (v: unknown) => void = () => {};
		updateAgentPolicy.mockReturnValue(new Promise((r) => (refuse = r)));
		renderPage();
		const noProd = await screen.findByRole("switch", { name: "Keep agents off production" });
		fireEvent.click(noProd);
		await waitFor(() => expect(updateAgentPolicy).toHaveBeenCalledWith({ agentsMayNotApplyToProduction: false }));
		// Moved at once, before the server answers…
		expect(switchNamed("Keep agents off production").getAttribute("aria-checked")).toBe("false");
		refuse({ ok: false, error: { kind: "forbidden", message: "Your role no longer includes Manage agents." } });
		// …and back when it refuses, with the reason beside the control.
		await waitFor(() => expect(switchNamed("Keep agents off production").getAttribute("aria-checked")).toBe("true"));
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Your role no longer includes Manage agents.");
		// It says first what stays as it was.
		expect(alert.textContent?.startsWith("Keep agents off production is still on: turning it off didn't go through.")).toBe(true);
		// Under the card that holds the switch, inside its section.
		expect(alert.closest("section")?.textContent).toContain("Keep agents off production");
	});

	it("turning access off asks first with the shorter confirm (Δ4), and saves only on confirm", async () => {
		updateAgentPolicy.mockResolvedValue({ ok: true, data: settings({ agentAccessEnabled: false }) });
		renderPage();
		fireEvent.click(await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Turn off agent access for Acme Cloud?" });
		expect(
			within(dialog).getByText(
				"Connected agents and the Alethia assistant are refused every request, for everyone, at once. Requests waiting for approval can't be used. Connections are kept and work again when you turn access back on.",
			),
		).toBeTruthy();
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		expect(updateAgentPolicy).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole("button", { name: "Turn off agent access" }));
		await waitFor(() => expect(updateAgentPolicy).toHaveBeenCalledWith({ agentAccessEnabled: false }));
	});

	it("a failed turn-off is said inside the dialog, which stays open", async () => {
		updateAgentPolicy.mockResolvedValue({ ok: false, error: { kind: "forbidden", message: "Only someone with Manage agents can do this." } });
		renderPage();
		fireEvent.click(await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Turn off agent access for Acme Cloud?" });
		fireEvent.click(within(dialog).getByRole("button", { name: "Turn off agent access" }));
		expect((await within(dialog).findByRole("alert")).textContent).toContain("Only someone with Manage agents can do this.");
		expect(screen.getByRole("alertdialog")).toBeTruthy();
		// One action, one button: the footer's confirm is the retry, so the notice carries none.
		expect(within(dialog).queryByRole("button", { name: "Retry" })).toBeNull();
		// The page behind the open dialog is inert (aria-hidden), so the switch is found with `hidden`.
		await waitFor(() =>
			expect(screen.getByRole("switch", { name: "Let agents work in Acme Cloud", hidden: true }).getAttribute("aria-checked")).toBe(
				"true",
			),
		);
	});

	it("cancelling the confirmation changes nothing", async () => {
		renderPage();
		fireEvent.click(await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Turn off agent access for Acme Cloud?" });
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(updateAgentPolicy).not.toHaveBeenCalled();
		expect(switchNamed("Let agents work in Acme Cloud").getAttribute("aria-checked")).toBe("true");
	});

	it("a personal scope with no organization row says 'this organization'", async () => {
		h.policy = async () => policyRead({}, { orgName: null });
		renderPage();
		expect(await screen.findByRole("switch", { name: "Let agents work in this organization" })).toBeTruthy();
	});
});

describe("AgentPolicyPage — agent access off (Δ3)", () => {
	it("has no banner: the switch is the one control, and turning on asks nothing", async () => {
		h.policy = async () => policyRead({ agentAccessEnabled: false });
		updateAgentPolicy.mockResolvedValue({ ok: true, data: settings() });
		renderPage();
		const access = await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" });
		expect(access.getAttribute("aria-checked")).toBe("false");
		expect(descriptionOf(access)).toBe(
			"Off. Connected agents and the Alethia assistant are refused every request, including reads. The Alethia CLI and service tokens keep working.",
		);
		expect(screen.queryByText("Agent access is off.")).toBeNull();
		expect(screen.queryByRole("button", { name: "Turn back on" })).toBeNull();
		const noProd = switchNamed("Keep agents off production");
		expect(noProd.getAttribute("aria-checked")).toBe("true");
		expect(noProd.getAttribute("aria-disabled")).toBe("true");
		expect(descriptionOf(noProd)).toBe("Turn agent access on to change this.");
		fireEvent.click(access);
		expect(screen.queryByRole("alertdialog")).toBeNull();
		await waitFor(() => expect(updateAgentPolicy).toHaveBeenCalledWith({ agentAccessEnabled: true }));
	});
});

describe("AgentPolicyPage — Pro (Δ2)", () => {
	it("one line says what Enterprise adds, with Talk to sales, and no locked rows", async () => {
		h.policy = async () => policyRead({}, { entitled: false });
		renderPage();
		await screen.findByRole("switch", { name: "Let agents work in Acme Cloud" });
		const line = screen.getByText(UPSELL, { exact: false });
		expect(line.textContent).toBe(`${UPSELL} Talk to sales`);
		expect(within(line).getByTestId("talk-to-sales").textContent).toBe("Talk to sales");
		// The request opens already saying what is asked about; the person can change it.
		expect(within(line).getByTestId("talk-to-sales").getAttribute("data-need")).toContain("Enterprise agent controls");
		expect(screen.queryByRole("switch", { name: "Require a different person to approve" })).toBeNull();
		expect(screen.queryByText("Available on Enterprise.")).toBeNull();
		expect(screen.queryByText(/On Community and Pro/)).toBeNull();
	});
});

describe("AgentPolicyPage — without org:manage_agents (Δ5)", () => {
	it("one sentence names who can change it; every control is disabled; no Turn back on", async () => {
		h.policy = async () => policyRead({ agentAccessEnabled: false }, { canManage: false });
		renderPage();
		expect(
			await screen.findByText(
				"You can see these settings but not change them. Changing them needs the Manage agents permission, which Dana Okoye has.",
			),
		).toBeTruthy();
		for (const s of screen.getAllByRole("switch")) expect(s.getAttribute("aria-disabled")).toBe("true");
		// The request lifetime is its value as text: no buttons to be dead, and the chosen value unmistakable.
		expect(screen.queryByRole("group", { name: "Request lifetime" })).toBeNull();
		expect(document.querySelector('[data-slot="ttl-value"]')?.textContent).toBe("1 hour · default");
		expect(screen.queryByRole("button", { name: "Turn back on" })).toBeNull();
		// A viewer who cannot turn access on is not told to; they are told what the stored value does.
		expect(descriptionOf(switchNamed("Keep agents off production"))).toBe(NO_PROD_ON);
	});

	it("names two holders as a list, and counts the rest", async () => {
		h.policy = async () => policyRead({}, { canManage: false, managers: { names: ["Dana Okoye", "Rafael Costa"], more: 0 } });
		const first = renderPage();
		expect(
			await screen.findByText(
				"You can see these settings but not change them. Changing them needs the Manage agents permission, which Dana Okoye and Rafael Costa have.",
			),
		).toBeTruthy();
		first.unmount();
		h.policy = async () =>
			policyRead({}, { canManage: false, managers: { names: ["Ana", "Ben", "Cleo"], more: 2 } });
		renderPage();
		expect(
			await screen.findByText(
				"You can see these settings but not change them. Changing them needs the Manage agents permission, which Ana, Ben, Cleo and 2 other people have.",
			),
		).toBeTruthy();
	});

	it("a viewer who may not see member names is told it is their role, not given names", async () => {
		h.policy = async () => policyRead({}, { canManage: false, managers: { names: [], more: 1 } });
		renderPage();
		expect(
			await screen.findByText(
				"You can see these settings but not change them. Changing them needs the Manage agents permission, which your role in Acme Cloud doesn't include.",
			),
		).toBeTruthy();
	});
});

describe("withPolicyPatch", () => {
	it("moves only the toggles the patch names", () => {
		const before = policyRead();
		expect(withPolicyPatch(before, { approvalTtlMinutes: 15 })).toEqual({
			...before,
			settings: { ...before.settings, approvalTtlMinutes: 15 },
		});
	});

	it("returns a value that is not the read as it is", () => {
		expect(withPolicyPatch(undefined, { agentAccessEnabled: false })).toBeUndefined();
	});
});
