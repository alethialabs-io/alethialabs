// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Two Evidence fixes (#6821, R6 C-30 / C-31):
//
//   · the detail drawer is a dialog WITH A NAME — the project — and a description, so it is not
//     announced as an unnamed dialog;
//   · a receipt is saved through the console's one `saveAsFile` (which attaches the link and revokes
//     the URL on the next task), under the job's short id, as the pretty-printed receipt.

import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EvidenceEnvRow } from "@/components/evidence/evidence-derive";
import type { SignedReceipt } from "@/types/jsonb.types";

const saveAsFile = vi.hoisted(() => vi.fn());
vi.mock("@/components/clusters/kubeconfig-download/flow", () => ({ saveAsFile }));

import { EvidenceDrawer } from "@/components/evidence/drawer/evidence-drawer";
import { downloadReceipt } from "@/components/evidence/receipt-download";

const row: EvidenceEnvRow = {
	projectId: "p1",
	projectName: "payments",
	projectSlug: "payments",
	environmentId: "e1",
	environmentName: "payments-prod",
	stage: "production",
	provider: "aws",
	region: "eu-west-1",
	verify: null,
	drift: null,
	security: null,
};

describe("the evidence drawer", () => {
	it("is a dialog named for the project, described by its environment", async () => {
		render(
			<EvidenceDrawer
				org="acme"
				row={row}
				waivers={[]}
				tab="drift"
				onTab={() => {}}
				onClose={() => {}}
				onDownload={() => {}}
			/>,
		);
		const dialog = await screen.findByRole("dialog", { name: "payments" });
		expect(dialog).toHaveAccessibleDescription(/payments-prod · eu-west-1/);
	});

	// Beta run 2026-12-21: the Security column said "Not scanned" and nothing said why.
	it("has a Security tab that says why an environment is not scanned, and where to fix it", async () => {
		render(
			<EvidenceDrawer
				org="acme"
				row={{ ...row, securityScanner: "absent" }}
				waivers={[]}
				tab="security"
				onTab={() => {}}
				onClose={() => {}}
				onDownload={() => {}}
			/>,
		);
		const dialog = await screen.findByRole("dialog", { name: "payments" });
		expect(within(dialog).getByRole("tab", { name: "Security" })).toHaveAttribute("aria-selected", "true");
		expect(within(dialog).getByText("Not scanned: no Trivy Operator")).toBeInTheDocument();
		expect(within(dialog).getByRole("link", { name: "Open the environment to add it" })).toHaveAttribute(
			"href",
			"/acme/payments/architecture?environment_id=e1",
		);
	});

	it("a scanner that has not reported yet is pending, never an all-clear", async () => {
		render(
			<EvidenceDrawer
				org="acme"
				row={{
					...row,
					securityScanner: "installed",
					security: { critical: 0, high: 0, medium: 0, low: 0, scanned: true, scannedAt: "2026-12-21T10:00:00.000Z", reportCount: 0 },
				}}
				waivers={[]}
				tab="security"
				onTab={() => {}}
				onClose={() => {}}
				onDownload={() => {}}
			/>,
		);
		const dialog = await screen.findByRole("dialog", { name: "payments" });
		expect(within(dialog).getByText(/No reports yet/)).toBeInTheDocument();
		expect(within(dialog).queryByText(/Clean/)).toBeNull();
	});
});

/** A minimal signed receipt: a passing verdict with an empty report. */
const receipt: SignedReceipt = {
	algorithm: "ed25519",
	key_id: "test-key-1",
	signature: "deadbeef",
	receipt: {
		version: "1",
		plan_sha256: "a".repeat(64),
		catalog_version: "elench-controls-0.1.0",
		provider: "aws",
		verdict: "pass",
		report: {
			verdict: "pass",
			catalog_version: "elench-controls-0.1.0",
			provider: "aws",
			controls: [],
			summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
		},
	},
};

describe("downloadReceipt", () => {
	it("saves the pretty-printed receipt under the job's short id, and returns the file name", () => {
		const name = downloadReceipt(receipt, "0123456789abcdef");
		expect(name).toBe("elench-receipt-01234567.json");
		expect(saveAsFile).toHaveBeenCalledWith(
			"elench-receipt-01234567.json",
			JSON.stringify(receipt, null, 2),
		);
	});

	it("lets a failed save throw, so nothing confirms a download that did not start", () => {
		saveAsFile.mockImplementationOnce(() => {
			throw new Error("blocked");
		});
		expect(() => downloadReceipt(receipt, "0123456789abcdef")).toThrow("blocked");
	});
});
