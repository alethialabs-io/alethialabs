// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A radio card that cannot be chosen (`unavailable`): it says why, a click does nothing, the arrow
// keys step over it, and a stored value that is such a card still reads as selected.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RadioCardGroup } from "@/components/design-project/canvas/inspector/radio-card-group";

const OPTIONS = [
	{ value: "deployment", label: "Deployment", description: "Long-running." },
	{ value: "job", label: "Job", description: "Runs once.", unavailable: "Job workloads are not deployed yet." },
	{ value: "cronjob", label: "CronJob", description: "On a schedule." },
];

describe("RadioCardGroup — an unavailable card", () => {
	it("shows the reason in place of the description and ignores a click", () => {
		const onChange = vi.fn();
		render(<RadioCardGroup value="deployment" onChange={onChange} options={OPTIONS} ariaLabel="Type" />);
		const job = screen.getByRole("radio", { name: /Job workloads are not deployed yet/ });
		expect(job).toHaveAttribute("aria-disabled", "true");
		expect(screen.queryByText("Runs once.")).not.toBeInTheDocument();
		fireEvent.click(job);
		expect(onChange).not.toHaveBeenCalled();
	});

	it("is stepped over by the arrow keys", () => {
		const onChange = vi.fn();
		render(<RadioCardGroup value="deployment" onChange={onChange} options={OPTIONS} ariaLabel="Type" />);
		fireEvent.keyDown(screen.getByRole("radio", { name: /Deployment/ }), { key: "ArrowDown" });
		expect(onChange).toHaveBeenCalledWith("cronjob");
	});

	it("still reads as selected when the stored value is that card", () => {
		render(<RadioCardGroup value="job" onChange={vi.fn()} options={OPTIONS} ariaLabel="Type" />);
		expect(screen.getByRole("radio", { name: /Job workloads/ })).toHaveAttribute("aria-checked", "true");
	});
});
