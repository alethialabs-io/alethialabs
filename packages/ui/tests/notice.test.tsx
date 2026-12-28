// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `Notice` (#10094, SPEC §6): a persistent region message. It is a status unless a problem was just
// raised by an action, so a notice that renders on page load is never announced assertively.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Notice } from "../src/notice";

describe("Notice", () => {
	it("is a status by default, even for a problem shown on load", () => {
		const { rerender } = render(<Notice>{"Couldn't refresh. Showing data from 14:02."}</Notice>);
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't refresh.");
		rerender(<Notice tone="problem">{"Couldn't refresh. Showing data from 14:02."}</Notice>);
		expect(screen.getByRole("status")).toHaveAttribute("data-tone", "problem");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("is an alert only for a problem an action raised", () => {
		render(
			<Notice tone="problem" raised>
				{"Couldn't delete the role."}
			</Notice>,
		);
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't delete the role.");
	});

	it("carries one action, a reference line and an optional dismiss", () => {
		const retry = vi.fn();
		const dismiss = vi.fn();
		render(
			<Notice tone="problem" reference="R-7F3K9Q" action={{ label: "Retry", onSelect: retry }} onDismiss={dismiss}>
				{"Couldn't save. The problem is on Alethia's side. Try again."}
			</Notice>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(retry).toHaveBeenCalledTimes(1);
		expect(dismiss).toHaveBeenCalledTimes(1);
		expect(screen.getByText(/R-7F3K9Q/)).toHaveAttribute("data-slot", "notice-reference");
	});

	it("cannot be dismissed when no onDismiss is given (a condition that holds)", () => {
		render(<Notice tone="condition">You can view connectors but not change them. Ask an owner.</Notice>);
		expect(screen.queryByRole("button")).toBeNull();
	});
});
