// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// DeployPane render checks (#574) across the scenario matrix. These assert the
// fail-loud CONTRACT of the surface, not pixel styling: what the rollup says, when
// the banner appears, and that a failed wiring never renders a stale healthy row.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DeployPane } from "@/components/agent/deploy-pane";
import type { GitopsDeployStatus } from "@/lib/gitops/deploy-status";

/** A healthy gitops-mode status the scenarios below override. */
function base(overrides: Partial<GitopsDeployStatus> = {}): GitopsDeployStatus {
	return {
		mode: "gitops",
		appsRepo: "https://github.com/acme/apps",
		argocdApp: "apps",
		argocdUrl: "https://argocd.acme.example.com",
		revision: "9f8e7d6c5b4a39281706",
		lastDeployAt: new Date().toISOString(),
		lastDeployFailed: false,
		failedStep: null,
		failureMessage: null,
		statusAvailable: true,
		services: [
			{ name: "api-gateway", health: "Healthy", sync: "Synced", message: null },
			{
				name: "checkout-web",
				health: "Degraded",
				sync: "Synced",
				message: "Deployment exceeded its progress deadline",
			},
		],
		addons: [
			{ name: "kube-prometheus-stack", health: "Healthy", sync: "Synced", message: null },
		],
		dataServices: [
			{ name: "db-primary", health: "Healthy", sync: "Synced", message: null },
		],
		warnings: [],
		addonDrift: [],
		byoAdmission: [],
		byoAdmissionReportAt: null,
		credential: null,
		...overrides,
	};
}

describe("DeployPane", () => {
	it("mixed: rollup counts, wiring rows, per-service message, short revision", () => {
		render(<DeployPane status={base()} />);
		expect(screen.getByText("4 components · 1 degraded")).toBeDefined();
		expect(screen.getByText("GitOps-managed")).toBeDefined();
		expect(screen.getByText("9f8e7d6")).toBeDefined(); // short SHA
		expect(screen.getByText("Deployment exceeded its progress deadline")).toBeDefined();
		expect(screen.queryByText(/GitOps deploy failed/)).toBeNull();
	});

	it("manifest warnings: rendered in a Warnings section + counted in the rollup (#719)", () => {
		const warning =
			'binding facet "endpoint" (env DB_HOST) for api→database/orders-db could not be resolved — env omitted';
		render(<DeployPane status={base({ warnings: [warning] })} />);
		expect(screen.getByText(warning)).toBeDefined();
		expect(screen.getByText(/Warnings · 1/)).toBeDefined();
		// The rollup gains a warning count (base has 1 degraded component).
		expect(screen.getByText("4 components · 1 degraded · 1 warning")).toBeDefined();
	});

	it("no Warnings section when the deploy generated cleanly", () => {
		render(<DeployPane status={base({ warnings: [] })} />);
		expect(screen.queryByText(/Warnings ·/)).toBeNull();
	});

	it("GitOps add-on drift: its own section naming the add-on, the file and both versions, counted in the rollup (#6549)", () => {
		render(
			<DeployPane
				status={base({
					addonDrift: [
						{
							addonId: "ingress-nginx",
							file: "addons/ingress-nginx.yaml",
							chart: "ingress-nginx",
							seededVersion: "4.11.2",
							desiredVersion: "4.15.1",
							pull: null,
						},
					],
				})}
			/>,
		);
		expect(screen.getByText(/GitOps add-on updates · 1/)).toBeDefined();
		expect(screen.getByText("ingress-nginx · 4.11.2 → 4.15.1")).toBeDefined();
		expect(screen.getByText("addons/ingress-nginx.yaml")).toBeDefined();
		expect(screen.getByText("spec.source.targetRevision")).toBeDefined();
		// It is a warning for the rollup, though it is not in the plain Warnings section.
		expect(screen.getByText("4 components · 1 degraded · 1 warning")).toBeDefined();
		expect(screen.queryByText(/^Warnings ·/)).toBeNull();
	});

	it("a drift row links to its pull request (#6549)", () => {
		render(
			<DeployPane
				status={base({
					addonDrift: [
						{
							addonId: "ingress-nginx",
							file: "addons/ingress-nginx.yaml",
							chart: "ingress-nginx",
							seededVersion: "4.11.2",
							desiredVersion: "4.15.1",
							pull: { number: 42, url: "https://github.com/acme/apps/pull/42", state: "open" },
						},
					],
				})}
			/>,
		);
		const link = screen.getByRole("link", { name: /Pull request #42/ });
		expect(link.getAttribute("href")).toBe("https://github.com/acme/apps/pull/42");
		expect(screen.getByText("is open in your apps repo.")).toBeDefined();
	});

	it("a drift row with no pull request says where one can be opened (#6549)", () => {
		render(
			<DeployPane
				status={base({
					addonDrift: [
						{
							addonId: "ingress-nginx",
							file: "addons/ingress-nginx.yaml",
							chart: "ingress-nginx",
							seededVersion: "4.11.2",
							desiredVersion: "4.15.1",
							pull: null,
						},
					],
				})}
			/>,
		);
		expect(screen.getByText("On GitHub, the add-on's card can open a pull request that makes this change.")).toBeDefined();
		expect(screen.queryByRole("link", { name: /Pull request/ })).toBeNull();
	});

	it("no GitOps add-on section when nothing drifted", () => {
		render(<DeployPane status={base()} />);
		expect(screen.queryByText(/GitOps add-on updates/)).toBeNull();
	});

	it("failed FIRST deploy: banner with step + fix hint, all rows Unknown", () => {
		// A first deploy that died in the wiring: no add-on/data-service health exists
		// yet either, so nothing on the pane may read Healthy (the fail-loud rule).
		// (After a LATER failed re-deploy, add-ons keep their own day-2-refreshed rows.)
		render(
			<DeployPane
				status={base({
					lastDeployFailed: true,
					failedStep: "git_token",
					failureMessage:
						"GitOps requested (apps repo …) but no git access token is available",
					statusAvailable: false,
					revision: null,
					services: [
						{ name: "api-gateway", health: "Unknown", sync: "Unknown", message: null },
					],
					addons: [
						{
							name: "kube-prometheus-stack",
							health: "Unknown",
							sync: "Unknown",
							message: null,
						},
					],
					dataServices: [],
				})}
			/>,
		);
		expect(
			screen.getByText("status unavailable · deploy failed before the health read"),
		).toBeDefined();
		expect(screen.getByText(/GitOps deploy failed · git_token/)).toBeDefined();
		expect(screen.getByText(/Reconnect the git provider/)).toBeDefined();
		// The fail-loud rule: no healthy service badge may render.
		expect(screen.queryByText("Healthy")).toBeNull();
	});

	it("direct mode: direct wiring rows + the services empty-state", () => {
		render(
			<DeployPane
				status={base({
					mode: "direct",
					appsRepo: null,
					argocdApp: null,
					revision: null,
					services: [],
				})}
			/>,
		);
		expect(screen.getByText("Direct apply")).toBeDefined();
		expect(screen.getByText("— none —")).toBeDefined();
		expect(
			screen.getByText("No apps repo — services are not GitOps-managed in this environment."),
		).toBeDefined();
	});

	it("pre-#574: degradation hint, no banner", () => {
		render(
			<DeployPane
				status={base({
					statusAvailable: false,
					revision: null,
					services: [
						{ name: "api-gateway", health: "Unknown", sync: "Unknown", message: null },
					],
				})}
			/>,
		);
		expect(
			screen.getByText("status unavailable · last deploy predates the health read"),
		).toBeDefined();
		expect(screen.getByText(/re-deploy \(or wait for the next drift scan\)/)).toBeDefined();
		expect(screen.queryByText(/GitOps deploy failed/)).toBeNull();
	});
	// #6141: the last-deploy row renders through `@repo/format`'s `formatRelative`, the same ladder
	// every other console page uses, instead of a raw `date-fns` call.
	describe("last deploy row", () => {
		const fiveMinutesAgo = () => new Date(Date.now() - 5 * 60_000).toISOString();

		it("reads relative to now", () => {
			render(<DeployPane status={base({ lastDeployAt: fiveMinutesAgo() })} />);
			expect(screen.getByText("5 minutes ago")).toBeDefined();
		});

		it("prefixes a failed deploy", () => {
			render(
				<DeployPane
					status={base({ lastDeployAt: fiveMinutesAgo(), lastDeployFailed: true })}
				/>,
			);
			expect(screen.getByText("failed · 5 minutes ago")).toBeDefined();
		});

		it("says never when nothing has deployed", () => {
			render(<DeployPane status={base({ lastDeployAt: null })} />);
			expect(screen.getByText("never")).toBeDefined();
		});

		it("renders a dash for an unparseable instant instead of throwing", () => {
			render(<DeployPane status={base({ lastDeployAt: "not-a-date" })} />);
			expect(screen.getByText("—")).toBeDefined();
		});
	});

	it("BYO admission (#6541): each namespace's mode, the change the setting made, and why", () => {
		render(
			<DeployPane
				status={base({
					byoAdmission: [
						{ namespace: "byo-api", charts: ["api"], mode: "enforce", previous: "warn", reason: "environment-setting", findings: ["Service \"web\": spec.type is LoadBalancer"] },
						{ namespace: "byo-shop", charts: ["shop"], mode: "refused", reason: "not-this-environments-namespace" },
						{ namespace: "byo-new", charts: ["new"], mode: "enforce", previous: "enforce", reason: "kept" },
					],
				})}
			/>,
		);
		expect(screen.getByText("BYO admission")).toBeDefined();
		expect(screen.getByText("warn → enforce · this environment's setting refuses · 1 finding")).toBeDefined();
		expect(screen.getByText("not this environment's namespace")).toBeDefined();
		// An unchanged mode is not reported as a change.
		expect(screen.getByText("kept the mode it had")).toBeDefined();
	});

	it("BYO admission: no section when the environment has no BYO namespace", () => {
		render(<DeployPane status={base()} />);
		expect(screen.queryByText("BYO admission")).toBeNull();
	});
});
