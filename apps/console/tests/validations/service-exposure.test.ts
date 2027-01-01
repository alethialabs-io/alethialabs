// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The whole-design rules for a public service (#10685): DNS with a domain, one label per environment,
// the label derived from the name the way the renderer derives it — and both schemas that gate a save
// or a deploy running them.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	normalizeServiceDomain,
	PUBLIC_HOSTNAME_DUPLICATE_REASON,
	PUBLIC_SERVICE_NEEDS_DOMAIN_REASON,
	refineDesignServiceExposure,
	type ServiceExposureDesignSubject,
	serviceDnsLabel,
	servicePublicLabel,
} from "@/lib/validations/service-exposure";
import { designSaveSchema, projectFormSchema } from "@/lib/validations/project-form.schema";

/** The issues the rules raise on `design`, as `path: message` strings. */
function issues(design: ServiceExposureDesignSubject, offered = true): string[] {
	const result = z
		.custom<ServiceExposureDesignSubject>(() => true)
		.superRefine((d, ctx) => refineDesignServiceExposure(d, ctx, () => offered))
		.safeParse(design);
	return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

const DNS = { enabled: true, domain_name: "acme.com" };

describe("serviceDnsLabel — mirrors manifests dns1123", () => {
	it("lowercases, folds separators, drops the rest and trims hyphens", () => {
		expect(serviceDnsLabel("Web API")).toBe("web-api");
		expect(serviceDnsLabel("a.b_c/d")).toBe("a-b-c-d");
		expect(serviceDnsLabel("  -shop!- ")).toBe("shop");
		expect(serviceDnsLabel("Плащания")).toBe("");
	});

	it("cuts at 63 before the final trim, so a cut on a hyphen leaves none", () => {
		expect(serviceDnsLabel(`${"a".repeat(62)}-b`)).toBe("a".repeat(62));
		expect(serviceDnsLabel("x".repeat(80))).toHaveLength(63);
	});

	it("uses the hostname when set, else the name", () => {
		expect(servicePublicLabel({ name: "Web", hostname: "shop" })).toBe("shop");
		expect(servicePublicLabel({ name: "Web" })).toBe("web");
		expect(servicePublicLabel({ name: "Web", hostname: null })).toBe("web");
	});

	it("compares domains trimmed, lowercased and without a trailing dot", () => {
		expect(normalizeServiceDomain(" Acme.COM. ")).toBe("acme.com");
		expect(normalizeServiceDomain(null)).toBe("");
	});
});

describe("refineDesignServiceExposure", () => {
	it("accepts public services with DNS on and a domain, and private ones without", () => {
		expect(issues({ dns: DNS, services: [{ name: "web", public: true }, { name: "api", public: true }] })).toEqual([]);
		expect(issues({ dns: { enabled: false }, services: [{ name: "web", public: false }] })).toEqual([]);
	});

	it("(a) refuses a public service when DNS is off, or on without a domain", () => {
		const want = [`services.0.public: ${PUBLIC_SERVICE_NEEDS_DOMAIN_REASON}`];
		// The DNS switch does not decide it: the renderer and migration 0242 key on the domain alone.
		expect(issues({ dns: { enabled: false, domain_name: "acme.com" }, services: [{ name: "web", public: true }] })).toEqual([]);
		expect(issues({ dns: { enabled: true }, services: [{ name: "web", public: true }] })).toEqual(want);
		expect(issues({ dns: { enabled: true, domain_name: " " }, services: [{ name: "web", public: true }] })).toEqual(want);
		expect(issues({ services: [{ name: "web", public: true }] })).toEqual(want);
	});

	it("(b) refuses a second public service on the same label, by hostname or by name", () => {
		expect(
			issues({ dns: DNS, services: [{ name: "web", public: true }, { name: "shop", public: true, hostname: "web" }] }),
		).toEqual([`services.1.hostname: ${PUBLIC_HOSTNAME_DUPLICATE_REASON}`]);
		expect(issues({ dns: DNS, services: [{ name: "Web", public: true }, { name: "web", public: true }] })).toEqual([
			`services.1.name: ${PUBLIC_HOSTNAME_DUPLICATE_REASON}`,
		]);
	});

	it("(b) ignores a private service on the same label", () => {
		expect(issues({ dns: DNS, services: [{ name: "web", public: true }, { name: "web2", hostname: "web", public: false }] })).toEqual([]);
	});

	it("does nothing while `public` is not offered", () => {
		expect(issues({ services: [{ name: "web", public: true }] }, false)).toEqual([]);
	});
});

describe("both design schemas run the rules", () => {
	// A complete valid form (as tests/validations/service-schema.test.ts), so the only issue is ours.
	const form = {
		project: {
			project_name: "my-project",
			environment_stage: "development" as const,
			region: "eu-west-1",
			cloud_identity_id: "660e8400-e29b-41d4-a716-446655440000",
			iac_version: "1.11.4",
		},
		network: { provision_network: true, cidr_block: "10.0.0.0/16", single_nat_gateway: true },
		cluster: {
			cluster_version: "1.32",
			provider_config: { enable_karpenter: true },
			instance_types: ["t3.medium"],
			node_min_size: 2,
			node_max_size: 5,
			node_desired_size: 2,
		},
		repositories: {},
	};
	const service = (name: string, extra: Record<string, unknown>) => ({
		name,
		type: "deployment" as const,
		source: { kind: "image" as const, image: "nginx:1.27" },
		env: [],
		ports: [{ name: "http", container_port: 8080, protocol: "TCP" as const }],
		replicas: 1,
		...extra,
	});

	it("accepts public services with DNS on and a domain", () => {
		const design = { ...form, dns: DNS, services: [service("web", { public: true }), service("api", { public: false })] };
		expect(projectFormSchema.safeParse(design).success).toBe(true);
		expect(designSaveSchema.safeParse(design).success).toBe(true);
	});

	it("refuses a public service with no domain, on the service's path, in both schemas", () => {
		const design = { ...form, dns: { enabled: false }, services: [service("web", { public: true })] };
		for (const schema of [projectFormSchema, designSaveSchema]) {
			const result = schema.safeParse(design);
			expect(result.error?.issues.map((i) => ({ path: i.path, message: i.message }))).toEqual([
				{ path: ["services", 0, "public"], message: PUBLIC_SERVICE_NEEDS_DOMAIN_REASON },
			]);
		}
	});

	it("still lets the save schema go without a cloud account", () => {
		const design = { ...form, project: { ...form.project, cloud_identity_id: "" }, dns: DNS, services: [service("web", { public: true })] };
		expect(designSaveSchema.safeParse(design).success).toBe(true);
	});
});
