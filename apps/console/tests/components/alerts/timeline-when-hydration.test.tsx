// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The alerts page's clock times — a snooze's end on its row ("Snoozed until …"), the detail's
// timeline, a destination's "failing since" — must hydrate the server's HTML.
//
// The fidelity re-audit of 2026-12-29 found the snoozed row printed in the SERVER's zone and then
// in the browser's (18:10, then 19:10 after load), with React logging a hydration error on every
// load, and with the year printed ("29 Dec 2026, 19:10"). `useTimelineWhen` now formats in UTC until
// hydration and in the reader's zone after, and leaves the year out within the current one.
//
// Mutation check: formatting in the runtime's zone during the first render, or printing the year
// within it, fails the first test.

import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTimelineWhen } from "@/components/alerts/alerts-labels";

/** When the server renders the page. */
const SERVER_NOW = new Date("2026-12-29T08:00:00.000Z");

/** A snooze ending later today. */
const UNTIL = "2026-12-29T18:10:00.000Z";

/** Prints one instant the way an alert row does. */
function Probe({ at }: { at: string }) {
	const when = useTimelineWhen();
	return <span data-slot="when">{when(at)}</span>;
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

describe("an alert's clock time before and after hydration", () => {
	it("the server render is in UTC and leaves out the current year", () => {
		const server = document.createElement("div");
		server.innerHTML = renderToString(<Probe at={UNTIL} />);
		expect(server.querySelector('[data-slot="when"]')?.textContent).toBe("29 Dec, 18:10");
	});

	it("prints the year only for an instant in another one", () => {
		const server = document.createElement("div");
		server.innerHTML = renderToString(<Probe at="2025-11-02T09:30:00.000Z" />);
		expect(server.querySelector('[data-slot="when"]')?.textContent).toContain("2025");
	});

	it("hydrates without a mismatch, then reads today's time as a clock", async () => {
		const serverHtml = renderToString(<Probe at={UNTIL} />);
		container = document.createElement("div");
		container.innerHTML = serverHtml;
		document.body.appendChild(container);
		const recoverable: unknown[] = [];
		const target = container;
		await act(async () => {
			root = hydrateRoot(target, <Probe at={UNTIL} />, { onRecoverableError: (error) => recoverable.push(error) });
		});

		expect(recoverable).toEqual([]);
		// After hydration: a clock time, in the reader's zone, with no date.
		expect(target.querySelector('[data-slot="when"]')?.textContent).toMatch(/^\d{2}:\d{2}$/);
	});
});
