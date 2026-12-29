// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connections table must hydrate the server's HTML for a connection added seconds ago.
//
// The Added cell once said how long ago a connection was added. Read during the server render, a
// connection added 20 seconds before the request read "just now"; by the time the browser hydrated
// it could read "1 min ago", the texts disagreed, and React reported #418 and threw the page's
// server HTML away. The release gate's org sweep caught exactly that on /connectors, whose e2e
// connections are created seconds before the sweep visits it.
//
// The cell now says who added the connection and on which DAY (connectors redesign A: "You · 21
// Dec"), pinned to the display zone — UTC until hydration — so the server text and the first client
// text are the same string. The test renders on the "server", moves the clock on, hydrates, and
// asserts React reported nothing.
//
// Mutation check: going back to a relative time read during the render makes the server HTML say
// "just now" and fails the first test.

import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRow } from "@/components/connectors/connections";
import { ConnectionsTable, type RowActions } from "@/components/connectors/connections-table";

/** When the server renders the page. */
const SERVER_NOW = new Date("2026-12-27T08:00:00.000Z");

/** A cloud account the viewer connected 20 seconds before the server render. */
const ROW: ConnectionRow = {
	id: "cloud:acct-1",
	kind: "clouds",
	slug: "aws",
	manageKey: "aws",
	accountId: "acct-1",
	title: "Amazon Web Services",
	name: "e2e-sweep",
	identifier: "123456789012",
	personalLink: false,
	added: { by: { self: true, name: null }, at: new Date(SERVER_NOW.getTime() - 20_000).toISOString() },
	state: "ok",
	iconUrl: null,
	agentMark: null,
	agentIcon: null,
};

/** No row action is exercised here. */
const ACTIONS = (): RowActions => ({ onManage: vi.fn() });

/** The table as the connectors page renders it for `ROW`. */
function table() {
	return <ConnectionsTable rows={[ROW]} actions={ACTIONS} pendingIds={new Set()} />;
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

describe("the connections table's Added cell (#418 on /connectors)", () => {
	it("the server render says who added the connection and on which day, never how long ago", () => {
		const server = document.createElement("div");
		server.innerHTML = renderToString(table());
		const time = server.querySelector(`time[datetime="${ROW.added.at}"]`);
		expect(time?.textContent).toBe("You · 27 Dec");
	});

	it("hydrates without a mismatch when the clock moves on, and keeps the day", async () => {
		const serverHtml = renderToString(table());
		// 40 seconds later the row is a minute old: a relative time would now read differently.
		vi.setSystemTime(new Date(SERVER_NOW.getTime() + 40_000));

		container = document.createElement("div");
		container.innerHTML = serverHtml;
		document.body.appendChild(container);
		const recoverable: unknown[] = [];
		const target = container;
		await act(async () => {
			root = hydrateRoot(target, table(), { onRecoverableError: (error) => recoverable.push(error) });
		});

		expect(recoverable).toEqual([]);
		const time = target.querySelector(`time[datetime="${ROW.added.at}"]`);
		expect(time?.textContent).toBe("You · 27 Dec");
	});
});
