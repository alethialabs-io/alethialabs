// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The import screen's manual entry: typing a repository URL used to do nothing. The field reported
// each keystroke through `onChange`, and the import list adds a repository only when one is handed
// to it. With `onManualAdd` the field now has an Add button, Enter adds too, and the URL is checked
// first (a full https:// URL, the only kind the scanner takes), so a typo is said under the field
// and nothing is sent. Without `onManualAdd` the field stays the plain value field other screens
// save through their own form.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authClient: { linkSocial: vi.fn() } }));
vi.mock("@/app/server/actions/identities", () => ({ getLinkedProviders: vi.fn(async () => []) }));
vi.mock("@/app/server/actions/git/repositories", () => ({
	fetchRepositoriesByProvider: vi.fn(() => new Promise(() => {})),
}));
vi.mock("@/components/design-project/repository-context", () => ({ useRepositoryContext: () => null }));
vi.mock("next/navigation", () => ({
	usePathname: () => "/acme/~/new",
	useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { RepositorySelector } = await import("@/components/repository-selector");

const onManualAdd = vi.fn();
const onChange = vi.fn();

/** The selector with nothing linked, opened on its manual-entry field. */
async function manualField(withAdd: boolean) {
	const user = userEvent.setup();
	render(
		<RepositorySelector
			value={undefined}
			onChange={onChange}
			label=""
			linkedProviders={[]}
			{...(withAdd ? { onManualAdd } : {})}
		/>,
	);
	await user.click(screen.getByRole("button", { name: "Or enter repository URL manually" }));
	return { user, field: screen.getByRole("textbox", { name: "Repository URL" }) };
}

beforeEach(() => {
	onManualAdd.mockReset();
	onChange.mockReset();
});

describe("RepositorySelector — adding a typed repository URL", () => {
	it("Enter adds the typed URL, trimmed, and clears the field", async () => {
		const { user, field } = await manualField(true);
		await user.type(field, "  https://github.com/acme/shop-api  {Enter}");
		expect(onManualAdd).toHaveBeenCalledTimes(1);
		expect(onManualAdd).toHaveBeenCalledWith("https://github.com/acme/shop-api");
		expect(field).toHaveValue("");
	});

	it("the Add button adds the typed URL", async () => {
		const { user, field } = await manualField(true);
		await user.type(field, "https://gitlab.com/acme/worker");
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(onManualAdd).toHaveBeenCalledTimes(1);
		expect(onManualAdd).toHaveBeenCalledWith("https://gitlab.com/acme/worker");
	});

	it("an empty field, a non-URL and a non-https URL are refused in place, and nothing is added", async () => {
		const { user, field } = await manualField(true);
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Enter a repository URL.");

		await user.type(field, "acme/shop-api{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent("Enter a full repository URL (https://…).");

		await user.clear(field);
		await user.type(field, "http://github.com/acme/shop-api{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent("Only https:// repository URLs can be scanned.");
		expect(field).toHaveAttribute("aria-invalid", "true");
		expect(onManualAdd).not.toHaveBeenCalled();
	});

	it("Enter does not submit a form the selector sits in", async () => {
		const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
		const user = userEvent.setup();
		render(
			<form onSubmit={onSubmit}>
				<RepositorySelector value={undefined} onChange={onChange} label="" linkedProviders={[]} onManualAdd={onManualAdd} />
			</form>,
		);
		await user.click(screen.getByRole("button", { name: "Or enter repository URL manually" }));
		await user.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/acme/shop-api{Enter}");
		expect(onManualAdd).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("without onManualAdd the field is a plain value field: no Add button, each keystroke reported", async () => {
		const { user, field } = await manualField(false);
		expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
		await user.type(field, "h");
		expect(onChange).toHaveBeenLastCalledWith("h");
	});
});
