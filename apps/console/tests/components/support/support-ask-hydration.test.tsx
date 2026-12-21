// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ~/support/ask must not draw controls it is about to take away (R8, release gate run 50805306597).
//
// The conversation a signed-in viewer had is kept in the tab (G-10), and only the browser can read
// it. The page used to server-render the EMPTY conversation — three live suggestion chips — and swap
// it for the kept transcript once it hydrated. For that moment the page offered buttons that were
// gone a beat later: a click on one landed on nothing, and R8 resolved a chip by name, then timed out
// reading it because the hydrated page had removed it. A page that has not read its state yet is
// pending, and says so: the server render (and the hydrating render) is the skeleton, `aria-busy`,
// with nothing to press. Without a viewer nothing is kept, so the empty conversation IS the page.
//
// What fails without the fix: deleting the `!hydrated && address !== null` branch in
// `support-ask-chat.tsx` makes the server HTML of the first test the empty conversation — the three
// chips as `<button>`s and no `aria-busy` root — so both of its assertions fail. (Reasoned from the
// code, not run: this lane had no local install; CI runs it.)

import type { UIMessage } from "ai";
import type { ReactNode } from "react";
import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The chat stack is not under test: what matters is whether the conversation or its pending state is
// drawn, and with which messages. The stand-in draws the suggestions as the real empty state does.
vi.mock("@/components/agent/use-agent-chat", () => ({
	useAgentChat: ({ initialMessages }: { initialMessages: UIMessage[] }) => ({
		messages: initialMessages,
		sendMessage: vi.fn(),
		status: "ready",
		error: undefined,
		regenerate: vi.fn(),
		stop: vi.fn(),
		addToolResult: vi.fn(),
	}),
}));
vi.mock("@/components/agent/agent-chat", () => ({
	AgentChat: ({ messages, suggestions, composerLeft }: { messages: UIMessage[]; suggestions: string[]; composerLeft: ReactNode }) => (
		<div data-testid="chat" data-messages={messages.length}>
			{messages.length === 0 ? suggestions.map((s) => <button key={s} type="button">{s}</button>) : null}
			{composerLeft}
		</div>
	),
}));

import { askTranscriptAddress, clearAskTranscript, writeAskTranscript } from "@/components/support/ask/ask-transcript";
import { SupportAskChat } from "@/components/support/ask/support-ask-chat";

/** One kept user message, as the chat stores it. */
const KEPT: UIMessage[] = [{ id: "m-1", role: "user", parts: [{ type: "text", text: "How do I connect an AWS account?" }] }];

describe("~/support/ask: nothing to press until the kept conversation is read", () => {
	let container: HTMLDivElement;
	let root: Root | null = null;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
	});
	afterEach(() => {
		act(() => root?.unmount());
		root = null;
		container.remove();
		clearAskTranscript(askTranscriptAddress("u-1", "acme"));
	});

	it("server-renders the pending skeleton, not the empty conversation, for a signed-in viewer", () => {
		const html = renderToString(<SupportAskChat orgSlug="acme" viewerId="u-1" />);
		expect(html).toContain('aria-busy="true"');
		expect(html).not.toContain("<button");
	});

	it("server-renders the empty conversation when there is no viewer, because nothing is kept", () => {
		const html = renderToString(<SupportAskChat orgSlug="acme" viewerId={null} />);
		expect(html).not.toContain('aria-busy="true"');
		expect(html).toContain("<button");
	});

	it("hydrates the skeleton without a mismatch, then draws the kept conversation and no chips", async () => {
		container.innerHTML = renderToString(<SupportAskChat orgSlug="acme" viewerId="u-1" />);
		writeAskTranscript(askTranscriptAddress("u-1", "acme"), KEPT, Date.now());
		const recoverable: unknown[] = [];
		await act(async () => {
			root = hydrateRoot(container, <SupportAskChat orgSlug="acme" viewerId="u-1" />, {
				onRecoverableError: (err) => recoverable.push(err),
			});
		});
		expect(recoverable).toEqual([]);
		expect(container.querySelector('[aria-busy="true"]')).toBeNull();
		expect(container.querySelector('[data-testid="chat"]')?.getAttribute("data-messages")).toBe("1");
		expect(container.textContent).not.toContain("Try one of these");
	});
});
