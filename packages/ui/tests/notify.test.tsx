// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `notify` (#10094, SPEC §5.4 and §6): the one toast API. These pin what the module decides so no
// caller can: one toast per subject, the countdown that pauses, the role per kind, one action, the
// words from the provider, Esc closing only the toast, and the hand-off across a hard navigation.

import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	AFTER_NAVIGATION_KEY,
	DONE_MS,
	type NotifyMessage,
	NotifyToast,
	UNDO_MS,
	notify,
	setStackHidden,
	useCountdown,
} from "../src/notify";
import { Toaster } from "../src/sonner";
import { ENGLISH_UI_WORDS, type UiWords, UiWordsProvider } from "../src/ui-words";

const BULGARIAN: UiWords = {
	...ENGLISH_UI_WORDS,
	undo: "Отменете",
	retry: "Опитайте отново",
	messages: "Съобщения",
	close: "Затворете",
};

beforeEach(() => {
	// jsdom has no matchMedia; sonner reads it for the system theme.
	vi.stubGlobal("matchMedia", (query: string): MediaQueryList => {
		const list = new EventTarget();
		return Object.assign(list, {
			matches: false,
			media: query,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
		});
	});
	window.sessionStorage.clear();
	// The Alt+T hint is its own test; every other test starts after it has been shown.
	window.sessionStorage.setItem("alethia.notify.hinted", "1");
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	setStackHidden(false);
	act(() => {
		toast.dismiss();
	});
});

/** A message with the given overrides. */
function message(over: Partial<NotifyMessage> = {}): NotifyMessage {
	return { kind: "done", say: "maya@acme.dev invited", subject: "invite:maya", ...over };
}

describe("useCountdown", () => {
	it("elapses after the unpaused time and keeps what was spent across a pause", () => {
		vi.useFakeTimers();
		const fire = vi.fn();
		const { rerender } = renderHook(({ paused }) => useCountdown(1000, paused, fire), {
			initialProps: { paused: false },
		});
		act(() => vi.advanceTimersByTime(600));
		rerender({ paused: true });
		act(() => vi.advanceTimersByTime(5000));
		expect(fire).not.toHaveBeenCalled();
		rerender({ paused: false });
		act(() => vi.advanceTimersByTime(399));
		expect(fire).not.toHaveBeenCalled();
		act(() => vi.advanceTimersByTime(2));
		expect(fire).toHaveBeenCalledTimes(1);
	});

	it("never elapses with no lifetime (a problem stays until dismissed)", () => {
		vi.useFakeTimers();
		const fire = vi.fn();
		renderHook(() => useCountdown(null, false, fire));
		act(() => vi.advanceTimersByTime(60_000));
		expect(fire).not.toHaveBeenCalled();
	});
});

describe("NotifyToast", () => {
	it("is a status for a success and an alert for a problem; it never takes focus", () => {
		const { rerender } = render(<NotifyToast message={message()} onDismiss={() => {}} />);
		expect(screen.getByRole("status")).toHaveTextContent("maya@acme.dev invited");
		expect(document.activeElement).toBe(document.body);
		rerender(<NotifyToast message={message({ kind: "problem", say: "Couldn't invite maya@acme.dev." })} onDismiss={() => {}} />);
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't invite maya@acme.dev.");
	});

	it("dismisses a success after DONE_MS and an undo after UNDO_MS, and keeps a problem", () => {
		vi.useFakeTimers();
		const done = vi.fn();
		const undo = vi.fn();
		const problem = vi.fn();
		render(
			<>
				<NotifyToast message={message()} onDismiss={done} />
				<NotifyToast message={message({ kind: "undoable", subject: "u", undo: () => {} })} onDismiss={undo} />
				<NotifyToast message={message({ kind: "problem", subject: "p" })} onDismiss={problem} />
			</>,
		);
		act(() => vi.advanceTimersByTime(DONE_MS));
		expect(done).toHaveBeenCalledTimes(1);
		expect(undo).not.toHaveBeenCalled();
		act(() => vi.advanceTimersByTime(UNDO_MS - DONE_MS));
		expect(undo).toHaveBeenCalledTimes(1);
		act(() => vi.advanceTimersByTime(10 * 60_000));
		expect(problem).not.toHaveBeenCalled();
	});

	it("waits while the bell hides the stack", () => {
		vi.useFakeTimers();
		const done = vi.fn();
		render(<NotifyToast message={message()} onDismiss={done} />);
		act(() => setStackHidden(true));
		act(() => vi.advanceTimersByTime(DONE_MS * 3));
		expect(done).not.toHaveBeenCalled();
		act(() => setStackHidden(false));
		act(() => vi.advanceTimersByTime(DONE_MS));
		expect(done).toHaveBeenCalledTimes(1);
	});

	it("carries one action: Retry wins over Check, and its reference sits on its own line", () => {
		const retry = vi.fn();
		const check = vi.fn();
		render(
			<NotifyToast
				message={message({ kind: "problem", retry, check, reference: "R-7F3K9Q" })}
				onDismiss={() => {}}
			/>,
		);
		const buttons = screen.getAllByRole("button");
		// The action and the close button, nothing else.
		expect(buttons).toHaveLength(2);
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(retry).toHaveBeenCalledTimes(1);
		expect(check).not.toHaveBeenCalled();
		expect(screen.getByText(/R-7F3K9Q/)).toHaveAttribute("data-slot", "notify-reference");
	});

	it("runs the server reversal on Undo", async () => {
		const undo = vi.fn(() => Promise.resolve({ ok: true }));
		render(<NotifyToast message={message({ kind: "undoable", undo })} onDismiss={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() => expect(undo).toHaveBeenCalledTimes(1));
	});

	it("renders a View link for an href", () => {
		render(<NotifyToast message={message({ view: { href: "/acme/~/jobs/1" } })} onDismiss={() => {}} />);
		expect(screen.getByRole("link", { name: "View" })).toHaveAttribute("href", "/acme/~/jobs/1");
	});

	it("speaks the provider's language", () => {
		render(
			<UiWordsProvider words={BULGARIAN}>
				<NotifyToast message={message({ kind: "undoable", undo: () => {} })} onDismiss={() => {}} />
			</UiWordsProvider>,
		);
		expect(screen.getByRole("button", { name: "Отменете" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Затворете" })).toBeTruthy();
	});

	it("closes on Esc without letting the key reach what is behind it", () => {
		const dismiss = vi.fn();
		const behind = vi.fn();
		render(
			<div onKeyDown={behind}>
				<NotifyToast message={message()} onDismiss={dismiss} />
			</div>,
		);
		fireEvent.keyDown(screen.getByRole("status"), { key: "Escape" });
		expect(dismiss).toHaveBeenCalledTimes(1);
		expect(behind).not.toHaveBeenCalled();
	});

	it("shows the Alt+T hint in the first toast of a session only", () => {
		window.sessionStorage.clear();
		const { unmount } = render(<NotifyToast message={message()} onDismiss={() => {}} />);
		expect(screen.getByText(ENGLISH_UI_WORDS.messagesHint)).toBeTruthy();
		unmount();
		render(<NotifyToast message={message()} onDismiss={() => {}} />);
		expect(screen.queryByText(ENGLISH_UI_WORDS.messagesHint)).toBeNull();
	});
});

describe("notify through the Toaster", () => {
	it("labels the stack in the interface language", () => {
		render(
			<UiWordsProvider words={BULGARIAN}>
				<Toaster />
			</UiWordsProvider>,
		);
		act(() => notify.done("Покана изпратена", { subject: "a" }));
		expect(screen.getByLabelText(/Съобщения/)).toBeTruthy();
	});

	it("replaces a toast about the same subject instead of stacking a second", async () => {
		render(<Toaster />);
		act(() => notify.problem("Couldn't save the policy.", { subject: "policy:1", retry: () => {} }));
		act(() => notify.problem("Couldn't save the policy. Still failing.", { subject: "policy:1", retry: () => {} }));
		await screen.findByText("Couldn't save the policy. Still failing.");
		expect(screen.getAllByRole("alert")).toHaveLength(1);
	});

	it("replaces a failed Undo with a problem", async () => {
		render(<Toaster />);
		act(() => notify.undoable("Recipient removed", { subject: "r:1", undo: () => Promise.resolve({ ok: false }) }));
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		expect(await screen.findByText(ENGLISH_UI_WORDS.undoFailed)).toBeTruthy();
	});

	it("shows a message left before a hard navigation once, on the next mount", async () => {
		notify.afterNavigation({ kind: "done", say: "Organization deleted", subject: "org:acme" });
		expect(window.sessionStorage.getItem(AFTER_NAVIGATION_KEY)).not.toBeNull();
		render(<Toaster />);
		expect(await screen.findByText("Organization deleted")).toBeTruthy();
		expect(window.sessionStorage.getItem(AFTER_NAVIGATION_KEY)).toBeNull();
	});

	it("ignores a stored queue it cannot read", () => {
		window.sessionStorage.setItem(AFTER_NAVIGATION_KEY, "{not json");
		render(<Toaster />);
		expect(screen.queryByRole("status", { name: /./ })).toBeNull();
		expect(window.sessionStorage.getItem(AFTER_NAVIGATION_KEY)).toBeNull();
	});

	it("hides the stack while the bell is open", () => {
		const { container } = render(<Toaster />);
		act(() => setStackHidden(true));
		expect(container.querySelector('[data-slot="notify-stack"]')).toHaveClass("hidden");
	});

	it("runs the newest Undo on undoLatest and reports when there is none", async () => {
		render(<Toaster />);
		expect(notify.undoLatest()).toBe(false);
		const undo = vi.fn(() => Promise.resolve({ ok: true }));
		act(() => notify.undoable("Node deleted", { subject: "node:1", undo }));
		await screen.findByText("Node deleted");
		let ran = false;
		act(() => {
			ran = notify.undoLatest();
		});
		expect(ran).toBe(true);
		await waitFor(() => expect(undo).toHaveBeenCalledTimes(1));
	});
});
