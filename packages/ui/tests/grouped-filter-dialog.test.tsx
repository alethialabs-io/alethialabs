// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RTL test for the GroupedFilterDialog: a trigger opens a framed dialog of multi-select option
// groups whose selection is a DRAFT until the primary button applies it. We exercise the real
// component through a stateful harness, so the assertions are about what the caller receives:
// one `onChange` per apply carrying the whole draft, nothing on cancel, and the trigger's count.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { type GroupedFilterGroup, GroupedFilterDialog } from "../src/grouped-filter-dialog";

const GROUPS: GroupedFilterGroup[] = [
	{
		label: "Auth",
		options: [
			{ value: "login", label: "Login", count: 3 },
			{ value: "logout", label: "Logout", count: 0 },
		],
	},
	{
		label: "Billing",
		options: [
			{ value: "invoice", label: "Invoice" },
			{ value: "refund", label: "Refund" },
		],
	},
];

/** The real component, controlled from here like a real caller, with every applied value spied. */
function Harness({ onChange, initial = [] }: { onChange: (next: string[]) => void; initial?: string[] }) {
	const [value, setValue] = useState<string[]>(initial);
	return (
		<GroupedFilterDialog
			label="Event type"
			title="Filter events"
			description="Pick which events to show"
			groups={GROUPS}
			value={value}
			applyLabel={(draft) => (draft.length === 0 ? "Show all" : `Show ${draft.length} types`)}
			onChange={(next) => {
				setValue(next);
				onChange(next);
			}}
		/>
	);
}

/** The outer trigger button (carries the label + applied-count badge). */
function trigger() {
	return screen.getByRole("button", { name: /^event type/i });
}

describe("GroupedFilterDialog", () => {
	it("renders every group and option, with counts, once opened", async () => {
		const user = userEvent.setup();
		render(<Harness onChange={vi.fn()} />);
		expect(screen.queryByText("Auth")).not.toBeInTheDocument();

		await user.click(trigger());

		expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(screen.getByText("Filter events")).toBeInTheDocument();
		expect(screen.getByText("Pick which events to show")).toBeInTheDocument();
		// No group is collapsed: every option is reachable straight away.
		for (const name of ["Invoice", "Refund"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
		// A counted option's name carries its count.
		expect(screen.getByRole("button", { name: /^Login.*3/ })).toBeInTheDocument();
	});

	it("applies the whole draft once, on the primary button", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<Harness onChange={onChange} />);
		await user.click(trigger());

		await user.click(screen.getByRole("button", { name: /^Login/ }));
		await user.click(screen.getByRole("button", { name: "Invoice" }));
		expect(onChange).not.toHaveBeenCalled();
		// The primary button says what applying shows, from the draft as it stands.
		await user.click(screen.getByRole("button", { name: "Show 2 types" }));

		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenLastCalledWith(["login", "invoice"]);
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(trigger()).toHaveTextContent("2");
	});

	it("drops the draft on Cancel and on Escape", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<Harness onChange={onChange} initial={["refund"]} />);

		await user.click(trigger());
		await user.click(screen.getByRole("button", { name: "Invoice" }));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(onChange).not.toHaveBeenCalled();

		// Reopened, the draft is the applied value again, not the abandoned edit.
		await user.click(trigger());
		expect(screen.getByRole("button", { name: "Invoice" })).toHaveAttribute("aria-pressed", "false");
		expect(screen.getByRole("button", { name: "Refund" })).toHaveAttribute("aria-pressed", "true");
		await user.click(screen.getByRole("button", { name: "Invoice" }));
		await user.keyboard("{Escape}");
		expect(onChange).not.toHaveBeenCalled();
	});

	it("select-all toggles every option in a group in the draft", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<Harness onChange={onChange} />);
		await user.click(trigger());

		await user.click(screen.getByRole("button", { name: "Select all: Auth" }));
		expect(screen.getByRole("button", { name: /^Logout/ })).toHaveAttribute("aria-pressed", "true");
		await user.click(screen.getByRole("button", { name: "Deselect all: Auth" }));
		await user.click(screen.getByRole("button", { name: "Select all: Billing" }));
		await user.click(screen.getByRole("button", { name: "Show 2 types" }));
		expect(onChange).toHaveBeenLastCalledWith(["invoice", "refund"]);
	});

	it("Clear empties the draft, and applying it clears the filter", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<Harness onChange={onChange} initial={["login", "invoice", "refund"]} />);
		expect(trigger()).toHaveTextContent("3");
		await user.click(trigger());

		await user.click(screen.getByRole("button", { name: "Clear" }));
		expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Show all" }));
		expect(onChange).toHaveBeenLastCalledWith([]);
		expect(trigger()).toHaveTextContent(/^Event type$/);
	});

	it("says Apply when the caller gives no words for the primary button", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<GroupedFilterDialog label="Types" groups={GROUPS} value={[]} onChange={onChange} />);
		await user.click(screen.getByRole("button", { name: "Types" }));
		await user.click(screen.getByRole("button", { name: "Apply" }));
		expect(onChange).toHaveBeenCalledWith([]);
	});
});
