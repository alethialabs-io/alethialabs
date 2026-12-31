// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6128 — Settings · General (org), asserted on what the user sees and on what reaches the server.
// Each block names the console-hunt finding it closes:
//   F012/F024  Save enabled on a pristine form; inputs with no `name`; no inline validation.
//   F013       An empty name leaked "[body.data.name] Too small: …" into a toast.
//   F014       No max length; a long name overflowed the danger zone.
//   F015       Three rapid clicks were three saves.
//   F040       After a rename the switcher still showed the old name (its key was not invalidated).
//   F050       A `null` read rendered as "still loading" forever.
// And the design signed off on 2026-12-31 (settings General freeze, Δ1–Δ10): one save pattern, a URL
// change asked about first, read-only members reading values and one sentence, and the delete that
// lists what still runs instead of a typed field that could never be used.

import { ORPCError } from "@orpc/client";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const saveOrgGeneral = vi.fn();
const setExceptionPolicyAction = vi.fn();
const deleteOrganization = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();
const push = vi.fn();
const replace = vi.fn();

// The blocker list (#6927) is its own unit (tests/components/deletion/). Nothing blocks unless a test
// sets `blockers` to a loaded list.
const NOTHING_BLOCKS = { gate: null, blocked: false, listed: false, environments: 0, runners: 0 };
let blockers: { gate: unknown; blocked: boolean; listed: boolean; environments: number; runners: number } = NOTHING_BLOCKS;
vi.mock("@/components/deletion/delete-blockers", () => ({ useDeleteBlockers: () => blockers }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace, refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({
	toast: {
		error: (...a: unknown[]) => toastError(...a),
		success: (...a: unknown[]) => toastSuccess(...a),
	},
}));
vi.mock("@/app/server/actions/org-settings", () => ({
	saveOrgGeneral: (...a: unknown[]) => saveOrgGeneral(...a),
	deleteOrganization: (...a: unknown[]) => deleteOrganization(...a),
}));
vi.mock("@/app/server/actions/exception-policy", () => ({
	setExceptionPolicyAction: (...a: unknown[]) => setExceptionPolicyAction(...a),
}));
vi.mock("@/components/org/org-logo-upload", () => ({ OrgLogoUpload: () => null }));
vi.mock("@/lib/org-url", () => ({ orgHost: () => "alethialabs.io", orgUrl: (slug: string) => `alethialabs.io/${slug}` }));

import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { orpc } from "@/lib/rpc/client";
import type { OrgGeneralRead } from "@/lib/rpc/procedures/settings";
import type { WorkspaceContext } from "@/lib/rpc/procedures/workspace";
import { ORG_NAME_MAX_LENGTH } from "@/lib/validations/org-general";
import {
	ACME,
	EXCEPTION_POLICY,
	failRead,
	mountOrgGeneral,
	renderOrgGeneral,
	seededClient,
} from "../../support/general-settings";

/** The hydrated workspace context, with the caller holding `role` in the addressed org. */
function CONTEXT(role: string): WorkspaceContext {
	return {
		activeOrgId: "org-1",
		organizations: [
			{ id: "org-1", name: "Acme", slug: "acme", logo: null, role, plan: "pro", status: "active" },
		],
		entitlements: COMMUNITY_ENTITLEMENTS,
		isHosted: true,
	};
}

/** The Save buttons on the page (the Organization profile panel's one, since #7147). */
function saveButtons() {
	return screen.getAllByRole("button", { name: /^(Save changes|Saving…)$/ });
}

/** A client holding the org read, the exception limit and the caller's `role`. */
function clientAs(role: string, canManage = false) {
	const client = seededClient();
	client.setQueryData(orpc.workspace.context.queryKey(), CONTEXT(role));
	client.setQueryData(orpc.settings.org.queryKey(), { scope: "organization", settings: ACME });
	client.setQueryData(orpc.evidence.exceptionPolicy.queryKey(), { ...EXCEPTION_POLICY, canManage });
	return client;
}

beforeEach(() => {
	vi.clearAllMocks();
	blockers = NOTHING_BLOCKS;
	saveOrgGeneral.mockImplementation(async (values: { name: string; slug: string }) => ({
		ok: true,
		data: { name: values.name, slug: values.slug },
	}));
	deleteOrganization.mockResolvedValue({ ok: true, data: { deleted: true } });
});

describe("F012/F024 — one form standard: pristine is not saveable", () => {
	it("paints the loaded values on first render, with Save disabled", () => {
		renderOrgGeneral();
		// First paint IS the form: the read was hydrated, nothing is fetched (B1).
		expect(screen.getByRole("textbox", { name: "Organization name" })).toHaveValue("Acme");
		for (const button of saveButtons()) expect(button).toBeDisabled();
	});

	it("enables Save once a field changes, and disables it again when the edit is undone", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		const name = screen.getByRole("textbox", { name: "Organization name" });
		await user.type(name, " Corp");
		for (const button of saveButtons()) expect(button).toBeEnabled();
		await user.clear(name);
		await user.type(name, "Acme");
		for (const button of saveButtons()) expect(button).toBeDisabled();
	});

	it("binds every text input to the form by name", () => {
		const { container } = renderOrgGeneral();
		const names = [...container.querySelectorAll("input[name], textarea[name]")].map((el) =>
			el.getAttribute("name"),
		);
		expect(names).toEqual(["name", "slug", "description"]);
	});
});

describe("#7147 — no Defaults section", () => {
	it("renders the profile and the danger zone, and no data region, default environment or Terraform version", () => {
		renderOrgGeneral();
		const headings = screen.getAllByRole("heading").map((h) => h.textContent);
		expect(headings).toEqual(["Organization profile", "Verification exceptions", "Danger zone"]);
		expect(screen.queryByText("Data region")).toBeNull();
		expect(screen.queryByText("Default Project environment")).toBeNull();
		expect(screen.queryByText("Terraform version")).toBeNull();
		expect(screen.queryByRole("combobox")).toBeNull();
		expect(saveButtons()).toHaveLength(1);
	});

	it("saves only the profile's fields", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);
		await waitFor(() => expect(saveOrgGeneral).toHaveBeenCalledTimes(1));
		expect(Object.keys(saveOrgGeneral.mock.calls[0][0]).sort()).toEqual(["description", "name", "slug"]);
	});
});

describe("F013 — validation is inline, never raw validator text in a toast", () => {
	it("refuses an empty name under the field, without a request", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		const name = screen.getByRole("textbox", { name: "Organization name" });
		await user.clear(name);
		await user.click(saveButtons()[0]);

		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("An organization name is required.");
		expect(name).toHaveAttribute("aria-invalid", "true");
		expect(name).toHaveAttribute("aria-describedby", alert.id);
		expect(saveOrgGeneral).not.toHaveBeenCalled();
		expect(toastError).not.toHaveBeenCalled();
	});

	it("puts a server validation result under its field, not in a toast", async () => {
		saveOrgGeneral.mockResolvedValue({
			ok: false,
			error: {
				kind: "validation",
				message: "Use at most 280 characters.",
				fields: { description: ["Use at most 280 characters."] },
			},
		});
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);

		expect(await screen.findByRole("alert")).toHaveTextContent("Use at most 280 characters.");
		expect(toastError).not.toHaveBeenCalled();
	});

	it("says something human for an unexpected failure beside the button — never the server's text, never a toast", async () => {
		saveOrgGeneral.mockResolvedValue({ ok: false, error: { kind: "unexpected", ref: "ab12cd34" } });
		const user = userEvent.setup();
		const { container } = renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);

		await waitFor(() =>
			expect(container.querySelector('[data-slot="inline-status"]')).toHaveTextContent(
				"Couldn't complete that. The problem is on Alethia's side. Try again.",
			),
		);
		expect(toastError).not.toHaveBeenCalled();
		expect(toastSuccess).not.toHaveBeenCalled();
	});

	it("a server validation result never leaves \"Saving…\" behind", async () => {
		saveOrgGeneral.mockResolvedValue({
			ok: false,
			error: { kind: "validation", message: "Use at most 280 characters.", fields: { description: ["Use at most 280 characters."] } },
		});
		const user = userEvent.setup();
		const { container } = renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);
		await screen.findByRole("alert");
		expect(container.querySelector('[data-slot="inline-status"]')).toHaveAttribute("data-state", "idle");
	});
});

describe("F014 — lengths are bounded, and a long name cannot break the page", () => {
	it("caps the name field at the schema's length", () => {
		renderOrgGeneral();
		expect(screen.getByRole("textbox", { name: "Organization name" })).toHaveAttribute(
			"maxLength",
			String(ORG_NAME_MAX_LENGTH),
		);
	});

	it("lets an unbroken name wrap inside the danger zone instead of widening the page", () => {
		const long = "A".repeat(ORG_NAME_MAX_LENGTH);
		renderOrgGeneral({ scope: "organization", settings: { ...ACME, name: long } });
		const row = screen.getByRole("group", { name: "Leave organization" });
		const name = within(row).getByText(long);
		expect(name.className).toContain("[overflow-wrap:anywhere]");
	});
});

describe("F015 — a save is one save, however many clicks", () => {
	it("sends ONE request for three rapid clicks, with the buttons disabled while it runs", async () => {
		let finish: (value: unknown) => void = () => {};
		saveOrgGeneral.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const user = userEvent.setup();
		const { container } = renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		const [first] = saveButtons();
		await user.click(first);
		await user.click(first);
		await user.click(first);

		await waitFor(() => expect(saveOrgGeneral).toHaveBeenCalledTimes(1));
		// The button keeps its name and is disabled while the save runs; "Saving…" is said beside it (Δ2).
		for (const button of saveButtons()) expect(button).toBeDisabled();
		const status = container.querySelector('[data-slot="inline-status"]');
		expect(status).toHaveTextContent("Saving…");
		await act(async () => finish({ ok: true, data: { name: "Acme", slug: "acme" } }));
		await waitFor(() => expect(status).not.toHaveTextContent("Saving…"));
		expect(saveOrgGeneral).toHaveBeenCalledTimes(1);
	});
});

describe("F040 — a save refreshes every place that shows the org", () => {
	it("invalidates this read AND the workspace context the switcher and breadcrumb render", async () => {
		const client = seededClient();
		client.setQueryData(orpc.workspace.context.queryKey(), {
			activeOrgId: "org-1",
			organizations: [],
			entitlements: COMMUNITY_ENTITLEMENTS,
			isHosted: true,
		});
		const user = userEvent.setup();
		renderOrgGeneral(undefined, client);
		const name = screen.getByRole("textbox", { name: "Organization name" });
		await user.clear(name);
		await user.type(name, "Acme Corp");
		await user.click(saveButtons()[0]);

		await waitFor(() => expect(client.getQueryState(orpc.settings.org.queryKey())?.isInvalidated).toBe(true));
		expect(saveOrgGeneral).toHaveBeenCalledWith(expect.objectContaining({ name: "Acme Corp" }));
		expect(toastSuccess).not.toHaveBeenCalled(); // the saved screen is the confirmation (#10094)
		expect(client.getQueryState(orpc.workspace.context.queryKey())?.isInvalidated).toBe(true);
		// The saved value is the new baseline: Save is disabled again.
		for (const button of saveButtons()) expect(button).toBeDisabled();
	});

	it("goes to the org's new address after a slug rename — without refetching under the OLD one", async () => {
		// Review on #6216: the invalidation used to refetch through the old address, which names no
		// org any more, so the page painted a refusal before the navigation landed. The new address
		// is a new tenant cache filled by its own server render; the old one is left alone.
		const client = seededClient();
		client.setQueryData(orpc.workspace.context.queryKey(), CONTEXT("owner"));
		const user = userEvent.setup();
		renderOrgGeneral(undefined, client);
		const slug = screen.getByDisplayValue("acme");
		await user.clear(slug);
		await user.type(slug, "acme-corp");
		await user.click(saveButtons()[0]);
		const dialog = await screen.findByRole("alertdialog", { name: "Change the organization's URL?" });
		await user.click(within(dialog).getByRole("button", { name: "Change URL" }));
		await waitFor(() => expect(replace).toHaveBeenCalledWith("/acme-corp/~/settings/general"));
		// The page reloads at the new address, so a toast that outlives the navigation names it.
		expect(toastSuccess).toHaveBeenCalledWith("The organization's URL is now alethialabs.io/acme-corp.");
		expect(client.getQueryState(orpc.settings.org.queryKey())?.isInvalidated).toBe(false);
		expect(client.getQueryState(orpc.workspace.context.queryKey())?.isInvalidated).toBe(false);
	});

	it("does not navigate when the slug did not change", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);
		await waitFor(() => expect(saveOrgGeneral).toHaveBeenCalled());
		await waitFor(() => expect(saveButtons()[0]).not.toHaveTextContent("Saving…"));
		expect(replace).not.toHaveBeenCalled();
	});
});

describe("live — another admin's save", () => {
	it("is shown on a pristine form when the read refetches", async () => {
		const { client } = renderOrgGeneral();
		const theirs: OrgGeneralRead = { scope: "organization", settings: { ...ACME, name: "Acme Holdings" } };
		act(() => {
			client.setQueryData(orpc.settings.org.queryKey(), theirs);
		});
		await waitFor(() =>
			expect(screen.getByRole("textbox", { name: "Organization name" })).toHaveValue("Acme Holdings"),
		);
	});

	it("does not overwrite what the user is typing", async () => {
		const user = userEvent.setup();
		const { client } = renderOrgGeneral();
		const description = screen.getByRole("textbox", { name: "Description" });
		await user.type(description, "Mine");
		const theirs: OrgGeneralRead = { scope: "organization", settings: { ...ACME, description: "Theirs" } };
		act(() => {
			client.setQueryData(orpc.settings.org.queryKey(), theirs);
		});
		expect(description).toHaveValue("Mine");
	});
});

describe("F050 — four renders, never confused", () => {
	it("answers the personal workspace with a note, not a skeleton and not an empty form", () => {
		const { container } = renderOrgGeneral({ scope: "personal" });
		expect(screen.getByText("No organization settings here")).toBeInTheDocument();
		expect(container.querySelector('[data-slot="org-general-skeleton"]')).toBeNull();
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("renders a refusal as a refusal — no retry, no skeleton", () => {
		const client = seededClient();
		failRead(
			client,
			orpc.settings.org.queryKey(),
			new ORPCError("FORBIDDEN", { defined: true, message: "You don't have permission to see this." }),
		);
		const { container } = mountOrgGeneral(client);
		expect(container.querySelector('[data-state="refused"]')).not.toBeNull();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(container.querySelector('[data-slot="org-general-skeleton"]')).toBeNull();
	});

	it("renders a failure as an error with a retry — not as the refusal and not as a skeleton", () => {
		const client = seededClient();
		failRead(client, orpc.settings.org.queryKey(), new Error("network"));
		const { container } = mountOrgGeneral(client);
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load organization settings");
		expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
		expect(container.querySelector('[data-state="refused"]')).toBeNull();
		expect(container.querySelector('[data-slot="org-general-skeleton"]')).toBeNull();
	});

	it("shows the skeleton only while nothing has answered", () => {
		const { container } = mountOrgGeneral(seededClient());
		expect(container.querySelector('[data-slot="org-general-skeleton"]')).not.toBeNull();
	});
});

/**
 * Answers the typed delete confirmation (CON-SM2 `destroy`): the organization's name, then Delete.
 * Delete is disabled until the name matches, which the first case below pins.
 */
async function confirmDelete(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement): Promise<void> {
	await user.type(within(dialog).getByRole("textbox"), "Acme");
	await user.click(within(dialog).getByRole("button", { name: "Delete organization" }));
}

describe("delete organization", () => {
	it("keeps Delete disabled until the organization's name is typed (R6 E-03 follow-up)", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete Acme?" });
		const confirm = within(dialog).getByRole("button", { name: "Delete organization" });
		expect(confirm).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "Acm");
		expect(confirm).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "e");
		expect(confirm).toBeEnabled();
		expect(deleteOrganization).not.toHaveBeenCalled();
	});

	it("with nothing running, says what goes and that nothing in the cloud changes, once each (Δ10)", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");

		// The consequences list says what goes; the description adds only what the list does not.
		expect(dialog).toHaveTextContent("This can't be undone.");
		expect(dialog).toHaveTextContent("The organization, its projects, its members and its access grants are removed.");
		expect(dialog).toHaveTextContent("Nothing is destroyed in your cloud accounts.");
		expect(dialog).not.toHaveTextContent("Nothing runs in your cloud for it");
		expect(deleteOrganization).not.toHaveBeenCalled();
	});

	it("while environments still run: the count, the list, no typed field, and Delete off with the count as its reason (Δ10)", async () => {
		blockers = {
			gate: <ul aria-label="blocker list"><li>production</li></ul>,
			blocked: true,
			listed: true,
			environments: 6,
			runners: 0,
		};
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete Acme?" });

		expect(dialog).toHaveTextContent(
			"6 environments still run in your cloud. Open each one to destroy it or stop managing it. Deleting the organization never touches cloud resources.",
		);
		expect(within(dialog).getByRole("list", { name: "blocker list" })).toBeInTheDocument();
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		expect(dialog).not.toHaveTextContent("Nothing is destroyed in your cloud accounts.");
		const confirm = within(dialog).getByRole("button", { name: "Delete organization" });
		expect(confirm).toBeDisabled();
		expect(confirm).toHaveAccessibleDescription("6 environments still run in your cloud");
		// The reason is visible text beside the button, not a tooltip a disabled button can never open.
		expect(within(dialog).getByText("6 environments still run in your cloud")).toBeVisible();
		expect(confirm.closest('[data-slot="disabled-reason"]')).toBeNull();
	});

	it("names one environment in the singular", async () => {
		blockers = { gate: <p>one</p>, blocked: true, listed: true, environments: 1, runners: 0 };
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("1 environment still runs in your cloud.");
	});

	it("says the server's sentence inside the dialog when a live environment blocks the delete (#6800)", async () => {
		const refusal =
			"This organization has a live or in-flight environment: payments / production. Destroy it before deleting the organization.";
		deleteOrganization.mockResolvedValue({ ok: false, error: { kind: "conflict", message: refusal } });
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		await confirmDelete(user, dialog);

		expect(await within(dialog).findByRole("alert")).toHaveTextContent(refusal);
		expect(toastError).not.toHaveBeenCalled();
		expect(toastSuccess).not.toHaveBeenCalled();
		expect(push).not.toHaveBeenCalled();
	});

	it("deletes once and leaves for the dashboard", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		await confirmDelete(user, dialog);

		await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
		expect(deleteOrganization).toHaveBeenCalledTimes(1);
		expect(deleteOrganization).toHaveBeenCalledWith({});
	});

	it("does not refetch anything under the deleted org's address on its way out", async () => {
		const client = seededClient();
		client.setQueryData(orpc.workspace.context.queryKey(), CONTEXT("owner"));
		const user = userEvent.setup();
		renderOrgGeneral(undefined, client);
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		await confirmDelete(user, dialog);
		await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
		expect(client.getQueryState(orpc.workspace.context.queryKey())?.isInvalidated).toBe(false);
		expect(client.getQueryState(orpc.settings.org.queryKey())?.isInvalidated).toBe(false);
	});

	it("stays on the page and says why inside the dialog when the server refuses", async () => {
		deleteOrganization.mockResolvedValue({
			ok: false,
			error: { kind: "forbidden", message: "You don't have permission to do that." },
		});
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		await confirmDelete(user, dialog);

		expect(await within(dialog).findByRole("alert")).toHaveTextContent("You don't have permission to do that.");
		expect(push).not.toHaveBeenCalled();
	});
});

describe("a new URL asks first (Δ5)", () => {
	/** Types `next` into the URL field and presses Save. */
	async function changeUrl(user: ReturnType<typeof userEvent.setup>, next: string) {
		const slug = screen.getByDisplayValue("acme");
		await user.clear(slug);
		await user.type(slug, next);
		await user.click(saveButtons()[0]);
		return screen.findByRole("alertdialog", { name: "Change the organization's URL?" });
	}

	it("names the current and the new address, says nothing redirects, and sends nothing until confirmed", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		const dialog = await changeUrl(user, "acme-cloud");
		expect(dialog).toHaveTextContent("Nowalethialabs.io/acme");
		expect(dialog).toHaveTextContent("Newalethialabs.io/acme-cloud");
		expect(dialog).toHaveTextContent("Links and bookmarks to the old URL stop working. Nothing redirects from it.");
		expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
		expect(saveOrgGeneral).not.toHaveBeenCalled();
	});

	it("Cancel sends nothing and keeps the edit", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		const dialog = await changeUrl(user, "acme-cloud");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(saveOrgGeneral).not.toHaveBeenCalled();
		expect(screen.getByDisplayValue("acme-cloud")).toBeInTheDocument();
		expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
	});

	it("a failure that is not about the URL stays in the dialog, with Retry", async () => {
		saveOrgGeneral.mockResolvedValue({ ok: false, error: { kind: "unexpected", ref: "ab12cd34" } });
		const user = userEvent.setup();
		renderOrgGeneral();
		const dialog = await changeUrl(user, "acme-cloud");
		await user.click(within(dialog).getByRole("button", { name: "Change URL" }));
		const alert = await within(dialog).findByRole("alert");
		expect(alert).toHaveTextContent("Couldn't complete that.");
		expect(alert).toHaveTextContent("ab12cd34");
		expect(toastError).not.toHaveBeenCalled();
		expect(replace).not.toHaveBeenCalled();
	});

	it("a save that keeps the URL asks nothing", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);
		await waitFor(() => expect(saveOrgGeneral).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});
});

describe("one save pattern (Δ2)", () => {
	it("the foot says nothing until something changes", () => {
		const { container } = renderOrgGeneral();
		expect(screen.queryByText("Applies across the console")).toBeNull();
		expect(screen.queryByText("You have unsaved changes")).toBeNull();
		expect(container.querySelector('[data-slot="inline-status"]')).toHaveAttribute("data-state", "idle");
	});

	it("after a save, \"Saved\" sits beside the button until the next edit", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		const description = screen.getByRole("textbox", { name: "Description" });
		await user.type(description, "x");
		await user.click(saveButtons()[0]);
		expect(await screen.findByText("Saved")).toBeInTheDocument();
		expect(toastSuccess).not.toHaveBeenCalled();
		await user.type(description, "y");
		expect(screen.queryByText("Saved")).toBeNull();
	});

	it("draws no Primary address row (Δ6)", () => {
		renderOrgGeneral();
		expect(screen.queryByText("Primary address")).toBeNull();
	});

	it("says the hints in plain words (Δ3, Δ4)", () => {
		renderOrgGeneral();
		expect(screen.getByText("Generated from the name until you upload one. A new image applies at once.")).toBeInTheDocument();
		expect(screen.getByText("Part of every link to this organization.")).toBeInTheDocument();
		expect(screen.getByText("Lowercase letters, numbers and hyphens.")).toBeInTheDocument();
	});
});

describe("read-only members: values, one sentence, only Leave (Δ8)", () => {
	const SENTENCE =
		"You can see these settings but not change them. Only the owner can change the profile. The exception limit needs the Manage exceptions permission, which owners have.";

	it.each(["viewer", "admin"])("a %s reads the values as text and the sentence naming who can change them", (role) => {
		const { container } = mountOrgGeneral(clientAs(role));
		expect(screen.getByText(/You can see these settings but not change them\./).closest('[data-slot="notice"]')).toHaveTextContent(SENTENCE);
		// No dead controls: no inputs, no Save, no Upload.
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("button", { name: /Save changes/ })).toBeNull();
		// The values, as text — not on the input surface.
		expect([...container.querySelectorAll('[data-slot="read-only-value"]')].map((el) => el.textContent)).toEqual([
			"Acme",
			"alethialabs.io/acme",
			"None",
			"7 days",
		]);
		// The Danger zone holds only Leave.
		expect(screen.queryByRole("group", { name: "Transfer ownership" })).toBeNull();
		expect(screen.queryByRole("group", { name: "Delete organization" })).toBeNull();
		expect(screen.getByRole("button", { name: "Leave organization" })).toBeEnabled();
	});

	it("a member a custom role lets change the limit is told only about the profile, and keeps the limit's form", () => {
		mountOrgGeneral(clientAs("admin", true));
		const notice = screen.getByText(/You can see the profile but not change it\./).closest('[data-slot="notice"]');
		expect(notice).toHaveTextContent("You can see the profile but not change it. Only the owner can change the profile.");
		expect(screen.getByRole("button", { name: "7 days" })).toBeEnabled();
	});

	it("the owner gets no sentence, the form, and all three danger rows", () => {
		mountOrgGeneral(clientAs("owner", true));
		expect(screen.queryByText(/You can see/)).toBeNull();
		expect(screen.getByRole("textbox", { name: "Organization name" })).toBeEnabled();
		expect(screen.getByRole("group", { name: "Transfer ownership" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Delete organization" })).toBeEnabled();
	});
});

// R6 E-17: unsaved profile edits are not dropped silently — the Save band says so, and a reload or a
// closed tab asks first, the same page-level guard Preview settings use. A save clears both.
describe("E-17 — unsaved profile edits", () => {
	/** Fires a cancelable `beforeunload` and answers whether the page asked to stay. */
	function leaving(): boolean {
		const event = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(event);
		return event.defaultPrevented;
	}

	it("a pristine form neither warns nor asks", () => {
		renderOrgGeneral();
		expect(screen.queryByText("You have unsaved changes")).toBeNull();
		expect(leaving()).toBe(false);
	});

	it("an edit says so in the Save band and guards a reload; a save clears both", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Organization name" }), " Corp");
		expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
		expect(leaving()).toBe(true);

		const [save] = saveButtons();
		if (!save) throw new Error("no Save button");
		await user.click(save);
		await waitFor(() => expect(screen.queryByText("You have unsaved changes")).toBeNull());
		expect(leaving()).toBe(false);
	});
});

describe("the exception limit (#10095 S4; Δ2, Δ7)", () => {
	it("a member without the permission reads the limit as text, with no default and no control", () => {
		renderOrgGeneral();
		const form = screen.queryByRole("form", { name: "Verification exceptions" });
		expect(form).toBeNull();
		expect(screen.getByText("7 days")).toBeInTheDocument();
		expect(
			screen.getByText("An exception lets a deploy go ahead although some of its checks failed. Each one ends within this time."),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "7 days" })).toBeNull();
	});

	it("an owner picks a preset and saves it; the default saves as no choice", async () => {
		const user = userEvent.setup();
		setExceptionPolicyAction.mockResolvedValue({ ok: true, data: { maxHours: 720, capHours: 720, updatedAt: null } });
		mountOrgGeneral(clientAs("owner", true));
		const form = screen.getByRole("form", { name: "Verification exceptions" });
		expect(form).toHaveTextContent("The default is 7 days.");
		const save = within(form).getByRole("button", { name: "Save changes" });
		expect(save).toBeDisabled();
		await user.click(within(form).getByRole("button", { name: "30 days" }));
		expect(save).toBeEnabled();
		// Raising the limit says nothing about exceptions already granted.
		expect(form).not.toHaveTextContent("Exceptions already granted keep their end date.");
		await user.click(save);
		await waitFor(() => expect(setExceptionPolicyAction).toHaveBeenCalledWith({ maxHours: 720 }));
		// Said beside the button, not in a toast; what was saved is the new baseline, so Save goes quiet.
		expect(await within(form).findByText("Saved")).toBeInTheDocument();
		expect(save).toBeDisabled();
	});

	it("lowering the limit says what happens to exceptions already granted, and only then", async () => {
		const user = userEvent.setup();
		mountOrgGeneral(clientAs("owner", true));
		const form = screen.getByRole("form", { name: "Verification exceptions" });
		expect(form).not.toHaveTextContent("Exceptions already granted keep their end date.");
		await user.click(within(form).getByRole("button", { name: "3 days" }));
		expect(form).toHaveTextContent("Exceptions already granted keep their end date.");
		await user.click(within(form).getByRole("button", { name: "7 days" }));
		expect(form).not.toHaveTextContent("Exceptions already granted keep their end date.");
	});

	it("a custom limit outside 1 to 2160 hours is refused before it is sent", async () => {
		const user = userEvent.setup();
		mountOrgGeneral(clientAs("owner", true));
		const form = screen.getByRole("form", { name: "Verification exceptions" });
		await user.click(within(form).getByRole("button", { name: "Custom" }));
		const hours = screen.getByRole("spinbutton", { name: "Longest an exception may last, in hours" });
		await user.type(hours, "3000");
		// Said as it is typed, on the field, and Save stays off until the value is in range.
		expect(await screen.findByText("Choose a whole number of hours from 1 to 2160.")).toBeInTheDocument();
		expect(hours).toHaveAttribute("aria-invalid", "true");
		expect(within(form).getByRole("button", { name: "Save changes" })).toBeDisabled();
		await user.clear(hours);
		await user.type(hours, "48");
		await waitFor(() => expect(within(form).getByRole("button", { name: "Save changes" })).toBeEnabled());
		expect(screen.queryByText("Choose a whole number of hours from 1 to 2160.")).toBeNull();
		expect(setExceptionPolicyAction).not.toHaveBeenCalled();
	});
});
