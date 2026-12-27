// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The image-scan findings in the Checks window (#10095, S11): read for the one environment when the
// row opens, each finding with its fix (or that none exists), where it runs, and the cap said when
// the scan had more; counts without a list say the list comes with the next scan; a failed read
// offers a retry, never an empty list.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const rpc = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler>, calls: [] as FakeCall[] }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(rpc.handlers, rpc.calls).orpc };
});

const { VulnFindings } = await import("@/components/evidence/modals/vuln-findings");

const ENV = "00000000-0000-4000-8000-000000000001";

/** Renders the list under a fresh query client. */
function renderFindings() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return render(<VulnFindings environmentId={ENV} />, { wrapper });
}

/** Lets the query settle. */
async function settle(): Promise<void> {
	await act(async () => {});
}

beforeEach(() => {
	rpc.calls.length = 0;
	for (const k of Object.keys(rpc.handlers)) delete rpc.handlers[k];
});

describe("VulnFindings", () => {
	it("lists each finding with its fix, where it runs, and the cap", async () => {
		rpc.handlers["evidence.findings"] = async () => ({
			environmentId: ENV,
			scanned: true,
			scannedAt: "2026-12-26T10:00:00.000Z",
			total: 14,
			findings: [
				{ id: "CVE-2024-3094", severity: "CRITICAL", package: "xz-utils", installed: "5.6.0", fixed: "5.6.2", image: "ghcr.io/acme/api:1.4.2", workload: "shop/Deployment/api (app)", title: "malicious code in the source" },
				{ id: "CVE-2024-0002", severity: "HIGH", package: "openssl", installed: "3.0.1", image: "ghcr.io/acme/api:1.4.2", workload: "shop/Deployment/api (app)" },
			],
		});
		renderFindings();
		await settle();
		expect(rpc.calls.find((c) => c.path === "evidence.findings")?.input).toEqual({ environmentId: ENV });
		expect(screen.getByText("CVE-2024-3094")).toBeInTheDocument();
		expect(screen.getByText("xz-utils 5.6.0. Fixed in 5.6.2.")).toBeInTheDocument();
		expect(screen.getByText("openssl 3.0.1. No fixed version has been released yet.")).toBeInTheDocument();
		expect(screen.getAllByText("Runs in shop/Deployment/api (app)")).toHaveLength(2);
		expect(screen.getByText("These are the 2 most severe of 14.")).toBeInTheDocument();
	});

	it("says the list comes with the next scan when only counts are recorded", async () => {
		rpc.handlers["evidence.findings"] = async () => ({ environmentId: ENV, scanned: true, scannedAt: null, total: 0, findings: [] });
		renderFindings();
		await settle();
		expect(screen.getByText(/The list of findings arrives with the next scan\./)).toBeInTheDocument();
	});

	it("offers a retry when the read fails, and reads again", async () => {
		rpc.handlers["evidence.findings"] = async () => {
			throw new Error("down");
		};
		renderFindings();
		await settle();
		expect(screen.getByText(/Couldn't load the findings\./)).toBeInTheDocument();
		const before = rpc.calls.filter((c) => c.path === "evidence.findings").length;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		await settle();
		expect(rpc.calls.filter((c) => c.path === "evidence.findings").length).toBe(before + 1);
	});
});
