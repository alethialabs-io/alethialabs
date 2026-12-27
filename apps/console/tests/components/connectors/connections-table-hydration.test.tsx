// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connections table must hydrate the server's HTML for a connection added seconds ago.
//
// The Added cell says how long ago a connection was added. Read during the server render, a
// connection added 20 seconds before the request reads "less than a minute ago"; by the time the
// browser hydrates it can read "1 minute ago", the texts disagree, and React reports #418 and throws
// the page's server HTML away. The release gate's org sweep caught exactly that on /connectors,
// whose e2e connections are created seconds before the sweep visits it.
//
// So the server render carries who added the connection and NO relative time, and the time arrives
// in the commit after hydration. The test renders on the "server", moves the clock across the
// boundary, hydrates, and asserts React reported nothing.
//
// Mutation check (done when this was written): reading `formatRelative` during the render again (no
// `useHydrated` gate) fails both tests — the server HTML carries "less than a minute ago", and
// hydration reports "Hydration failed because the server rendered text didn't match the client".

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
	it("the server render says who added the connection and carries no relative time", () => {
		const server = document.createElement("div");
		server.innerHTML = renderToString(table());
		// The visible text is the <time>; the invisible sizer beside it (aria-hidden) only holds the width.
		const time = server.querySelector(`time[datetime="${ROW.added.at}"]`);
		expect(time?.textContent).toBe("You");
	});

	it("hydrates without a mismatch when the clock crosses a boundary, then says how long ago", async () => {
		const serverHtml = renderToString(table());
		// 40 seconds later the row is a minute old: "less than a minute ago" would now read "1 minute ago".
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
		expect(time?.textContent).toBe("You · 1 minute ago");
	});
});
