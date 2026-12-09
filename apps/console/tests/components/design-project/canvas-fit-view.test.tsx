// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Fit view" on a board that draws nothing is a click that visibly does nothing — the R8 audit
// filed it inert on `[project]/architecture`, whose seeded board holds only the project, cluster
// and network nodes the canvas never draws (#4996). Every entry point now reads React Flow's DRAWN
// node count and, at zero, renders disabled and DESCRIBED by the reason — a button through
// DisabledReason (tooltip on hover and focus), a menu or palette row as visible text in the row.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasCommandPalette } from "@/components/design-project/canvas/canvas-command-palette";
import { CanvasControls } from "@/components/design-project/canvas/canvas-controls";
import { CanvasMoreMenu } from "@/components/design-project/canvas/canvas-more-menu";
import { EN_MESSAGES } from "@/i18n/messages";
import { board } from "@/lib/canvas/store/board";


/** Why every "Fit view" entry point is off on an empty board, in English. */
const NOTHING_TO_FIT = EN_MESSAGES.design.reasons.nothingToFit;

const flow = vi.hoisted(() => ({ drawn: 0, fitView: vi.fn() }));

vi.mock("@xyflow/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@xyflow/react")>();
	return {
		...actual,
		useReactFlow: () => ({ fitView: flow.fitView, zoomIn: vi.fn(), zoomOut: vi.fn(), zoomTo: vi.fn() }),
		// The selectors are the product's own; only the lookup and the viewport they read are the
		// test's (the zoom controls print the zoom level, the third member of `transform`).
		useStore: <T,>(
			selector: (s: { nodeLookup: Map<string, unknown>; transform: [number, number, number] }) => T,
		): T =>
			selector({
				nodeLookup: new Map(Array.from({ length: flow.drawn }, (_, i) => [`n${i}`, {}])),
				transform: [0, 0, 1],
			}),
	};
});

beforeEach(() => {
	board.reset();
	flow.fitView.mockClear();
});

describe("Fit view on an empty board", () => {
	it("the controls bar disables it and says why", () => {
		flow.drawn = 0;
		render(<CanvasControls />);
		const fit = screen.getByRole("button", { name: "Fit view" });
		expect(fit).toBeDisabled();
		expect(fit).toHaveAccessibleDescription(NOTHING_TO_FIT);
		expect(fit).not.toHaveAttribute("title");
	});

	it("the controls bar keeps it live once the board draws a node", async () => {
		flow.drawn = 1;
		const user = userEvent.setup();
		render(<CanvasControls />);
		const fit = screen.getByRole("button", { name: "Fit view" });
		expect(fit).toBeEnabled();
		expect(fit).toHaveAttribute("title", "Fit view");
		await user.click(fit);
		expect(flow.fitView).toHaveBeenCalledTimes(1);
	});

	it("the ⋯ menu disables its entry with the reason", async () => {
		flow.drawn = 0;
		const user = userEvent.setup();
		render(<CanvasMoreMenu iacGoverned={false} onShowShortcuts={vi.fn()} />);
		await user.click(screen.getByRole("button", { name: "More" }));
		const item = await screen.findByRole("menuitem", { name: /fit view/i });
		expect(item).toHaveAttribute("aria-disabled", "true");
		expect(item).toHaveAccessibleDescription(NOTHING_TO_FIT);
		expect(item).toHaveTextContent(NOTHING_TO_FIT);
	});

	it("the ⌘K palette disables its entry with the reason", () => {
		render(
			<CanvasCommandPalette
				open
				onOpenChange={vi.fn()}
				onFitView={flow.fitView}
				fitViewDisabled
				onAskAi={vi.fn()}
				onArrange={vi.fn()}
			/>,
		);
		const item = screen.getByText("Fit view").closest('[data-slot="command-item"]');
		expect(item).toHaveAttribute("aria-disabled", "true");
		expect(item).toHaveAccessibleDescription(NOTHING_TO_FIT);
		expect(item).toHaveTextContent(NOTHING_TO_FIT);
	});
});
