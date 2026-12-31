// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RTL test for the Collapsible primitive: its trigger opens and shuts it, and the content is in
// the document only while it is open.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../src/collapsible";

describe("Collapsible", () => {
	it("opens and shuts from its trigger", async () => {
		const user = userEvent.setup();
		render(
			<Collapsible>
				<CollapsibleTrigger>More</CollapsibleTrigger>
				<CollapsibleContent>Hidden detail</CollapsibleContent>
			</Collapsible>,
		);
		expect(screen.queryByText("Hidden detail")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "More" }));
		expect(screen.getByText("Hidden detail")).toBeVisible();
		expect(screen.getByRole("button", { name: "More" })).toHaveAttribute("aria-expanded", "true");
		await user.click(screen.getByRole("button", { name: "More" }));
		expect(screen.getByRole("button", { name: "More" })).toHaveAttribute("aria-expanded", "false");
	});
});
