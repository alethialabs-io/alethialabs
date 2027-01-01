// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The load balancer in front of an environment's public services (#10685). One balancer carries every
// public service, so the line appears once, at the rate of the cluster's own cloud: AWS's shared ALB,
// the platform Traefik's LoadBalancer Service on Azure and Hetzner. It is never $0 and never another
// cloud's figure; a cloud whose balancer nobody priced says "not estimated". The figures are written
// out, so a changed rate in catalog.json has to change this file too.

import { describe, expect, it } from "vitest";
import { type CostInput, type CostMeta, computeCostItems } from "@/lib/cost/compute-cost-items";
import {
	HOURS_PER_MONTH,
	applicationGatewayCostItem,
	countPublicServices,
	loadBalancerCostItem,
} from "@/lib/cost/service-rates";

const WEB = { type: "deployment", ports: [{ port: 80 }] };

describe("countPublicServices follows the renderer's rule", () => {
	it("counts nothing without a domain, whatever the services say", () => {
		expect(countPublicServices([{ ...WEB, public: true }], "")).toBe(0);
		expect(countPublicServices([{ ...WEB, public: true }], null)).toBe(0);
		expect(countPublicServices([{ ...WEB, public: true }], "   ")).toBe(0);
	});

	it("reads an unstated service as public when the environment has a domain", () => {
		expect(countPublicServices([WEB], "example.com")).toBe(1);
		expect(countPublicServices([{ ...WEB, public: null }], "example.com")).toBe(1);
	});

	it("leaves out a private service, a job, a cron job and a service with no port", () => {
		expect(
			countPublicServices(
				[
					{ ...WEB, public: false },
					{ type: "job", ports: [{ port: 80 }], public: true },
					{ type: "cronjob", ports: [{ port: 80 }], public: true },
					{ type: "deployment", ports: [], public: true },
					{ type: "statefulset", ports: [{ port: 5432 }], public: true },
					{ ports: [{ port: 3000 }], public: true },
				],
				"example.com",
			),
		).toBe(2);
	});
});

describe("loadBalancerCostItem prices one balancer at the cloud's own rate", () => {
	it("has no line when no service is public, on every cloud", () => {
		for (const cloud of ["aws", "azure", "hetzner", "gcp", "alibaba"] as const) {
			expect(loadBalancerCostItem(cloud, 0, false)).toBeNull();
		}
	});

	it("aws: one Application Load Balancer at one LCU and three public addresses", () => {
		const line = loadBalancerCostItem("aws", 3, false);
		expect(line?.cost).toBeCloseTo((0.0252 + 0.008 + 3 * 0.005) * HOURS_PER_MONTH, 6);
		expect(line?.detail).toBe("Application Load Balancer · 3 public services");
	});

	it("aws: the price does not grow with the number of public services", () => {
		expect(loadBalancerCostItem("aws", 1, false)?.cost).toBe(loadBalancerCostItem("aws", 9, false)?.cost);
	});

	it("azure without an Application Gateway: a Standard Load Balancer and its public address", () => {
		const line = loadBalancerCostItem("azure", 1, false);
		expect(line?.cost).toBeCloseTo((0.025 + 0.005) * HOURS_PER_MONTH, 6);
		expect(line?.detail).toBe("Standard Load Balancer · 1 public service");
	});

	it("azure with an Application Gateway: no second balancer", () => {
		expect(loadBalancerCostItem("azure", 2, true)).toBeNull();
	});

	it("hetzner: an LB11 at its monthly cap", () => {
		const line = loadBalancerCostItem("hetzner", 1, false);
		expect(line?.cost).toBeCloseTo(7.49, 6);
		expect(line?.detail).toBe("Load Balancer LB11 · 1 public service");
	});

	it.each(["gcp", "alibaba"] as const)("%s: not estimated, never a zero", (cloud) => {
		const line = loadBalancerCostItem(cloud, 1, false);
		expect(line?.cost).toBeNull();
		expect(line?.detail).toBe("Ingress load balancer · not estimated");
	});
});

describe("applicationGatewayCostItem prices Azure's gateway for as long as it exists", () => {
	it("azure with the WAF switch: WAF_v2 with one instance's ten capacity units and its address", () => {
		const line = applicationGatewayCostItem("azure", true);
		expect(line?.cost).toBeCloseTo((0.468 + 10 * 0.0144 + 0.005) * HOURS_PER_MONTH, 6);
		expect(line?.detail).toBe("Application Gateway WAF_v2 · includes the WAF");
	});

	it("has no line without the WAF switch, and none on a cloud whose template creates no gateway", () => {
		expect(applicationGatewayCostItem("azure", false)).toBeNull();
		for (const cloud of ["aws", "hetzner", "gcp", "alibaba"] as const) {
			expect(applicationGatewayCostItem(cloud, true)).toBeNull();
		}
	});
});

/** A minimal estimate input; override per case. */
function input(over: Partial<CostInput> = {}): CostInput {
	return {
		instanceTypes: [],
		nodeDesiredSize: 2,
		singleNatGateway: true,
		databases: [],
		caches: [],
		cloudfrontWaf: false,
		applicationWaf: false,
		nosqlCount: 0,
		secretsCount: 0,
		publicServices: 0,
		...over,
	};
}

const AZURE: CostMeta = { clusterService: "AKS", secretsService: "Key Vault", provider: "azure" };
const labels = (i: CostInput, meta: CostMeta) => computeCostItems(i, null, meta).items.map((l) => l.label);

describe("computeCostItems adds the balancer once", () => {
	it("adds one Load balancer line for any number of public services", () => {
		const aws: CostMeta = { clusterService: "EKS", secretsService: "Secrets Manager", provider: "aws" };
		expect(labels(input({ publicServices: 4 }), aws).filter((l) => l === "Load balancer")).toHaveLength(1);
		expect(labels(input({ publicServices: 0 }), aws)).not.toContain("Load balancer");
	});

	it("azure with the WAF switch: the gateway carries the services, and no web-ACL line is added", () => {
		const got = labels(input({ applicationWaf: true, publicServices: 2 }), AZURE);
		expect(got).toContain("Application Gateway");
		expect(got).not.toContain("Load balancer");
		expect(got).not.toContain("Application WAF");
	});

	it("azure with the WAF switch and no public service still pays for the gateway", () => {
		expect(labels(input({ applicationWaf: true }), AZURE)).toContain("Application Gateway");
	});

	it("a gcp estimate with a public service is incomplete rather than cheaper", () => {
		const gcp: CostMeta = { clusterService: "GKE", secretsService: "Secret Manager", provider: "gcp" };
		expect(computeCostItems(input(), null, gcp).complete).toBe(true);
		expect(computeCostItems(input({ publicServices: 1 }), null, gcp).complete).toBe(false);
	});
});
