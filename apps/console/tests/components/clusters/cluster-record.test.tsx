// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A cluster's record, its own page since the clusters design of 2026-12-29 (it was a drawer, #6819).
// It states the status once, leads somewhere from every state — its project, its environment on the
// board, the run that last moved it — says what the cluster IS in its Details, prints no command text,
// and never prints a backend's text as its own sentence: what a probe was told is behind "Details".

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ClusterListItem } from "@/lib/rpc/procedures/clusters";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";
import { ENV, MISSING, READ_AHEAD, UNREACHABLE, clusterItem } from "./fixtures";

const h = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler> }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("@/app/server/actions/missing-cluster", () => ({ markEnvironmentDestroyedAction: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/classification/classification-control", () => ({ ClassificationControl: () => null }));
vi.mock("@/components/clusters/kubeconfig-download/kubeconfig-download", () => ({
	KubeconfigDownload: ({ allowed }: { allowed: boolean }) => (allowed ? <div data-testid="kubeconfig-download" /> : null),
}));

import { cloudLabel, providerName } from "@/components/clusters/cloud-label";
import { ClusterRecordView, clusterMeta } from "@/components/clusters/cluster-record";
import { clusterPosture } from "@/components/clusters/cluster-posture";

/** Renders the record page of `cluster`. */
function openRecord(cluster: ClusterListItem) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<ClusterRecordView cluster={cluster} posture={clusterPosture(cluster)} orgSlug="acme" />
		</QueryClientProvider>,
	);
}

/** The Details column. */
function details() {
	return within(screen.getByRole("complementary", { name: "Details" }));
}

describe("ClusterRecordView", () => {
	it("is a page, not a dialog", () => {
		openRecord(clusterItem());
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.querySelector('[data-slot="cluster-record"]')).not.toBeNull();
	});

	it("states the status once, with the cloud, region and the Kubernetes version read back", () => {
		openRecord(clusterItem({ project_cluster: { k8s_version: "1.30", version: READ_AHEAD } }));
		const toolbar = document.querySelector('[data-slot="page-toolbar"]');
		expect(toolbar).toHaveTextContent("AWS · eu-central-1 · Kubernetes 1.31");
		expect(toolbar).toHaveTextContent("Active");
	});

	it("links to the project and to the environment on the board", () => {
		openRecord(clusterItem());
		expect(screen.getByRole("link", { name: "Open project" })).toHaveAttribute("href", "/acme/shop/architecture");
		expect(screen.getByRole("link", { name: "Open Architecture" })).toHaveAttribute(
			"href",
			`/acme/shop/architecture?environment_id=${ENV}`,
		);
	});

	it("a failed last run links to that run — the status is not a dead end", () => {
		openRecord(clusterItem({ status: "FAILED", last_job_id: "job-9" }));
		expect(screen.getByRole("link", { name: "View last run" })).toHaveAttribute("href", "/acme/~/jobs/job-9");
	});

	it("offers no last-run link when the viewer can see no run", () => {
		openRecord(clusterItem({ status: "FAILED", last_job_id: null }));
		expect(screen.queryByRole("link", { name: "View last run" })).toBeNull();
	});

	it("says what an unreachable control plane means in its own words; the probe's text is behind Details", () => {
		openRecord(clusterItem({ project_cluster: { observation: UNREACHABLE } }));
		const observed = document.querySelector('[data-slot="cluster-observed"]');
		expect(observed).toHaveTextContent("could not reach the control plane");
		const disclosure = observed?.querySelector("details");
		expect(disclosure).not.toBeNull();
		expect(disclosure).toHaveTextContent("dial tcp 10.0.0.1:443: i/o timeout");
		expect(observed?.querySelector("p")).not.toHaveTextContent("dial tcp");
	});

	it("opens ArgoCD through one link and points to the docs for signing in — no password command", () => {
		openRecord(clusterItem({ project_cluster: { argocd_url: "https://argocd.shop.example" } }));
		const link = screen.getByRole("link", { name: "Open ArgoCD" });
		expect(link).toHaveAttribute("href", "https://argocd.shop.example");
		expect(link).toHaveAttribute("target", "_blank");
		expect(screen.getByRole("link", { name: /How to sign in to ArgoCD/ })).toBeInTheDocument();
		expect(document.body).not.toHaveTextContent("argocd-initial-admin-secret");
	});

	it("shows access only for a cluster with an endpoint: the endpoint, the download, the docs — no command text", () => {
		const { unmount } = openRecord(clusterItem());
		expect(document.querySelector('[data-slot="cluster-access"]')).toBeNull();
		unmount();
		openRecord(
			clusterItem({
				can_download_kubeconfig: true,
				project_cluster: {
					cluster_endpoint: "https://10.0.0.1",
					kubeconfig: {
						command: "alethia cluster kubeconfig shop-prod",
						alternative: "aws eks update-kubeconfig --name shop-prod",
						note: null,
					},
				},
			}),
		);
		const access = document.querySelector('[data-slot="cluster-access"]');
		expect(access).toHaveTextContent("https://10.0.0.1");
		expect(screen.getByRole("button", { name: "Copy cluster endpoint" })).toBeInTheDocument();
		expect(screen.getByTestId("kubeconfig-download")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Get a kubeconfig from a terminal or an agent/ })).toHaveAttribute(
			"href",
			"/docs/guides/get-a-kubeconfig",
		);
		expect(document.body).not.toHaveTextContent("alethia cluster kubeconfig");
		expect(document.body).not.toHaveTextContent("update-kubeconfig");
	});

	it("lists each component with its own status", () => {
		openRecord(
			clusterItem({ project_databases: [{ name: "orders", engine: "postgres", endpoint: null, status: "FAILED" }] }),
		);
		const rows = [...document.querySelectorAll('[data-slot="cluster-component"]')];
		expect(rows.map((row) => row.textContent)).toEqual([
			expect.stringContaining("Control plane"),
			expect.stringContaining("orders"),
		]);
		expect(rows[1]).toHaveTextContent("Failed");
	});

	it("says what the cluster is: name, node pool, nodes, disk, account, estimate", () => {
		openRecord(
			clusterItem({
				facts: {
					instance_types: ["m6i.large", "m6i.xlarge"],
					node_size: null,
					nodes: { desired: 3, min: 2, max: 6 },
					node_disk_size_gb: 80,
					monthly_estimate: 612,
					last_deployed_at: null,
					account: { name: "Acme — AWS Production", account_id: "482913005711" },
					drift: null,
				},
			}),
		);
		const d = details();
		expect(d.getByText("shop-prod")).toBeInTheDocument();
		expect(d.getByText("m6i.large, m6i.xlarge")).toBeInTheDocument();
		expect(d.getByText("3 desired · 2 to 6")).toBeInTheDocument();
		expect(d.getByText("80 GB")).toBeInTheDocument();
		expect(d.getByText("Acme — AWS Production")).toBeInTheDocument();
		expect(d.getByText("482913005711")).toBeInTheDocument();
		expect(d.getByText("$612.00/mo")).toBeInTheDocument();
		expect(d.getByText("Never")).toBeInTheDocument();
		expect(d.getByText("Not checked yet")).toBeInTheDocument();
	});

	it("a pool sized by capability says so; an unset disk is the cloud's default; nothing recorded says so", () => {
		openRecord(
			clusterItem({
				facts: {
					instance_types: [],
					node_size: { vcpu: 4, memory_gb: 16 },
					nodes: { desired: 2, min: 2, max: 5 },
					node_disk_size_gb: null,
					monthly_estimate: null,
					last_deployed_at: null,
					account: null,
					drift: null,
				},
			}),
		);
		const d = details();
		expect(d.getByText("4 vCPU · 16 GB memory")).toBeInTheDocument();
		expect(d.getByText("The cloud's default")).toBeInTheDocument();
		// No recorded estimate is never "$0/mo".
		expect(d.queryByText("$0/mo")).toBeNull();
		expect(d.getAllByText("Not recorded").length).toBeGreaterThan(0);
	});

	it("drift: the count when resources drifted, in sync otherwise, and 'reported deleted' for a missing cluster", () => {
		const drifted = clusterItem();
		drifted.facts.drift = { checked_at: "2026-11-09T00:00:00.000Z", drifted: 2 };
		const { unmount } = openRecord(drifted);
		expect(details().getByText("2 resources drifted")).toBeInTheDocument();
		unmount();

		const clean = clusterItem();
		clean.facts.drift = { checked_at: "2026-11-09T00:00:00.000Z", drifted: 0 };
		const second = openRecord(clean);
		expect(details().getByText(/In sync/)).toBeInTheDocument();
		second.unmount();

		const missing = clusterItem({ project_cluster: { observation: MISSING } });
		missing.facts.drift = { checked_at: "2026-11-09T00:00:00.000Z", drifted: 1 };
		openRecord(missing);
		expect(details().getByText("Cluster reported deleted")).toBeInTheDocument();
	});
});

describe("cloudLabel / clusterMeta", () => {
	it("a cluster with no known cloud account is not labelled as any cloud", () => {
		const unknown = clusterItem({ cloud_identities: null });
		expect(cloudLabel(unknown)).toBeNull();
		expect(clusterMeta(unknown)).toBe("eu-central-1");
	});

	it("a provider the label table does not know is shown as itself — never as another cloud", () => {
		expect(providerName("aws")).toBe("AWS");
		expect(providerName("some-new-cloud")).toBe("some-new-cloud");
	});

	it("names the cloud, the region and the Kubernetes version the cloud reported", () => {
		expect(clusterMeta(clusterItem({ project_cluster: { k8s_version: "1.30", version: READ_AHEAD } }))).toBe(
			"AWS · eu-central-1 · Kubernetes 1.31",
		);
	});

	it("never names the designed version as the running one when it was not read (#10669)", () => {
		expect(clusterMeta(clusterItem({ project_cluster: { k8s_version: "1.30" } }))).toBe("AWS · eu-central-1");
	});
});
