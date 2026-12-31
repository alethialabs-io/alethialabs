// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Each imported repository's row says where its scan is in a sentence a person can act on
// (CP-20..22): how long it has run, that a slow one can be left, why a failed one stopped, that one
// found nothing, and the services of a monorepo.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "lucide-react";
import type { FoundPricing, FoundRow } from "@/components/create-project/found-table";
import type { RepoScan } from "@/components/create-project/use-create-project-reads";

/** What the list is handed for its table: rows and where their prices come from, or nothing yet. */
type RepoListFound = { rows: FoundRow[]; pricing: FoundPricing } | null;

vi.mock("@/app/server/actions/scanner", () => ({ startRepoScan: vi.fn() }));
vi.mock("@/components/create-project/repo-picker", () => ({ RepoPicker: () => null }));
vi.mock("@/components/create-project/use-create-project-reads", () => ({
	useLinkedGitProviders: () => ({ data: ["github"] }),
}));

const { RepoList, scanElapsedMs } = await import("@/components/create-project/repo-list");

const JOB = "00000000-0000-4000-8000-0000000000aa";
const NOW = Date.parse("2026-12-30T10:05:00Z");

/** Renders one imported repository whose scan is `scan`. */
function renderRow(scan: RepoScan, found: RepoListFound = null) {
	const client = new QueryClient();
	render(
		<QueryClientProvider client={client}>
			<RepoList
				repos={[{ repoUrl: "https://github.com/acme/checkout", ref: "main", scanJobId: JOB }]}
				scans={new Map([[JOB, scan]])}
				found={found}
				onAdd={vi.fn()}
				onRemove={vi.fn()}
				onRescanned={vi.fn()}
				onRetryRead={vi.fn()}
				onCreateWithoutScan={vi.fn()}
				providerAvailability={{ github: true, gitlab: false, bitbucket: false }}
				pending={false}
				scanAllowance={null}
				onUseTemplate={vi.fn()}
				orgSlug="acme"
			/>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("a running scan", () => {
	it("says how long it has run, and that Create works now", () => {
		renderRow({ status: "SCANNING", jobStatus: "PROCESSING", startedAt: "2026-12-30T10:04:36Z" });
		expect(
			screen.getByText(/^24s so far · usually under a minute\. You can create now: the proposal lands on Architecture/),
		).toBeInTheDocument();
	});

	it("past two minutes, says the person can leave and links the jobs", () => {
		renderRow({ status: "SCANNING", jobStatus: "PROCESSING", startedAt: "2026-12-30T10:00:50Z" });
		expect(screen.getByText(/^4m 10s so far, longer than usual\. You can leave this page/)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Jobs" })).toHaveAttribute("href", "/acme/~/jobs");
	});

	it("without a known start, says only that it usually takes under a minute", () => {
		renderRow({ status: "SCANNING", jobStatus: null });
		expect(screen.getByText("Usually under a minute.")).toBeInTheDocument();
	});
});

describe("a finished scan", () => {
	it("says why a failed one stopped", () => {
		renderRow({ status: "FAILED", jobStatus: "FAILED", reason: "could not clone the repository (403)." });
		expect(
			screen.getByText("The scan stopped: could not clone the repository (403). Check the repository can be read, then scan again."),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Scan again" })).toBeInTheDocument();
	});

	it("says it found nothing, with its own badge", () => {
		renderRow({ status: "SCANNED", found: 0 });
		expect(screen.getByText("Nothing found")).toBeInTheDocument();
		expect(screen.getByText(/^No Dockerfile, compose file, Helm chart, manifest or OpenTofu module\./)).toBeInTheDocument();
	});

	it("names a monorepo's services", () => {
		renderRow({ status: "SCANNED", found: 3, services: ["services/api", "services/web", "services/worker"] });
		// The paths are joined the way the interface locale lists them (with or without a serial comma).
		expect(
			screen.getByText(/^A monorepo: 3 services found, under services\/api, services\/web,? and services\/worker\.$/),
		).toBeInTheDocument();
	});

	it("says how long a scan took", () => {
		renderRow({ status: "SCANNED", seconds: 38, found: 2 });
		expect(screen.getByText("Scanned in 38s.")).toBeInTheDocument();
		expect(screen.getByText("Scanned")).toBeInTheDocument();
	});
});

describe("RepoList card", () => {
	it("counts one repository's proposed components on its row, from the table it shows", () => {
		const row = { key: "db", icon: Database, kind: "Database", name: "checkout-db", shape: "Postgres 16", foundIn: null, quoted: false, reasons: "", monthly: null };
		renderRow({ status: "SCANNED", seconds: 38, found: 2 }, { rows: [row, { ...row, key: "cache", name: "carts" }], pricing: { state: "unpriced" } });
		expect(screen.getByText("Scanned in 38s. 2 components proposed.")).toBeInTheDocument();
	});

	it("closes the list to the added rows, with Add another repository and the table's note", () => {
		const row = { key: "db", icon: Database, kind: "Database", name: "checkout-db", shape: "Postgres 16", foundIn: null, quoted: false, reasons: "", monthly: null };
		renderRow({ status: "SCANNED", seconds: 38, found: 2 }, { rows: [row], pricing: { state: "unpriced" } });
		expect(screen.getByRole("button", { name: "Add another repository" })).toBeInTheDocument();
		expect(screen.getByText(/You accept or edit it on Architecture/)).toBeInTheDocument();
		expect(screen.queryByText("One project, designed from all of them.")).not.toBeInTheDocument();
	});
});

describe("scanElapsedMs", () => {
	it("counts from the start, and knows nothing without one", () => {
		expect(scanElapsedMs({ status: "SCANNING", jobStatus: null, startedAt: "2026-12-30T10:04:00Z" }, NOW)).toBe(60_000);
		expect(scanElapsedMs({ status: "SCANNING", jobStatus: null, startedAt: "garbage" }, NOW)).toBeNull();
		expect(scanElapsedMs({ status: "SCANNED" }, NOW)).toBeNull();
	});
});
