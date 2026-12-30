// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `ErrorState` is for ROUTES; a failed data region is `RegionError` (#6117).
//
// `ErrorState` renders the route's heading. It belongs in `error.tsx` / `global-error.tsx` /
// `not-found.tsx`, which replace the page. Rendered for a failed query inside a page it drew a
// second `<h1>` under the breadcrumb and looked unlike every other region's error. Seven region
// sites were moved to `RegionError`; this keeps an eighth from appearing.
//
// The exception ledger fails in BOTH directions: a site listed here that no longer uses
// `ErrorState` is itself a failure, so the list cannot outlive what it excuses.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ErrorState } from "@repo/ui/error-state";
import { RegionError } from "@repo/ui/region-error";

const CONSOLE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ROOTS = ["app", "components"];
const ROUTE_FILES = new Set(["error.tsx", "global-error.tsx", "not-found.tsx"]);
const IMPORT = /from\s+["']@repo\/ui\/error-state["']/;

/**
 * Region sites still on `ErrorState`, each owned by the page lane that converts it. Keyed by path
 * relative to apps/console. Empty: the last one (`jobs-client.tsx`) moved to `RegionError` in
 * #6121. It stays a ledger rather than being deleted, so the next owed site has somewhere to go
 * that this test still reads in both directions.
 */
const OWED: Record<string, string> = {};

/**
 * The data-region boundaries (#7741): one `error.tsx` per region, so a failed region replaces
 * itself and never the whole org page. Each is a ROUTE boundary in the sense above, so each renders
 * `ErrorState`, which is what lets this walk find them. `route-boundaries.test.tsx` renders every
 * one and asserts the region form; this list is what makes a deleted boundary a failure here.
 */
const REGION_BOUNDARIES = [
	"app/(private)/[org]/~/clusters/error.tsx",
	"app/(private)/[org]/[project]/clusters/error.tsx",
	"app/(private)/[org]/[project]/environments/error.tsx",
	"app/(private)/[org]/~/jobs/error.tsx",
	"app/(private)/[org]/[project]/jobs/error.tsx",
	"app/(private)/[org]/~/runners/error.tsx",
	"app/(private)/[org]/~/alerts/error.tsx",
	"app/(private)/[org]/~/approvals/error.tsx",
	"app/(private)/[org]/~/evidence/error.tsx",
	"app/(private)/[org]/~/connectors/error.tsx",
	"app/(private)/[org]/~/settings/error.tsx",
	"app/(private)/[org]/~/settings/billing/error.tsx",
	"app/(private)/[org]/~/support/error.tsx",
	"app/(private)/[org]/~/new/error.tsx",
] as const;

/** Every .tsx file under `dir`, recursively. */
function walk(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walk(p));
		else if (p.endsWith(".tsx")) out.push(p);
	}
	return out;
}

/** Console-relative paths of the files that import `ErrorState`. */
function importers(): string[] {
	return ROOTS.flatMap((r) => walk(join(CONSOLE, r)))
		.filter((f) => IMPORT.test(readFileSync(f, "utf8")))
		.map((f) => relative(CONSOLE, f));
}

describe("why the line is where it is", () => {
	it("ErrorState draws the route's heading; RegionError draws none", () => {
		const route = render(<ErrorState title="Not found" />);
		expect(screen.getByRole("heading", { level: 1, name: "Not found" })).toBeInTheDocument();
		route.unmount();
		render(<RegionError onRetry={() => {}} />);
		expect(screen.queryByRole("heading")).toBeNull();
	});
});

describe("ErrorState placement", () => {
	const found = importers();

	it("finds the route boundaries, so an empty walk cannot pass", () => {
		expect(found.filter((f) => ROUTE_FILES.has(basename(f))).length).toBeGreaterThan(3);
	});

	it("is imported only by route boundaries and the owed sites", () => {
		const regions = found.filter((f) => !ROUTE_FILES.has(basename(f)) && !(f in OWED));
		expect(regions).toEqual([]);
	});

	it("finds every data-region boundary (#7741), so a deleted one fails here", () => {
		const missing = REGION_BOUNDARIES.filter((f) => !found.includes(f));
		expect(missing).toEqual([]);
	});

	it("lists no owed site that has already been converted", () => {
		const stale = Object.keys(OWED).filter((f) => !found.includes(f));
		expect(stale).toEqual([]);
	});
});
