// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ⌘Z undoes the newest Undo toast (#10094, SPEC §6 a11y 6), and only while one is on screen: with no
// Undo toast the chord is left for whatever else answers it.

import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ available: false, undoLatest: vi.fn(() => true) }));

vi.mock("@repo/ui/notify", () => ({
	useUndoAvailable: () => state.available,
	notify: { undoLatest: state.undoLatest },
}));

import { ToastUndoShortcut } from "@/components/feedback/toast-undo-shortcut";
import { SHORTCUT_TOAST_UNDO, getShortcut } from "@/lib/shortcuts/registry";

afterEach(() => {
	state.available = false;
	state.undoLatest.mockClear();
});

/** Presses ⌘Z on the page body. */
function pressUndo() {
	act(() => {
		fireEvent.keyDown(document.body, { key: "z", code: "KeyZ", metaKey: true });
	});
}

describe("ToastUndoShortcut", () => {
	it("is a global ⌘Z row in the registry", () => {
		const row = getShortcut(SHORTCUT_TOAST_UNDO);
		expect(row.scope).toBe("global");
		expect(row.chord).toMatchObject({ key: "z", mod: true, shift: false });
		expect(row.allowInInput).toBeUndefined();
	});

	it("does nothing while no Undo toast is on screen", () => {
		render(<ToastUndoShortcut />);
		pressUndo();
		expect(state.undoLatest).not.toHaveBeenCalled();
	});

	it("runs the newest Undo while one is on screen", () => {
		state.available = true;
		render(<ToastUndoShortcut />);
		pressUndo();
		expect(state.undoLatest).toHaveBeenCalledTimes(1);
	});
});
