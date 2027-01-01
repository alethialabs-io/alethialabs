// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6459 — the dimension editor, now a 680 modal (org settings design 2026-12-31, classification Δ1).
// Create follows the label it watches, and opening on a template seeds both the form (the template's
// fields) and the modal's own state (its values, staged). The open-time reset is split in two: the
// modal's state during render and the form in an effect. These pin that both halves still land on the
// same open, and the design's fields: a key shown as text once it cannot change, "Applies to" that
// cannot save the opposite of what was chosen, and "Several values per resource" with its sentence.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/classification/dimensions", () => ({
	createDimension: vi.fn(),
	createDimensionWithValues: vi.fn(),
	updateDimension: vi.fn(async () => ({ ok: true, data: { id: "d1" } })),
}));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import type { DimensionDTO } from "@/app/server/actions/classification/dimensions";
import { createDimensionWithValues, updateDimension } from "@/app/server/actions/classification/dimensions";
import { DimensionEditorDialog } from "@/components/classification/dimension-editor-dialog";

/** Renders the modal open in create mode, optionally on a template. */
function renderSheet(initialTemplateKey?: string) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={qc}>
			<DimensionEditorDialog open onOpenChange={() => {}} initialTemplateKey={initialTemplateKey} />
		</QueryClientProvider>,
	);
}

/** An existing dimension to edit. */
const EXISTING: DimensionDTO = {
	id: "d1",
	key: "data_classification",
	label: "Data classification",
	description: "Sensitivity tier for the data a resource stores or processes.",
	multi: false,
	position: 0,
	appliesTo: [],
	resourceCount: 7,
	values: [],
};

describe("DimensionEditorDialog", () => {
	it("is a modal titled New dimension, with the design's subtitle", () => {
		renderSheet();
		const dialog = screen.getByRole("dialog", { name: "New dimension" });
		expect(dialog).toHaveAccessibleDescription(
			"A label you sort resources by, such as Environment or Team, and the values it can take.",
		);
	});

	it("shows an existing dimension's key as text, with why it cannot change", () => {
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={qc}>
				<DimensionEditorDialog open onOpenChange={() => {}} dimension={EXISTING} />
			</QueryClientProvider>,
		);
		const dialog = screen.getByRole("dialog", { name: "Edit dimension" });
		expect(within(dialog).queryByRole("textbox", { name: "Key" })).toBeNull();
		expect(within(dialog).getByText("data_classification")).toBeInTheDocument();
		expect(within(dialog).getByText("Fixed once created, so existing assignments keep working.")).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
	});

	it("'Several values per resource' says what its current value does", async () => {
		const user = userEvent.setup();
		renderSheet();
		const box = screen.getByRole("checkbox", { name: "Several values per resource" });
		expect(box).toHaveAccessibleDescription("A resource holds one value; assigning another replaces it.");
		await user.click(box);
		expect(box).toHaveAccessibleDescription("A resource can carry more than one of these values.");
	});

	it("will not save 'only some kinds' with none chosen, because that would mean all of them", async () => {
		const user = userEvent.setup();
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={qc}>
				<DimensionEditorDialog open onOpenChange={() => {}} dimension={{ ...EXISTING, appliesTo: ["project"] }} />
			</QueryClientProvider>,
		);
		const project = screen.getByRole("checkbox", { name: "Project" });
		expect(project).toBeChecked();
		await user.click(project);
		expect(screen.getByRole("alert")).toHaveTextContent("Choose at least one kind, or apply it to all resources.");
		expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
		await user.click(screen.getByRole("checkbox", { name: "Environment" }));
		const save = screen.getByRole("button", { name: "Save changes" });
		expect(save).toBeEnabled();
		await user.click(save);
		expect(vi.mocked(updateDimension)).toHaveBeenCalledWith(expect.objectContaining({ id: "d1", applies_to: ["project_environment"] }));
	});

	it("enables Create only once the label has text", async () => {
		const user = userEvent.setup();
		renderSheet();
		const create = screen.getByRole("button", { name: /Create dimension/ });
		expect(create).toBeDisabled();

		await user.type(screen.getByLabelText("Label"), "Team");
		expect(create).toBeEnabled();
	});

	it("opening on a template seeds its label and stages its values", async () => {
		renderSheet("environment");
		expect(await screen.findByDisplayValue("Environment")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove Production" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Create dimension/ })).toBeEnabled();
	});

	// #6825 (F-13): a validation message about anything the sheet has no field for used to be
	// dropped, so Save did nothing. The template create names its fields `dimension.*` and
	// `values.N.*`; each must reach the reader.
	it("puts a template create's dimension message under its field and a staged value's in the root error", async () => {
		vi.mocked(createDimensionWithValues).mockResolvedValueOnce({
			ok: false,
			error: {
				kind: "validation",
				message: "Check the highlighted fields.",
				fields: {
					"dimension.key": ["Another dimension already uses this key."],
					"values.1.value": ["Use lowercase letters, numbers, and single - or _ separators."],
				},
			},
		});
		const user = userEvent.setup();
		renderSheet("environment");
		await screen.findByDisplayValue("Environment");
		await user.click(screen.getByRole("button", { name: /Create dimension/ }));

		expect(await screen.findByText("Another dimension already uses this key.")).toBeInTheDocument();
		// The root error is the form's notice; the key's own message is a second alert under its field.
		const root = (await screen.findAllByRole("alert")).find((el) => el.getAttribute("data-slot") === "notice");
		if (!root) throw new Error("the form's root error did not render");
		// The template's second staged value is "Staging": the message names it.
		expect(
			within(root).getByText(
				"“Staging”: Use lowercase letters, numbers, and single - or _ separators.",
			),
		).toBeInTheDocument();
	});

	it("refuses to stage a value with no letter or number, and says why", async () => {
		const user = userEvent.setup();
		renderSheet();
		const box = screen.getByLabelText("New value label");
		await user.type(box, "!!!{Enter}");

		expect(screen.getByRole("alert")).toHaveTextContent(
			"A value needs at least one letter or number.",
		);

		await user.type(box, "a");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	// F-15: a template picked (the form is RESET to its fields, so the form alone reads pristine) and
	// values staged are work too — closing asks before dropping them.
	describe("dirty tracking covers the template and the staged values (F-15)", () => {
		/** Renders the modal open in create mode with a spy on `onOpenChange`. */
		function renderWithSpy() {
			const onOpenChange = vi.fn();
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(
				<QueryClientProvider client={qc}>
					<DimensionEditorDialog open onOpenChange={onOpenChange} />
				</QueryClientProvider>,
			);
			return onOpenChange;
		}

		it("a pristine modal closes without asking", async () => {
			const user = userEvent.setup();
			const onOpenChange = renderWithSpy();
			await user.click(screen.getByRole("button", { name: "Cancel" }));
			expect(onOpenChange).toHaveBeenCalledWith(false);
			expect(screen.queryByText("Discard your changes?")).toBeNull();
		});

		it("picking a template makes Cancel ask first", async () => {
			const user = userEvent.setup();
			const onOpenChange = renderWithSpy();
			// "Environment" is also a kind's name, so the template is found inside its group.
			const templates = screen.getByRole("group", { name: "Start from a template" });
			await user.click(within(templates).getByRole("button", { name: "Environment" }));
			await user.click(screen.getByRole("button", { name: "Cancel" }));
			expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
			expect(onOpenChange).not.toHaveBeenCalled();
		});

		it("a staged value alone makes Cancel ask first", async () => {
			const user = userEvent.setup();
			const onOpenChange = renderWithSpy();
			await user.type(screen.getByLabelText("New value label"), "Blue{Enter}");
			expect(screen.getByRole("button", { name: "Remove Blue" })).toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Cancel" }));
			expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
			expect(onOpenChange).not.toHaveBeenCalled();
		});
	});
});
