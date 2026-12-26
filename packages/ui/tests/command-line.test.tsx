// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// CommandLine: the command is the text a reader copies — the `$` prompt is shown but never part of
// it — and the copy button copies the whole command, even when the line truncates it.

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandLine } from "../src/command-line";

afterEach(() => {
	Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true, writable: true });
});

describe("CommandLine", () => {
	it("shows the command in code, with a prompt hidden from assistive tech and from selection", () => {
		const { container } = render(<CommandLine command="alethia project create" />);
		expect(screen.getByText("alethia project create").tagName).toBe("CODE");
		const prompt = screen.getByText("$");
		expect(prompt).toHaveAttribute("aria-hidden");
		expect(prompt.className).toContain("select-none");
		expect(container.querySelector('[data-slot="command-line"]')?.className).toContain("h-8");
	});

	it("wraps instead of truncating when asked", () => {
		render(<CommandLine command="alethia project deploy --project shop --latest-plan" wrap />);
		const code = screen.getByText("alethia project deploy --project shop --latest-plan");
		expect(code.className).toContain("whitespace-normal");
		expect(code.className).not.toContain("truncate");
	});

	it("copies the command without its prompt", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true, writable: true });
		render(<CommandLine command="alethia connector aws" />);
		fireEvent.click(screen.getByRole("button"));
		await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("alethia connector aws"));
	});
});
