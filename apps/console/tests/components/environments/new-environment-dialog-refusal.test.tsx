// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #5445 — the new-environment dialog says WHY a name was refused, under the name field.
//
// `addEnvironment` / `duplicateEnvironment` used to THROW their name refusals, and the dialog
// toasted `err.message`. In a production build a thrown server-action message is replaced by a
// digest, so the user was told nothing they could act on. The actions now RETURN
// `{ ok: false, error }`; this file pins the half the user sees: the sentence is rendered next to
// the field, the field is marked invalid and described by it, nothing is toasted, and the dialog
// stays open so the name can be retyped.
//
// Against the old dialog every case fails: it destructured `{ environment }` from the result, so a
// refusal value reached `onCreated(undefined.name)` and toasted a TypeError instead.
//
// #6120: the create runs through `useActionMutation` — the refusal is a `validation` result on the
// name field, handed to the form rather than to a toast — and a created environment invalidates the
// topbar switcher's read and the Environments page's, so both list it without a reload.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const addEnvironment = vi.fn();
const duplicateEnvironment = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/server/actions/projects", () => ({
	addEnvironment: (...a: unknown[]) => addEnvironment(...a),
	duplicateEnvironment: (...a: unknown[]) => duplicateEnvironment(...a),
}));
vi.mock("sonner", () => ({
	toast: {
		error: (...a: unknown[]) => toastError(...a),
		success: (...a: unknown[]) => toastSuccess(...a),
	},
}));

import type { SwitcherEnv } from "@/app/server/actions/resolve";
import { NewEnvironmentDialog } from "@/components/environments/new-environment-dialog";
import { orpc } from "@/lib/rpc/client";

let client: QueryClient;

const TAKEN = 'This project already has an environment named "staging". Choose another name.';

/** The default environment, on its own cluster (the Fabric Create project gives it). */
const PRODUCTION: SwitcherEnv = {
	id: "env-1",
	project_id: "p1",
	name: "production",
	is_default: true,
	stage: "production",
	fabric_id: "fabric-1",
	placement_mode: "dedicated",
};

/** Renders the open dialog over `envs` — by default one existing (default) environment with a cluster. */
function renderIt(onCreated = vi.fn(), envs: SwitcherEnv[] = [PRODUCTION]) {
	const onOpenChange = vi.fn();
	render(
		<QueryClientProvider client={client}>
			<NewEnvironmentDialog
				open
				onOpenChange={onOpenChange}
				projectId="p1"
				envs={envs}
				onCreated={onCreated}
			/>
		</QueryClientProvider>,
	);
	return { onCreated, onOpenChange };
}

beforeEach(() => {
	vi.clearAllMocks();
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

describe("NewEnvironmentDialog — a refused name", () => {
	it("renders the server's sentence under the field, marks the field invalid, and stays open", async () => {
		duplicateEnvironment.mockResolvedValue({ ok: false, error: TAKEN });
		const user = userEvent.setup();
		const { onCreated, onOpenChange } = renderIt();

		const field = screen.getByLabelText("Environment name");
		await user.type(field, "Staging");
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(TAKEN);
		// The server's refusal is a problem notice in the error tier, not plain ink (the look, #10761).
		expect(alert).toHaveAttribute("data-tone", "problem");
		expect(field).toHaveAttribute("aria-invalid", "true");
		expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(alert.closest("[id]")?.id);
		expect(duplicateEnvironment).toHaveBeenCalledWith("p1", "env-1", "Staging", "namespace");
		expect(toastError).not.toHaveBeenCalled();
		expect(onCreated).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalledWith(false);
	});

	it("does the same on the Empty path, and clears the sentence once the name is edited", async () => {
		addEnvironment.mockResolvedValue({
			ok: false,
			error: 'Environment name "settings" is reserved by the console.',
		});
		const user = userEvent.setup();
		renderIt();

		const field = screen.getByLabelText("Environment name");
		await user.type(field, "settings");
		await user.click(screen.getByRole("button", { name: /empty environment/i }));
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(/reserved by the console/);
		expect(addEnvironment).toHaveBeenCalledWith("p1", {
			name: "settings",
			stage: "development",
			placement: "namespace",
		});

		await user.type(field, "-2");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(field).toHaveAttribute("aria-invalid", "false");
	});

	it("still creates and hands the new name back on success", async () => {
		duplicateEnvironment.mockResolvedValue({
			ok: true,
			environment: { id: "env-2", name: "staging" },
		});
		const user = userEvent.setup();
		const { onCreated } = renderIt();

		await user.type(screen.getByLabelText("Environment name"), "Staging");
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith("staging"));
		// The new environment appearing in the list is the confirmation (SPEC §2: no toast for what is on screen).
		expect(toastSuccess).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("invalidates the switcher's environment list and the Environments page's read on success", async () => {
		const switcher = [...orpc.workspace.environments.queryKey({ input: { project: "payments" } })];
		const page = [...orpc.environments.overview.queryKey({ input: { project: "payments" } })];
		client.setQueryData(switcher, []);
		client.setQueryData(page, {});
		addEnvironment.mockResolvedValue({ ok: true, environment: { id: "env-2", name: "qa" } });
		const user = userEvent.setup();
		const { onCreated } = renderIt();

		await user.type(screen.getByLabelText("Environment name"), "qa");
		await user.click(screen.getByRole("button", { name: /empty environment/i }));
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith("qa"));
		expect(client.getQueryState(switcher)?.isInvalidated).toBe(true);
		expect(client.getQueryState(page)?.isInvalidated).toBe(true);
	});

	it("disables Create while the create is in flight, so a second click sends nothing", async () => {
		let settle: (v: unknown) => void = () => {};
		duplicateEnvironment.mockReturnValue(new Promise((r) => (settle = r)));
		const user = userEvent.setup();
		renderIt();

		await user.type(screen.getByLabelText("Environment name"), "qa");
		await user.click(screen.getByRole("button", { name: "Create environment" }));
		const pending = await screen.findByRole("button", { name: "Creating…" });
		expect(pending).toBeDisabled();
		await user.click(pending);
		expect(duplicateEnvironment).toHaveBeenCalledTimes(1);
		settle({ ok: true, environment: { id: "env-2", name: "qa" } });
	});
});

// #6819 — the dialog is a real form (react-hook-form + zod): Enter submits it, a missing name is said
// under its field before anything is sent, and an empty environment is given a stage instead of
// always landing in Development.
describe("NewEnvironmentDialog — a form", () => {
	it("refuses an empty name under the field, and sends nothing", async () => {
		const user = userEvent.setup();
		renderIt();
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Environment name is required");
		expect(screen.getByLabelText("Environment name")).toHaveAttribute("aria-invalid", "true");
		expect(duplicateEnvironment).not.toHaveBeenCalled();
		expect(addEnvironment).not.toHaveBeenCalled();
	});

	it("Enter in the name field submits", async () => {
		duplicateEnvironment.mockResolvedValue({ ok: true, environment: { id: "env-2", name: "qa" } });
		const user = userEvent.setup();
		const { onCreated } = renderIt();
		await user.type(screen.getByLabelText("Environment name"), "qa{Enter}");
		await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith("qa"));
		expect(duplicateEnvironment).toHaveBeenCalledWith("p1", "env-1", "qa", "namespace");
	});

	it("a duplicate picks a base; an empty environment picks a stage instead", async () => {
		const user = userEvent.setup();
		renderIt();
		expect(screen.getByRole("combobox", { name: "Base environment" })).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Stage" })).toBeNull();

		await user.click(screen.getByRole("button", { name: /empty environment/i }));
		expect(screen.getByRole("combobox", { name: "Stage" })).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Base environment" })).toBeNull();
	});

	it("asks where the environment runs, and defaults to a namespace on the existing cluster", () => {
		renderIt();
		expect(screen.getByRole("radiogroup", { name: "Runs on" })).toBeInTheDocument();
		const namespace = screen.getByRole("radio", { name: /A namespace on the project's cluster/ });
		expect(namespace).toHaveAttribute("aria-checked", "true");
		expect(namespace).not.toHaveAttribute("aria-disabled");
		// Names the cluster it shares, by the environment that owns it.
		expect(namespace).toHaveTextContent(/Shares the cluster the production environment runs on/);
	});

	// The look found the namespace default refused on every project whose environments were all
	// added as their own clusters (no Fabric): the dialog defaulted to it and promised a shared cluster.
	it("with no cluster to share, defaults to its own cluster and says why a namespace is unavailable", async () => {
		addEnvironment.mockResolvedValue({ ok: true, environment: { id: "env-2", name: "qa" } });
		const user = userEvent.setup();
		renderIt(vi.fn(), [{ ...PRODUCTION, fabric_id: null }]);

		const own = screen.getByRole("radio", { name: /Its own cluster/ });
		const namespace = screen.getByRole("radio", { name: /A namespace on the project's cluster/ });
		expect(own).toHaveAttribute("aria-checked", "true");
		expect(namespace).toHaveAttribute("aria-disabled", "true");
		expect(namespace).toHaveTextContent("This project has no shared cluster yet, so a namespace has nowhere to run.");
		expect(screen.getByRole("dialog")).not.toHaveTextContent(/Shares the cluster/);

		await user.click(namespace);
		expect(own).toHaveAttribute("aria-checked", "true");

		await user.type(screen.getByLabelText("Environment name"), "qa");
		await user.click(screen.getByRole("button", { name: /empty environment/i }));
		await user.click(screen.getByRole("button", { name: "Create environment" }));
		await vi.waitFor(() =>
			expect(addEnvironment).toHaveBeenCalledWith("p1", { name: "qa", stage: "development", placement: "dedicated" }),
		);
	});

	it("puts a placement refusal under Runs on as a problem notice, not under the name", async () => {
		const reserved = "Namespace \u201cargocd\u201d is reserved on the host cluster: Argo CD runs there.";
		duplicateEnvironment.mockResolvedValue({ ok: false, error: reserved, field: "placement" });
		const user = userEvent.setup();
		renderIt();

		const field = screen.getByLabelText("Environment name");
		await user.type(field, "argocd");
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(reserved);
		expect(alert).toHaveAttribute("data-slot", "notice");
		expect(alert).toHaveAttribute("data-tone", "problem");
		expect(field).toHaveAttribute("aria-invalid", "false");
	});

	it("never suggests a name the project already uses", () => {
		renderIt(vi.fn(), [PRODUCTION, { ...PRODUCTION, id: "env-2", name: "staging", is_default: false }]);
		expect(screen.getByLabelText("Environment name")).toHaveAttribute("placeholder", "qa");
	});

	it("closes itself once the environment is created", async () => {
		duplicateEnvironment.mockResolvedValue({ ok: true, environment: { id: "env-2", name: "qa" } });
		const user = userEvent.setup();
		const { onOpenChange } = renderIt();
		await user.type(screen.getByLabelText("Environment name"), "qa");
		await user.click(screen.getByRole("button", { name: "Create environment" }));
		await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("says promote, the console's word for moving a change between environments", () => {
		renderIt();
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent(/until you promote them to another/);
		expect(dialog).not.toHaveTextContent(/sync/i);
	});
});

// #6459 — opening seeds the base from `defaultBaseId` (an env's Duplicate action).
describe("NewEnvironmentDialog — the base an opening seeds", () => {
	const ENVS: SwitcherEnv[] = [
		PRODUCTION,
		{ ...PRODUCTION, id: "env-2", name: "staging", is_default: false, stage: "staging" },
	];

	/** The dialog over two environments, open or not, duplicating `defaultBaseId` when given. */
	function dialog(open: boolean, defaultBaseId?: string) {
		return (
			<QueryClientProvider client={client}>
				<NewEnvironmentDialog
					open={open}
					onOpenChange={vi.fn()}
					projectId="p1"
					envs={ENVS}
					defaultBaseId={defaultBaseId}
					onCreated={vi.fn()}
				/>
			</QueryClientProvider>
		);
	}

	it("duplicates the env the dialog was opened for, including on a later opening", async () => {
		duplicateEnvironment.mockResolvedValue({ ok: true, environment: { id: "env-3", name: "qa" } });
		const user = userEvent.setup();
		const { rerender } = render(dialog(false));
		rerender(dialog(true, "env-2"));

		await user.type(screen.getByLabelText("Environment name"), "qa");
		await user.click(screen.getByRole("button", { name: "Create environment" }));

		await vi.waitFor(() => expect(duplicateEnvironment).toHaveBeenCalledWith("p1", "env-2", "qa", "namespace"));
	});
});

