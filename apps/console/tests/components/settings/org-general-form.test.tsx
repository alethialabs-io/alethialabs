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

// The blocker list (#6927) is its own unit (tests/components/deletion/); nothing blocks here.
vi.mock("@/components/deletion/delete-blockers", () => ({ useDeleteBlockers: () => ({ gate: null, blocked: false }) }));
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
vi.mock("@/lib/org-url", () => ({ orgHost: () => "alethialabs.io" }));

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

beforeEach(() => {
	vi.clearAllMocks();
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

	it("says something human for an unexpected failure — a reference, never the server's text", async () => {
		saveOrgGeneral.mockResolvedValue({ ok: false, error: { kind: "unexpected", ref: "ab12cd34" } });
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		await user.click(saveButtons()[0]);

		await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
		expect(String(toastError.mock.calls[0][0])).toMatch(/Reference: ab12cd34/);
		expect(toastSuccess).not.toHaveBeenCalled();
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
		const row = screen.getByRole("group", { name: "Delete organization" });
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
		renderOrgGeneral();
		await user.type(screen.getByRole("textbox", { name: "Description" }), "x");
		const [first] = saveButtons();
		await user.click(first);
		await user.click(first);
		await user.click(first);

		await waitFor(() => expect(saveOrgGeneral).toHaveBeenCalledTimes(1));
		for (const button of saveButtons()) {
			expect(button).toBeDisabled();
			expect(button).toHaveTextContent("Saving…");
		}
		await act(async () => finish({ ok: true, data: { name: "Acme", slug: "acme" } }));
		await waitFor(() => expect(saveButtons()[0]).not.toHaveTextContent("Saving…"));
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
		await waitFor(() => expect(replace).toHaveBeenCalledWith("/acme-corp/~/settings/general"));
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
		const dialog = await screen.findByRole("alertdialog");
		const confirm = within(dialog).getByRole("button", { name: "Delete organization" });
		expect(confirm).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "Acm");
		expect(confirm).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "e");
		expect(confirm).toBeEnabled();
		expect(deleteOrganization).not.toHaveBeenCalled();
	});

	it("the confirmation states the live-environment rule before anything is sent (#6800)", async () => {
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");

		expect(dialog).toHaveTextContent(
			"An organization with a live or in-flight environment cannot be deleted: destroy those environments first.",
		);
		expect(dialog).toHaveTextContent("Nothing is destroyed in your cloud accounts.");
		expect(deleteOrganization).not.toHaveBeenCalled();
	});

	it("toasts the server's sentence when a live environment blocks the delete (#6800)", async () => {
		const refusal =
			"This organization has a live or in-flight environment: payments / production. Destroy it before deleting the organization.";
		deleteOrganization.mockResolvedValue({ ok: false, error: { kind: "conflict", message: refusal } });
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		await confirmDelete(user, dialog);

		await waitFor(() => expect(toastError).toHaveBeenCalledWith(refusal));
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

	it("stays on the page and says why when the server refuses", async () => {
		deleteOrganization.mockResolvedValue({
			ok: false,
			error: { kind: "forbidden", message: "You don't have permission to do that." },
		});
		const user = userEvent.setup();
		renderOrgGeneral();
		await user.click(screen.getByRole("button", { name: "Delete organization" }));
		const dialog = await screen.findByRole("alertdialog");
		await confirmDelete(user, dialog);

		await waitFor(() => expect(toastError).toHaveBeenCalledWith("You don't have permission to do that."));
		expect(push).not.toHaveBeenCalled();
	});
});

describe("controls a role cannot use are disabled, with the reason (review advisory on #6216)", () => {
	it("a viewer sees every field read-only and Save disabled, saying why", () => {
		const client = seededClient();
		client.setQueryData(orpc.workspace.context.queryKey(), CONTEXT("viewer"));
		renderOrgGeneral(undefined, client);
		expect(screen.getByRole("textbox", { name: "Organization name" })).toBeDisabled();
		for (const button of screen.getAllByRole("button", { name: "Save changes" })) {
			expect(button).toBeDisabled();
			expect(button).toHaveAccessibleDescription("Only the organization's owner can change these settings");
		}
	});

	it("an admin may neither edit nor delete — the plugin grants organization:update to the owner only", () => {
		const client = seededClient();
		client.setQueryData(orpc.workspace.context.queryKey(), CONTEXT("admin"));
		renderOrgGeneral(undefined, client);
		expect(screen.getByRole("textbox", { name: "Organization name" })).toBeDisabled();
		for (const button of screen.getAllByRole("button", { name: "Save changes" })) {
			expect(button).toBeDisabled();
			expect(button).toHaveAccessibleDescription("Only the organization's owner can change these settings");
		}
		const del = screen.getByRole("button", { name: "Delete organization" });
		expect(del).toBeDisabled();
		expect(del).toHaveAccessibleDescription("Only the organization's owner can delete it");
	});

	it("the owner may do both", () => {
		const client = seededClient();
		client.setQueryData(orpc.workspace.context.queryKey(), CONTEXT("owner"));
		renderOrgGeneral(undefined, client);
		expect(screen.getByRole("textbox", { name: "Organization name" })).toBeEnabled();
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

describe("the exception limit (#10095 S4)", () => {
	it("a member without the permission sees the limit and why they cannot change it", () => {
		renderOrgGeneral();
		expect(screen.getByText("The default: 7 days.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "7 days" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Save limit" })).toBeDisabled();
	});

	it("an owner picks a preset and saves it; the default saves as no choice", async () => {
		const user = userEvent.setup();
		const client = seededClient();
		client.setQueryData(orpc.settings.org.queryKey(), { scope: "organization", settings: ACME });
		client.setQueryData(orpc.evidence.exceptionPolicy.queryKey(), { ...EXCEPTION_POLICY, canManage: true });
		setExceptionPolicyAction.mockResolvedValue({ ok: true, data: { maxHours: 720, capHours: 720, updatedAt: null } });
		mountOrgGeneral(client);
		const save = screen.getByRole("button", { name: "Save limit" });
		expect(save).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "30 days" }));
		expect(save).toBeEnabled();
		await user.click(save);
		await waitFor(() => expect(setExceptionPolicyAction).toHaveBeenCalledWith({ maxHours: 720 }));
		// Said beside the button, not in a toast; what was saved is the new baseline, so Save goes quiet.
		expect(await screen.findByText("Saved")).toBeInTheDocument();
		expect(save).toBeDisabled();
	});

	it("a custom limit outside 1 to 2160 hours is refused before it is sent", async () => {
		const user = userEvent.setup();
		const client = seededClient();
		client.setQueryData(orpc.settings.org.queryKey(), { scope: "organization", settings: ACME });
		client.setQueryData(orpc.evidence.exceptionPolicy.queryKey(), { ...EXCEPTION_POLICY, canManage: true });
		mountOrgGeneral(client);
		await user.click(screen.getByRole("button", { name: "Custom" }));
		await user.type(screen.getByRole("spinbutton", { name: "Longest an exception may last, in hours" }), "3000");
		await user.click(screen.getByRole("button", { name: "Save limit" }));
		expect(await screen.findByText("Choose a whole number of hours from 1 to 2160.")).toBeInTheDocument();
		expect(setExceptionPolicyAction).not.toHaveBeenCalled();
	});
});
