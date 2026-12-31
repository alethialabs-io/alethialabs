// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DateRangePanel } from "../src/date-range-filter";
import { QuickRangeFilter } from "../src/quick-range-filter";
import { formatInZone, localTimeZone, presetRange } from "../src/range";

/** Renders the filter with a spy onChange and opens its popover. */
async function open(user: ReturnType<typeof userEvent.setup>) {
	const onChange = vi.fn();
	render(
		<QuickRangeFilter
			label="Last 7 days"
			value={presetRange("7d")}
			onChange={onChange}
		/>,
	);
	await user.click(screen.getByRole("button", { name: /last 7 days/i }));
	return onChange;
}

describe("QuickRangeFilter", () => {
	it("says a translated screen's words for its presets and prose", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<QuickRangeFilter
				label="Последните 7 дни"
				value={presetRange("7d")}
				onChange={onChange}
				presets={[{ id: "7d", label: "Последните 7 дни" }, { id: "30d", label: "Последните 30 дни" }]}
				labels={{ relative: "Относителен период", fixed: "Фиксирани дати" }}
			/>,
		);
		await user.click(screen.getByRole("button", { name: /Последните 7 дни/ }));
		expect(screen.getByText("Относителен период")).toBeInTheDocument();
		expect(screen.getByText("Фиксирани дати")).toBeInTheDocument();
		// The typed grammar is the parser's and stays as it is.
		expect(screen.getByPlaceholderText(/10d, 2 weeks/i)).toBeInTheDocument();
		await user.click(screen.getByText("Последните 30 дни"));
		expect(onChange.mock.calls[0]?.[1]).toBe("Последните 30 дни");
	});

	it("shows the current label on the trigger", () => {
		render(
			<QuickRangeFilter
				label="Last 30 days"
				value={presetRange("30d")}
				onChange={vi.fn()}
			/>,
		);
		expect(screen.getByRole("button", { name: /last 30 days/i })).toBeInTheDocument();
	});

	it("emits the preset range + label when a preset is clicked", async () => {
		const user = userEvent.setup();
		const onChange = await open(user);
		await user.click(screen.getByText("Last 14 days"));
		expect(onChange).toHaveBeenCalledTimes(1);
		const [range, label] = onChange.mock.calls[0];
		expect(label).toBe("Last 14 days");
		expect(range.from).toBeInstanceOf(Date);
		expect(range.to.getTime()).toBeGreaterThan(range.from.getTime());
	});

	it("parses a typed relative range on submit", async () => {
		const user = userEvent.setup();
		const onChange = await open(user);
		const input = screen.getByPlaceholderText(/10d, 2 weeks/i);
		await user.type(input, "2 weeks{Enter}");
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange.mock.calls[0][1]).toBe("2 weeks");
	});

	it("resolves a chip click", async () => {
		const user = userEvent.setup();
		const onChange = await open(user);
		await user.click(screen.getByText("yesterday"));
		expect(onChange).toHaveBeenCalledWith(expect.any(Object), "yesterday");
	});

	it("shows an error and does not emit for an unparseable entry", async () => {
		const user = userEvent.setup();
		const onChange = await open(user);
		await user.type(screen.getByPlaceholderText(/10d, 2 weeks/i), "garbage{Enter}");
		expect(onChange).not.toHaveBeenCalled();
		expect(screen.getByText(/Try "10d"/)).toBeInTheDocument();
	});
	it("draws its trigger as a facet trigger: 13px, secondary ink, no leading icon", () => {
		render(<QuickRangeFilter label="Last 12 months" value={presetRange("7d")} onChange={vi.fn()} />);
		const trigger = screen.getByRole("button", { name: /last 12 months/i });
		expect(trigger).toHaveAttribute("data-range-trigger");
		expect(trigger.className).toContain("text-ui-md");
		expect(trigger.className).toContain("text-text-secondary");
		// Only the chevron: the clock that made it wider than the facets is gone.
		expect(trigger.querySelectorAll("svg")).toHaveLength(1);
	});

	// 2026-12-31 Activity design, Δ1: ONE range control. "Custom range…" ends the preset list and
	// turns the same popover into the precise picker, so no calendar button sits beside it.
	it("offers an unbounded first entry that reports itself and closes the popover", async () => {
		const user = userEvent.setup();
		const onSelect = vi.fn();
		const onChange = vi.fn();
		render(
			<QuickRangeFilter
				label="Last 7 days"
				value={presetRange("7d")}
				onChange={onChange}
				unbounded={{ label: "All time", onSelect }}
			/>,
		);
		await user.click(screen.getByRole("button", { name: /last 7 days/i }));
		expect(screen.getByRole("button", { name: "All time" })).toHaveAttribute("aria-pressed", "false");
		await user.click(screen.getByRole("button", { name: "All time" }));
		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onChange).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole("button", { name: "All time" })).not.toBeInTheDocument());
	});

	describe("custom range", () => {
		/** Renders the filter with a custom entry and opens it. */
		async function openCustom(user: ReturnType<typeof userEvent.setup>, active = false) {
			const onChange = vi.fn();
			const onApply = vi.fn();
			render(
				<QuickRangeFilter
					label={active ? "1 Jun – 10 Jun" : "Last 7 days"}
					value={presetRange("7d")}
					onChange={onChange}
					custom={{ label: "Custom range…", active, onApply, panel: DateRangePanel, labels: { back: "Presets", start: "From" } }}
				/>,
			);
			await user.click(screen.getByRole("button", { name: active ? /1 Jun/ : /last 7 days/i }));
			return { onChange, onApply };
		}

		it("ends the preset list, marked when it is the current choice", async () => {
			const user = userEvent.setup();
			await openCustom(user, true);
			expect(screen.getByRole("button", { name: "Custom range…" })).toHaveAttribute("aria-pressed", "true");
			expect(screen.getByRole("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "false");
		});

		it("opens the precise picker in place and applies its window", async () => {
			const user = userEvent.setup();
			const { onChange, onApply } = await openCustom(user);
			await user.click(screen.getByRole("button", { name: "Custom range…" }));

			// The presets give way to the calendar and the date inputs, in the caller's words.
			expect(screen.queryByText("Last 14 days")).not.toBeInTheDocument();
			expect(screen.getByRole("grid")).toBeInTheDocument();
			expect(screen.getByText("From")).toBeInTheDocument();

			const dates = document.querySelectorAll<HTMLInputElement>('input[data-field="day"]');
			fireEvent.change(dates[0], { target: { value: "2026-06-01" } });
			fireEvent.change(dates[1], { target: { value: "2026-06-10" } });
			await user.click(screen.getByRole("button", { name: /apply/i }));

			expect(onChange).not.toHaveBeenCalled();
			expect(onApply).toHaveBeenCalledTimes(1);
			const [range] = onApply.mock.calls[0];
			const tz = localTimeZone();
			expect(formatInZone(range.from, tz, "yyyy-MM-dd")).toBe("2026-06-01");
			expect(formatInZone(range.to, tz, "yyyy-MM-dd")).toBe("2026-06-10");
			// Applied, the popover closes.
			await waitFor(() => expect(screen.queryByRole("grid")).not.toBeInTheDocument());
		});

		it("goes back to the presets, and every opening starts on them", async () => {
			const user = userEvent.setup();
			await openCustom(user);
			await user.click(screen.getByRole("button", { name: "Custom range…" }));
			await user.click(screen.getByRole("button", { name: "Presets" }));
			expect(screen.getByText("Last 14 days")).toBeInTheDocument();

			await user.click(screen.getByRole("button", { name: "Custom range…" }));
			await user.keyboard("{Escape}");
			await user.click(screen.getByRole("button", { name: /last 7 days/i }));
			expect(screen.getByText("Last 14 days")).toBeInTheDocument();
		});
	});
});
