// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's one hydration-safe relative time (#10220). Each shape is rendered on the "server",
// the clock is moved across a date-fns boundary ("less than a minute ago" → "1 minute ago"), the
// HTML is hydrated, and the test asserts React reported nothing and the relative text then arrived.

import { act, type ReactElement } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelativeTime, useRelativeTime } from "@/components/time/relative-time";

/** When the server renders. */
const SERVER_NOW = new Date("2026-12-27T08:00:00.000Z");
/** Twenty seconds before the server render: "less than a minute ago" then, "1 minute ago" 40s later. */
const AT = new Date(SERVER_NOW.getTime() - 20_000).toISOString();

/** A sentence with the time inside it. */
function Sentence() {
	const rel = useRelativeTime();
	return <p data-testid="sentence">Requested {rel(AT)} by Dana</p>;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(SERVER_NOW);
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
	vi.useRealTimers();
});

/** Server-renders `node`, moves the clock 40s, hydrates, and returns the hydrated container. */
async function hydrateAcrossBoundary(node: ReactElement): Promise<{ target: HTMLDivElement; recoverable: unknown[]; serverHtml: string }> {
	const serverHtml = renderToString(node);
	vi.setSystemTime(new Date(SERVER_NOW.getTime() + 40_000));
	container = document.createElement("div");
	container.innerHTML = serverHtml;
	document.body.appendChild(container);
	const recoverable: unknown[] = [];
	const target = container;
	await act(async () => {
		root = hydrateRoot(target, node, { onRecoverableError: (error) => recoverable.push(error) });
	});
	return { target, recoverable, serverHtml };
}

describe("RelativeTime (a time on its own)", () => {
	it("prints nothing on the server, inside a slot the sizer holds open, then the relative time", async () => {
		const { target, recoverable, serverHtml } = await hydrateAcrossBoundary(<RelativeTime at={AT} />);
		// On the server only the invisible sizer carries text; the visible cell is empty.
		const server = document.createElement("div");
		server.innerHTML = serverHtml;
		expect(server.querySelector("time")?.lastElementChild?.textContent).toBe("");
		expect(recoverable).toEqual([]);
		const time = target.querySelector(`time[datetime="${AT}"]`);
		// The sizer ("less than a minute ago", aria-hidden) and the text share one cell.
		expect(time?.lastElementChild?.textContent).toBe("1 minute ago");
	});

	it("an unreadable instant is the em dash, not a thrown RangeError", () => {
		const server = document.createElement("div");
		server.innerHTML = renderToString(<RelativeTime at="infinity" />);
		expect(server.textContent).toBe("—");
	});
});

describe("useRelativeTime (a time inside a sentence)", () => {
	it("says the UTC date on the server, so the sentence has no hole and both renders agree; then how long ago", async () => {
		const { target, recoverable, serverHtml } = await hydrateAcrossBoundary(<Sentence />);
		const server = document.createElement("div");
		server.innerHTML = serverHtml;
		expect(server.textContent).toBe("Requested 27 Dec 2026 by Dana");
		expect(recoverable).toEqual([]);
		expect(target.querySelector('[data-testid="sentence"]')?.textContent).toBe("Requested 1 minute ago by Dana");
	});
});
