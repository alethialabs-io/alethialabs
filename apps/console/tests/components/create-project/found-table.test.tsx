// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What Create starts with (CP-20/CP-37): every proposed component with its shape, the line of code it
// was found in and its monthly price on the chosen account; cloud-neutral and unpriced with no
// account; the price cells held while the account is priced.

import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { evidenceLine, type FoundPricing, FoundTable, foundRows } from "@/components/create-project/found-table";
import type { ProposalChange } from "@/lib/proposals/contract";

const API = "https://github.com/acme/checkout";

/** A proposed change with sensible defaults. */
function change(over: Partial<ProposalChange> & Pick<ProposalChange, "key" | "component_type">): ProposalChange {
	return { op: "CREATE", payload: {}, why: [], confidence: 0.9, cost: null, decision: "pending", ...over };
}

const DB = change({
	key: "database:checkout-db",
	component_type: "database",
	payload: { name: "checkout-db", engine: "postgres", engine_version: "16" },
	why: [
		{ repo_url: API, path: "src/db/client.ts", line: 8, signal: "DATABASE_URL", verified: true },
		{ repo_url: API, path: "config/db.yml", signal: "adapter: postgresql", verified: false },
	],
	cost: { monthly: 71, currency: "USD", basis: "live" },
});
const NETWORK = change({
	key: "network",
	component_type: "network",
	payload: {},
	cost: { monthly: 36, currency: "USD", basis: "live" },
});
const SERVICE = change({
	key: "service:api",
	component_type: "service",
	payload: { name: "api" },
	why: [{ repo_url: API, path: "Dockerfile", line: 12, signal: "EXPOSE 8080", verified: true }],
	cost: { monthly: 0, currency: "USD", basis: "live" },
});
const REPO = change({ key: `source_repo:${API}`, component_type: "source_repo", payload: { repo_url: API } });
const REMOVAL = change({ key: "cache:old", component_type: "cache", op: "DELETE", payload: { name: "old" } });

/** Renders the table over `changes` priced as `pricing`. */
function renderTable(changes: ProposalChange[], pricing: FoundPricing) {
	render(<FoundTable rows={foundRows(changes, pricing.state === "unpriced" ? null : "aws")} pricing={pricing} />);
	return screen.getByRole("table", { name: "What Create starts with" });
}

describe("foundRows", () => {
	it("lists what Create starts with: no source repository, no removal", () => {
		const rows = foundRows([DB, REPO, NETWORK, REMOVAL], "aws");
		expect(rows.map((r) => r.key)).toEqual(["database:checkout-db", "network"]);
	});

	it("says where each was found, and every reason in the title", () => {
		const [db, network] = foundRows([DB, NETWORK], "aws");
		expect(db?.foundIn).toBe("src/db/client.ts:8 · DATABASE_URL");
		expect(db?.reasons).toBe("src/db/client.ts:8 · DATABASE_URL\nconfig/db.yml · adapter: postgresql");
		expect(db?.monthly).toBe(71);
		expect(network?.foundIn).toBeNull();
	});

	it("names a component by its config, else by its kind", () => {
		const [db, network] = foundRows([DB, NETWORK], null);
		expect(db?.name).toBe("checkout-db");
		expect(db?.kind).toBe("Database");
		expect(network?.name).toBe(network?.kind);
	});

	it("gives a description's reason as its words, quoted only when they are the person's own", () => {
		const described = change({
			key: "cache:carts",
			component_type: "cache",
			payload: { name: "carts" },
			why: [{ repo_url: "", path: "", signal: "a Redis cache for carts", verified: true }],
		});
		const reasoned = change({
			key: "secret:app",
			component_type: "secret",
			payload: { name: "app" },
			why: [{ repo_url: "", path: "", signal: "holds the API keys", verified: false }],
		});
		const [cache, secret] = foundRows([described, reasoned], null);
		expect(cache?.foundIn).toBe("a Redis cache for carts");
		expect(cache?.quoted).toBe(true);
		expect(secret?.foundIn).toBe("holds the API keys");
		expect(secret?.quoted).toBe(false);
	});

	it("writes evidence without a line number when it has none", () => {
		expect(evidenceLine({ repo_url: API, path: "Dockerfile", signal: "", verified: true })).toBe("Dockerfile");
	});
});

describe("FoundTable", () => {
	it("for a description, heads the reason column Why, quotes the person's words and calls the rest default", () => {
		const described = change({
			key: "database:checkout-db",
			component_type: "database",
			payload: { name: "checkout-db", engine: "postgres", engine_version: "16" },
			why: [{ repo_url: "", path: "", signal: "a Postgres database", verified: true }],
		});
		render(<FoundTable rows={foundRows([described, NETWORK], null)} pricing={{ state: "unpriced" }} reasons="why" />);
		const table = screen.getByRole("table", { name: "What Create starts with" });
		expect(within(table).getByRole("columnheader", { name: "Why" })).toBeInTheDocument();
		expect(within(table).getByText("“a Postgres database”")).toBeInTheDocument();
		expect(within(table).getByText("default")).toBeInTheDocument();
	});

	it("prices every row and the total on the chosen account", () => {
		const table = renderTable([DB, NETWORK, SERVICE], {
			state: "priced",
			cloud: "AWS",
			region: "eu-west-1",
			basis: "live",
			total: 107,
		});
		expect(within(table).getByRole("columnheader", { name: "Per month" })).toBeInTheDocument();
		const db = within(table).getByRole("row", { name: /checkout-db/ });
		expect(within(db).getByText("src/db/client.ts:8 · DATABASE_URL")).toBeInTheDocument();
		expect(within(db).getByText(/\$71/)).toBeInTheDocument();
		// "/mo" is said once, on the total: a row's cell is the amount alone, under "Per month".
		expect(within(db).queryByText(/\/mo/)).toBeNull();
		expect(within(table).getByRole("row", { name: /api/ })).toHaveTextContent("in cluster");
		expect(within(table).getByRole("row", { name: /^Network/ })).toHaveTextContent("default · not in the code");
		const total = within(table).getByRole("row", { name: /Total/ });
		expect(total).toHaveTextContent("live AWS prices, eu-west-1");
		expect(total).toHaveTextContent(/\$107/);
	});

	it("says built-in prices when any row was priced on the built-in table", () => {
		const table = renderTable([DB], { state: "priced", cloud: "AWS", region: "eu-west-1", basis: "fallback", total: 71 });
		expect(within(table).getByRole("row", { name: /Total/ })).toHaveTextContent("built-in AWS prices, eu-west-1");
	});

	it("has no price column and says why with no account", () => {
		const table = renderTable([DB, NETWORK], { state: "unpriced" });
		expect(within(table).queryByRole("columnheader", { name: "Per month" })).toBeNull();
		expect(within(table).queryByText(/\$71/)).toBeNull();
		expect(
			within(table).getByText("The estimate below compares clouds. Shapes and prices per component follow the cloud account once one is chosen."),
		).toBeInTheDocument();
	});

	it("holds the price cells while the account is priced", () => {
		const table = renderTable([DB], { state: "pricing", cloud: "AWS" });
		expect(within(table).getByRole("columnheader", { name: "Per month" })).toBeInTheDocument();
		expect(within(table).queryByText(/\$/)).toBeNull();
		expect(within(table).getByText("re-mapping for AWS…")).toBeInTheDocument();
	});

	it("renders nothing when nothing was proposed", () => {
		const { container } = render(<FoundTable rows={[]} pricing={{ state: "unpriced" }} />);
		expect(container).toBeEmptyDOMElement();
	});
});
