// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the shortcut list (?keys=1). It opens only from its URL key, names only the keys the
// reader can use, and closing it removes `keys` and nothing else.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeysDialog } from "@/components/alerts/keys-dialog";

const h = vi.hoisted(() => ({
	params: new URLSearchParams(),
	push: vi.fn(),
	replace: vi.fn(),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: h.push, replace: h.replace }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

/** Renders the dialog with `query` as the page's URL. */
function renderAt(query: string, canRespond = true) {
	h.params = new URLSearchParams(query);
	return render(<KeysDialog canRespond={canRespond} />);
}

beforeEach(() => {
	h.push.mockReset();
	h.replace.mockReset();
});

describe("keys dialog", () => {
	it("is closed without its URL key", () => {
		renderAt("alert=1");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("lists the keys and says they work only on the focused list", async () => {
		renderAt("keys=1");
		expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
		expect(screen.getByText("Acknowledge")).toBeInTheDocument();
		expect(screen.getByText(/only while a row of the list has focus/)).toBeInTheDocument();
	});

	it("leaves out the keys a read-only member cannot use", async () => {
		renderAt("keys=1", false);
		expect(await screen.findByText("Next alert")).toBeInTheDocument();
		expect(screen.queryByText("Acknowledge")).toBeNull();
		expect(screen.queryByText("Resolve")).toBeNull();
	});

	// Both the corner button and the footer's are named Close, and both run the same close.
	it("each Close removes only `keys` from the URL", async () => {
		renderAt("search=db&keys=1");
		const closes = await screen.findAllByRole("button", { name: "Close" });
		expect(closes.length).toBeGreaterThan(0);
		for (const close of closes) await userEvent.click(close);
		expect(h.replace).toHaveBeenCalledWith("/acme/~/alerts?search=db", { scroll: false });
	});
});
