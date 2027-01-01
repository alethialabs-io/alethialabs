// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The round-5 real-data look at the canvas inspector (#10855): settings a person would miss come
// back in plain words, nothing reads like code, and a Job claims no replicas anywhere.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigFields } from "@/components/design-project/canvas/inspector/config-fields";
import {
	getKindConfig,
	NO_CAPABILITIES,
	type FieldDef,
} from "@/components/design-project/canvas/inspector/config-schema";
import { findingText } from "@/components/design-project/canvas/inspector/compat-alert";
import { knobCopy } from "@/components/design-project/canvas/inspector/knob-copy";
import {
	hiddenTemplateKnobs,
	knobHiddenReason,
	parseKeyValues,
	repeatsLabel,
	templateKnobFields,
} from "@/components/design-project/canvas/inspector/template-knobs-section";
import { networkHeading } from "@/components/design-project/canvas/cards/env-settings-card";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import { evaluate } from "@/lib/compat";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { type TemplateKnob } from "@/lib/cloud-providers/template-knobs";
import { useInspectorPrefsStore } from "@/lib/stores/use-inspector-prefs-store";

beforeEach(() => {
	useInspectorPrefsStore.setState({ openSections: {}, tab: {} });
});

/** The generated field for one knob on one cloud, or undefined when the section does not show it. */
function shown(cloud: CloudProviderSlug, kind: "cluster" | "database", name: string): FieldDef | undefined {
	return templateKnobFields(cloud, kind).find((f) => f.key === `knob:${name}`);
}

/** A synthetic, otherwise offerable knob with the given text. */
const knob = (name: string, description: string, cloud = "aws"): TemplateKnob => ({
	cloud,
	component: "cluster",
	name,
	kind: "string",
	typeExpr: "string",
	required: false,
	description,
	sensitive: false,
	declaredIn: `infra/templates/project/${cloud}/variables.tf`,
	readBy: [`infra/templates/project/${cloud}`],
	reportedByOutput: false,
	ceiling: false,
	reachable: true,
	ownedByProvider: false,
	typed: false,
});

describe("settings a person would miss are shown, in plain words", () => {
	it("every cloud with a managed Kubernetes API offers its allow-list, under one name", () => {
		const names: [CloudProviderSlug, string][] = [
			["aws", "cluster_endpoint_public_access_cidrs"],
			["gcp", "gke_master_authorized_cidr_blocks"],
			["azure", "aks_authorized_ip_ranges"],
		];
		for (const [cloud, name] of names) {
			expect({ cloud, label: shown(cloud, "cluster", name)?.label }).toEqual({
				cloud,
				label: "Kubernetes API allowed IP ranges",
			});
		}
	});

	it("GKE's allow-list is a row per address range, written as the template's objects", () => {
		const field = shown("gcp", "cluster", "gke_master_authorized_cidr_blocks");
		expect(field?.type).toBe("subresource");
		expect(field?.sub?.fields.map((f) => f.label)).toEqual(["Address range", "Name"]);
		const patch = field?.set?.([{ cidr_block: "203.0.113.0/24", display_name: "office" }], {});
		expect(patch).toEqual({
			provider_config: { gke_master_authorized_cidr_blocks: [{ cidr_block: "203.0.113.0/24", display_name: "office" }] },
		});
		// Emptied, the key is deleted: the template's own default (every address) applies again.
		expect(field?.set?.([], { provider_config: { gke_master_authorized_cidr_blocks: [{ cidr_block: "x", display_name: "y" }] } })).toEqual({
			provider_config: {},
		});
	});

	it("the private-endpoint switches, storage size and the final snapshot come back", () => {
		expect(shown("gcp", "cluster", "gke_enable_private_endpoint")?.label).toBe("Private Kubernetes API only");
		expect(shown("gcp", "cluster", "gke_enable_private_nodes")?.label).toBe("Private nodes");
		const storage = shown("azure", "database", "azure_db_storage_mb");
		expect(storage?.label).toBe("Storage size");
		expect(storage?.unit).toBe("MB");
		expect(shown("aws", "database", "rds_skip_final_snapshot")?.label).toBe("Delete without a final snapshot");
	});

	it("node labels, taints and extra pools are shown on every beta cloud", () => {
		for (const cloud of ["aws", "gcp", "azure", "hetzner"] as const) {
			expect({ cloud, labels: shown(cloud, "cluster", "node_labels")?.label }).toEqual({ cloud, labels: "Node labels" });
			expect({ cloud, taints: shown(cloud, "cluster", "node_taints")?.type }).toEqual({ cloud, taints: "subresource" });
			expect({ cloud, pools: shown(cloud, "cluster", "extra_node_pools")?.type }).toEqual({ cloud, pools: "subresource" });
		}
	});

	it("node labels are typed as key=value pairs and stored as the template's map", () => {
		expect(parseKeyValues("app=payments, tier = web")).toEqual({ app: "payments", tier: "web" });
		expect(parseKeyValues(" , =x")).toBeUndefined();
		const field = shown("aws", "cluster", "node_labels");
		expect(field?.get?.({ provider_config: { node_labels: { app: "payments" } } })).toBe("app=payments");
		expect(field?.set?.("app=payments", {})).toEqual({ provider_config: { node_labels: { app: "payments" } } });
		expect(field?.set?.("", { provider_config: { node_labels: { a: "b" } } })).toEqual({ provider_config: {} });
	});

	it("editing a pool keeps its own labels and taints, and Hetzner offers no spot capacity", () => {
		const pools = shown("hetzner", "cluster", "extra_node_pools");
		const capacity = pools?.sub?.fields.find((f) => f.key === "capacity_type");
		const row = { capacity_type: "on-demand" };
		expect(capacity?.visibleWhen?.(row, { provider: "hetzner", config: row, caps: NO_CAPABILITIES })).toBe(false);
		expect(capacity?.visibleWhen?.(row, { provider: "aws", config: row, caps: NO_CAPABILITIES })).toBe(true);
		const stored = [{ name: "gpu", instance_type: "g5.xlarge", min_size: 0, max_size: 2, labels: { gpu: "true" } }];
		expect(pools?.get?.({ provider_config: { extra_node_pools: stored } })).toEqual(stored);
	});

	it("a fixed set of values is a select that names them, with the default named too", () => {
		const support = shown("aws", "cluster", "eks_support_type");
		expect(support?.type).toBe("select");
		const options = Array.isArray(support?.options) ? support.options.map((o) => o.label) : [];
		expect(options).toEqual(["Template default (Standard)", "Standard", "Extended"]);
		const disk = shown("gcp", "cluster", "gke_disk_type");
		expect(Array.isArray(disk?.options) ? disk.options.map((o) => o.value) : []).toContain("pd-ssd");
		expect(disk?.description).toBe("The disk attached to each node.");
	});

	it("the hidden list no longer carries any of them", () => {
		for (const [cloud, name] of [
			["gcp", "gke_master_authorized_cidr_blocks"],
			["azure", "aks_authorized_ip_ranges"],
			["azure", "azure_db_storage_mb"],
			["aws", "rds_skip_final_snapshot"],
			["aws", "node_taints"],
			["gcp", "extra_node_pools"],
		] as const) {
			const kind = name.includes("storage") || name.includes("snapshot") ? "database" : "cluster";
			expect(hiddenTemplateKnobs(cloud, kind).map((h) => h.name)).not.toContain(name);
		}
	});
});

describe("nothing in a generated setting reads like code", () => {
	it.each([
		["EKS upgrade policy: STANDARD or EXTENDED."],
		['EC2 instance families Karpenter may launch, for example ["c7g", "m7g"].'],
		["Type of the disk attached to each node (pd-standard, pd-ssd, pd-balanced, hyperdisk-balanced)."],
	])("hides a help like %s when no copy is written for it", (description) => {
		expect(knobHiddenReason(knob("example_setting", description))).toBe("code-in-text");
	});

	it("a help that repeats its label is dropped, and only then", () => {
		expect(repeatsLabel("EKS AMI type of the default node group.", "EKS AMI type")).toBe(true);
		expect(repeatsLabel("Cloud SQL edition.", "Cloud SQL edition")).toBe(true);
		expect(repeatsLabel("Days to keep logs.", "Log retention")).toBe(false);
		const ami = templateKnobFields("aws", "cluster").find((f) => f.key === "knob:eks_ami_type");
		expect(ami?.label).toBe("EKS AMI type");
		expect(ami?.description).toBeUndefined();
	});

	it("dropping a repeated label does not launder the note it carried", () => {
		// "DNS provider slug; …" opens with its label, and "slug" is a maintainer's word.
		expect(templateKnobFields("aws", "dns").some((f) => f.key === "knob:dns_provider")).toBe(false);
	});

	it("written copy itself carries no code, note or raw value", () => {
		for (const [cloud, name] of [
			["aws", "cluster_endpoint_public_access_cidrs"], ["azure", "aks_authorized_ip_ranges"], ["gcp", "gke_master_authorized_cidr_blocks"],
			["gcp", "gke_enable_private_endpoint"], ["gcp", "gke_enable_private_nodes"], ["azure", "azure_db_storage_mb"],
			["aws", "rds_skip_final_snapshot"], ["aws", "eks_support_type"], ["gcp", "gke_disk_type"], ["aws", "node_labels"],
			["aws", "node_taints"], ["aws", "extra_node_pools"], ["aws", "karpenter_instance_families"],
		] as const) {
			const copy = knobCopy(cloud, name);
			const text = `${copy?.label ?? ""} ${copy?.help ?? ""}`;
			expect({ name, text }).not.toEqual({ name, text: expect.stringMatching(/`|\b\w+_\w+\b|#\d+|\[|\b[A-Z]{4,},? (?:or|and) [A-Z]{4,}\b/) });
		}
	});
});

describe("the Kubernetes-version notice names only this cloud, by its own name", () => {
	it.each([
		["aws", "AWS"],
		["gcp", "GCP"],
		["azure", "Azure"],
		["hetzner", "Hetzner"],
	] as const)("on %s", (provider, name) => {
		const report = evaluate({ providers: [provider], k8sVersion: "1.20", addons: [] });
		const fail = report.controls.find((c) => c.id.startsWith("COMPAT-K8S-CLOUD-") && c.status === "fail");
		if (!fail) throw new Error(`no failed cloud control for ${provider}`);
		const text = findingText(fail, provider, "1.20");
		expect(text).toContain(`not offered on ${name}.`);
		expect(text).not.toMatch(/\b(?:aws|gcp|azure|hetzner)\b/);
	});
});

describe("the network is called by this cloud's own name", () => {
	it("in the heading and the help, never VPC/VNet", () => {
		expect(networkHeading("aws")).toBe("Network (VPC)");
		expect(networkHeading("azure")).toBe("Network (VNet)");
		expect(networkHeading(null)).toBe("Network");
		const help = getKindConfig("network")?.sections.flatMap((s) => s.fields).map((f) => f.description ?? "").join(" ");
		expect(help).not.toMatch(/VPC\/VNet|this VPC/);
	});

	it("the NAT gateway switch appears only where the template builds one", () => {
		const nat = getKindConfig("network")?.sections.flatMap((s) => s.fields).find((f) => f.key === "single_nat_gateway");
		const config = { provision_network: true };
		const on = (provider: CloudProviderSlug) => nat?.visibleWhen?.(config, { provider, config, caps: NO_CAPABILITIES });
		expect(on("aws")).toBe(true);
		expect(on("azure")).toBe(true);
		expect(on("gcp")).toBe(false);
		expect(on("hetzner")).toBe(false);
	});
});

describe("a Job claims no replicas anywhere", () => {
	const job = { type: "job", replicas: 2, source: { kind: "image", image: "ghcr.io/org/api:1.4.0" } };

	it("the inspector header", () => {
		expect(getKindConfig("service")?.summary(job, null)).toBe("Job · api:1.4.0");
		expect(getKindConfig("service")?.summary({ ...job, type: "cronjob" }, null)).toBe("Cron job · api:1.4.0");
	});

	it("the canvas card", () => {
		const service = NODE_REGISTRY.service;
		const base = service.defaultData("aws");
		const facts = service.card?.facts({ config: { ...base, type: "job" }, provider: null }) ?? [];
		expect(facts.map((f) => f.label)).not.toContain("Replicas");
		expect(facts.find((f) => f.label === "Type")?.value).toBe("Job");
		const deployment = service.card?.facts({ config: { ...base, type: "deployment" }, provider: null }) ?? [];
		expect(deployment.find((f) => f.label === "Replicas")?.value).toBe("2");
	});
});

describe("the rendered inspector, per cloud", () => {
	const API = "Kubernetes API allowed IP ranges";
	it.each([
		["aws", "AWS settings", true],
		["gcp", "GCP settings", true],
		["azure", "Azure settings", true],
		["hetzner", "Hetzner settings", false],
	] as const)("on %s the cluster's settings read as words", async (provider, title, hasApiList) => {
		const user = userEvent.setup();
		const schema = getKindConfig("cluster", provider);
		if (!schema) throw new Error(`no cluster schema on ${provider}`);
		const { container } = render(
			<ConfigFields schema={schema} config={{ provider_config: {} }} provider={provider} kind="cluster" onChange={vi.fn()} />,
		);
		await user.click(screen.getByRole("button", { name: new RegExp(title) }));
		expect(screen.getByText("Node labels")).toBeInTheDocument();
		expect(screen.getByText("Node taints")).toBeInTheDocument();
		expect(screen.getByText("Extra node pools")).toBeInTheDocument();
		expect(screen.queryAllByText(API).length > 0).toBe(hasApiList);
		const text = container.textContent ?? "";
		expect(text).not.toMatch(/\b[a-z0-9]+_[a-z0-9_]+\b|`|\[\s*["\u201c]|STANDARD or EXTENDED|\(pd-standard/);
	});
});
