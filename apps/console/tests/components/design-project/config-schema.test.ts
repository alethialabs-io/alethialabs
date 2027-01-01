// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inspector's field engine is generic over each kind's config type, so the per-kind
// summary/get/set closures read typed config (no casts). These pin the runtime output of
// those closures — the payoff must behave exactly as before the typing sweep.

import { describe, expect, it } from "vitest";
import {
	CONFIG_SCHEMA,
	getKindConfig,
	NO_CAPABILITIES,
	type FieldCtx,
	type FieldOption,
} from "@/components/design-project/canvas/inspector/config-schema";
import { ADDABLE_KINDS } from "@/components/design-project/canvas/graph/node-registry";
import type { CloudProviderSlug } from "@/lib/cloud-providers";

describe("getKindConfig", () => {
	it("resolves a schema for every addable kind", () => {
		for (const kind of ADDABLE_KINDS) {
			expect(getKindConfig(kind)).toBe(CONFIG_SCHEMA[kind]);
			expect(getKindConfig(kind)?.summary).toBeTypeOf("function");
		}
	});
});

describe("kind summaries", () => {
	const summary = (kind: Parameters<typeof getKindConfig>[0], config: object) =>
		getKindConfig(kind)?.summary(config as Record<string, unknown>, null);

	it("renders each kind's header line from typed config", () => {
		expect(summary("project", { project_name: "My App" })).toBe("My App");
		expect(
			summary("database", {
				engine_family: "postgres",
				min_capacity: 0.5,
				max_capacity: 4,
			}),
		).toBe("PostgreSQL · 0.5–4");
		expect(
			summary("cluster", {
				cluster_version: "1.30",
				node_min_size: 2,
				node_max_size: 5,
			}),
		).toBe("k8s 1.30 · 2–5 nodes");
		expect(summary("cache", { engine: "valkey", node_type: "cache.t3.micro" })).toBe(
			"Valkey · cache.t3.micro",
		);
		expect(summary("network", { provision_network: false, network_id: "vpc-1" })).toBe(
			"vpc-1",
		);
	});

	it("renders the bucket summary from its traits", () => {
		expect(
			summary("bucket", { versioning: true, encryption_enabled: true, public_access: false }),
		).toBe("versioned · encrypted · private");
		expect(
			summary("bucket", { versioning: false, encryption_enabled: false, public_access: true }),
		).toBe("public");
	});

	it("renders the registry summary as the provider's registry service name", () => {
		const registrySummary = (provider: CloudProviderSlug | null, config: object = {}) =>
			getKindConfig("registry")?.summary(
				config as Record<string, unknown>,
				provider,
			);
		expect(registrySummary("aws")).toBe("ECR");
		expect(registrySummary("gcp")).toBe("Artifact Registry");
		expect(registrySummary("azure")).toBe("ACR");
		// No provider yet → fall back to the name.
		expect(registrySummary(null, { name: "apps" })).toBe("apps");
	});

	it("renders the queue summary as Ordered only where ordered delivery is actually built", () => {
		const queueSummary = (provider: CloudProviderSlug | null, config: object = {}) =>
			getKindConfig("queue")?.summary(
				config as Record<string, unknown>,
				provider,
			);
		expect(queueSummary("aws", { ordered: true })).toBe("Ordered · 30s");
		expect(queueSummary("azure", { ordered: true, visibility_timeout: 60 })).toBe(
			"Ordered · 60s",
		);
		expect(queueSummary("gcp", { ordered: false })).toBe("Standard · 30s");
		// Alibaba is a documented exclusion for `queue:ordered` (infra/offer-exclusions.yaml):
		// its queue service takes a `fifo` type and publishes no ordering guarantee, so nothing
		// carries the switch. The card must not print an ordering claim over a queue that will be
		// built standard — that is the difference between a visible gap and a silent one.
		expect(queueSummary("alibaba", { ordered: true })).toBe("Standard · 30s");
	});

	it("renders in-cluster sizing summaries on hetzner (defaults + explicit)", () => {
		const hetzner = (kind: Parameters<typeof getKindConfig>[0], config: object) =>
			getKindConfig(kind)?.summary(config as Record<string, unknown>, "hetzner");
		expect(hetzner("database", { engine_family: "postgres" })).toBe(
			"PostgreSQL · 10 GiB × 1",
		);
		expect(
			hetzner("database", { engine_family: "postgres", storage_gb: 50, replicas: 3 }),
		).toBe("PostgreSQL · 50 GiB × 3");
		expect(hetzner("cache", { engine: "valkey", memory_gb: 4 })).toBe(
			"Valkey · 4 GiB × 1",
		);
		expect(
			hetzner("cache", {
				engine: "valkey",
				memory_gb: 4,
				storage_gb: 32,
				num_cache_nodes: 2,
			}),
		).toBe("Valkey · 32 GiB × 2");
		expect(hetzner("queue", {})).toBe("RabbitMQ · 8 GiB");
		expect(hetzner("queue", { storage_gb: 64 })).toBe("RabbitMQ · 64 GiB");
	});
});

// #1510. The IAM-auth toggle used to be offered on every cloud × engine, including cells that
// silently handed the database a password instead. It is now gated — DISABLED with the reason, not
// hidden, because keyless is a thing people come looking for and an option that just isn't there
// reads as a bug. The reason strings come from `keylessCells` in packages/core/manifests/keyless.go
// via a generated mirror, so these match on substance rather than pinning whole sentences.
describe("keyless IAM-auth gate (unavailableWhen)", () => {
	const field = getKindConfig("database")
		?.sections.flatMap((s) => s.fields)
		.find((f) => f.key === "iam_auth");

	/** Why `iam_auth` can't be honored on this cell, or null when it can. */
	const unavailable = (
		provider: CloudProviderSlug | null,
		config: Record<string, unknown> = {},
	) => {
		expect(field).toBeDefined();
		const ctx: FieldCtx = { provider, config, caps: NO_CAPABILITIES };
		return field?.unavailableWhen?.(config, ctx) ?? null;
	};

	it("offers keyless on every cell the renderer can build", () => {
		for (const provider of ["aws", "gcp", "azure"] as const) {
			for (const engine_family of ["postgres", "mysql"] as const) {
				expect(unavailable(provider, { engine_family })).toBeNull();
			}
		}
	});

	it("withholds it WITH a reason where the cloud has no identity plane", () => {
		expect(unavailable("hetzner", { engine_family: "postgres" })).toMatch(
			/CloudNativePG/,
		);
		expect(unavailable("alibaba", { engine_family: "postgres" })).toMatch(
			/control plane/,
		);
		expect(unavailable("alibaba", { engine_family: "mysql" })).toMatch(
			/control plane/,
		);
	});

	it("reads the engine the same way the renderer does", () => {
		// No engine set at all has always meant Postgres (the Go resolver agrees).
		expect(unavailable("hetzner", {})).toMatch(/CloudNativePG/);
		// …and the legacy concrete `engine` column still resolves to a family.
		expect(unavailable("aws", { engine: "aurora-mysql" })).toBeNull();
	});

	it("leaves the no-cloud-yet case to requiresProvider, so one question has one owner", () => {
		expect(unavailable(null, { engine_family: "postgres" })).toBeNull();
		expect(field?.requiresProvider).toBe(true);
	});

	it("gates rather than hides — the Security section still renders everywhere", () => {
		// A `visibleWhen` here would empty the section on Hetzner with nothing to explain why.
		expect(field?.visibleWhen).toBeUndefined();
	});
});

// #1841. The WAF switch used to be offered on every cloud, including Alibaba, where the template
// bought an ACCOUNT-level WAF 3.0 instance a project cannot safely own — destroying one project
// would release the firewall of every other project in the account. The offer is withdrawn, and the
// switch is gated the same way `iam_auth` is: disabled with the reason, never hidden.
describe("application WAF gate (unavailableWhen)", () => {
	const field = getKindConfig("dns")
		?.sections.flatMap((s) => s.fields)
		.find((f) => f.key === "waf_enabled");

	/** Why the WAF switch can't be honored on this cloud, or null when it can. */
	const unavailable = (provider: CloudProviderSlug | null) => {
		expect(field).toBeDefined();
		const config: Record<string, unknown> = {};
		const ctx: FieldCtx = { provider, config, caps: NO_CAPABILITIES };
		return field?.unavailableWhen?.(config, ctx) ?? null;
	};

	it("offers the WAF on every cloud whose template builds one", () => {
		for (const provider of ["aws", "gcp", "azure"] as const) {
			expect(unavailable(provider)).toBeNull();
		}
	});

	it("withholds it on alibaba, naming the account-level purchase", () => {
		expect(unavailable("alibaba")).toMatch(/account-level purchase/);
	});

	it("leaves the no-cloud-yet case to requiresProvider, so one question has one owner", () => {
		expect(unavailable(null)).toBeNull();
		expect(field?.requiresProvider).toBe(true);
	});

	// Load-bearing beyond the render: `visibleWhen` would drop alibaba out of `offeredOn` in the
	// generated offer surface, and the offer-parity guard iterates `offeredOn` — so the
	// `dns:waf_enabled` / alibaba exclusion would match nothing and the public matrix would print
	// `·` (not offered) in place of `—` (documented exclusion).
	it("gates rather than hides, which is what keeps the exclusion measurable", () => {
		expect(field?.visibleWhen).toBeUndefined();
	});
});

describe("provider-gated field visibility (hetzner in-cluster sizing)", () => {
	/** Effective visibility of `key` on `kind` for a provider (default: visible). */
	const visible = (
		kind: Parameters<typeof getKindConfig>[0],
		key: string,
		provider: CloudProviderSlug | null,
		config: Record<string, unknown> = {},
	) => {
		const field = getKindConfig(kind)
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === key);
		expect(field).toBeDefined();
		const ctx: FieldCtx = { provider, config, caps: NO_CAPABILITIES };
		return !field?.visibleWhen || field.visibleWhen(config, ctx);
	};

	it("shows the cluster capacity type on every cloud that maps Spot, and on hetzner only while it still says spot (#5315)", () => {
		for (const provider of ["aws", "gcp", "azure", "alibaba"] as const) {
			expect(visible("cluster", "capacity_type", provider)).toBe(true);
		}
		expect(visible("cluster", "capacity_type", "hetzner")).toBe(false);
		// A cluster moved onto hetzner keeps the control, so the refusal ValidateConfig raises can be fixed here.
		expect(visible("cluster", "capacity_type", "hetzner", { capacity_type: "spot" })).toBe(true);
	});

	it("shows storage_gb/replicas only on hetzner", () => {
		expect(visible("database", "storage_gb", "hetzner")).toBe(true);
		expect(visible("database", "replicas", "hetzner")).toBe(true);
		expect(visible("cache", "storage_gb", "hetzner")).toBe(true);
		expect(visible("queue", "storage_gb", "hetzner")).toBe(true);
		expect(visible("database", "storage_gb", "aws")).toBe(false);
		expect(visible("database", "replicas", "aws")).toBe(false);
		expect(visible("cache", "storage_gb", "gcp")).toBe(false);
		expect(visible("queue", "storage_gb", null)).toBe(false);
	});

	it("hides the managed-cloud knobs on hetzner", () => {
		// ACU-style serverless capacity is meaningless for CloudNativePG.
		expect(visible("database", "min_capacity", "hetzner")).toBe(false);
		expect(visible("database", "max_capacity", "hetzner")).toBe(false);
		expect(visible("database", "min_capacity", "aws")).toBe(true);
		// Cache SKUs / Multi-AZ and SQS-isms have no in-cluster equivalent.
		expect(visible("cache", "node_type", "hetzner")).toBe(false);
		expect(visible("cache", "multi_az", "hetzner")).toBe(false);
		expect(visible("cache", "node_type", "aws")).toBe(true);
		expect(visible("queue", "visibility_timeout", "hetzner")).toBe(false);
		expect(visible("queue", "ordered", "hetzner")).toBe(false);
		expect(visible("queue", "visibility_timeout", "azure")).toBe(true);
	});

	it("filters the database engine options to postgres on hetzner", () => {
		const field = getKindConfig("database")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === "engine_family");
		const resolveOptions = (provider: CloudProviderSlug): FieldOption[] => {
			const options = field?.options;
			return typeof options === "function"
				? options({ provider, config: {}, caps: NO_CAPABILITIES })
				: (options ?? []);
		};
		expect(resolveOptions("hetzner").map((o) => o.value)).toEqual(["postgres"]);
		expect(resolveOptions("aws").map((o) => o.value)).toEqual([
			"postgres",
			"mysql",
		]);
	});

	it("filters the cache engine options to valkey on hetzner (the chart always deploys Valkey)", () => {
		const field = getKindConfig("cache")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === "engine");
		const resolveOptions = (provider: CloudProviderSlug): FieldOption[] => {
			const options = field?.options;
			return typeof options === "function"
				? options({ provider, config: {}, caps: NO_CAPABILITIES })
				: (options ?? []);
		};
		expect(resolveOptions("hetzner").map((o) => o.value)).toEqual(["valkey"]);
		expect(resolveOptions("aws").map((o) => o.value)).toEqual([
			"redis",
			"valkey",
		]);
	});

	it("says Valkey in the hetzner cache summary even for a legacy engine:'redis' config", () => {
		expect(
			getKindConfig("cache")?.summary(
				{ engine: "redis", storage_gb: 16, num_cache_nodes: 2 },
				"hetzner",
			),
		).toBe("Valkey · 16 GiB × 2");
		// Managed clouds keep the honest Redis label.
		expect(
			getKindConfig("cache")?.summary(
				{ engine: "redis", node_type: "cache.t3.micro" },
				"aws",
			),
		).toBe("Redis · cache.t3.micro");
	});

	it("marks the nullable in-cluster sizing fields optional (clear → null, not 0)", () => {
		const optionalOf = (kind: "database" | "cache" | "queue", key: string) =>
			getKindConfig(kind)
				?.sections.flatMap((s) => s.fields)
				.find((f) => f.key === key)?.optional;
		expect(optionalOf("database", "storage_gb")).toBe(true);
		expect(optionalOf("database", "replicas")).toBe(true);
		expect(optionalOf("cache", "storage_gb")).toBe(true);
		expect(optionalOf("queue", "storage_gb")).toBe(true);
		// Required numbers keep the legacy clear→0 behavior.
		expect(optionalOf("database", "port")).toBeUndefined();
		expect(optionalOf("cache", "num_cache_nodes")).toBeUndefined();
	});
});

describe("per-cloud node-disk floor (#1972)", () => {
	const field = getKindConfig("cluster")
		?.sections.flatMap((s) => s.fields)
		.find((f) => f.key === "node_disk_size_gb");
	const ctx = (provider: CloudProviderSlug | null): FieldCtx => ({
		provider,
		config: {},
		caps: NO_CAPABILITIES,
	});
	const minFor = (provider: CloudProviderSlug | null) =>
		typeof field?.min === "function" ? field.min(ctx(provider)) : field?.min;
	const placeholderFor = (provider: CloudProviderSlug | null) =>
		typeof field?.placeholder === "function"
			? field.placeholder(ctx(provider))
			: field?.placeholder;

	it("resolves each cloud's own floor — Azure's 30 GB OS-disk minimum, 20 elsewhere", () => {
		// 30 is the number the single cross-cloud `min: 20` undershot: 24 GB on an Azure project
		// passed the inspector, saved cleanly, and was refused at plan (#1971's backstop).
		expect(minFor("azure")).toBe(30);
		expect(minFor("aws")).toBe(20);
		expect(minFor("gcp")).toBe(20);
		expect(minFor("alibaba")).toBe(20);
		// No provider chosen yet → the permissive 20; the Go floor still backstops the save.
		expect(minFor(null)).toBe(20);
	});

	it("hints the cloud's template default and floor instead of a hand-written list", () => {
		expect(placeholderFor("azure")).toBe("default 100 · min 30");
		expect(placeholderFor("aws")).toBe("default 50 · min 20");
		expect(placeholderFor("alibaba")).toBe("default 40 · min 20");
		expect(placeholderFor(null)).toBe("per-cloud default");
	});

	it("does not render on hetzner — a server's disk comes with its server type", () => {
		// A deliberate absence (visibleWhen), not an unavailable control: the carriage board's
		// `cluster.node_disk_size_gb / hetzner` exclusion and TestNodeDiskFloorsMatchTemplates
		// both pin that hetzner has no disk knob at all.
		expect(field?.visibleWhen?.({}, ctx("hetzner"))).toBe(false);
		expect(field?.visibleWhen?.({}, ctx("azure"))).toBe(true);
		expect(field?.visibleWhen?.({}, ctx(null))).toBe(true);
	});
});

describe("field get/set escape hatches", () => {
	it("reads and writes the cluster instance type through the first array slot", () => {
		const field = getKindConfig("cluster")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === "instance_types");
		expect(field?.get?.({ instance_types: ["m5.large"] })).toBe("m5.large");
		// One writer (#5267): pinning a type clears node_size in the SAME patch. toStrictEqual,
		// because toEqual would also pass on a patch that never named node_size at all.
		expect(
			field?.set?.("m5.xlarge", { node_size: { vcpu: 4, memory_gb: 16 } }),
		).toStrictEqual({ instance_types: ["m5.xlarge"], node_size: undefined });
	});

	it("clears the pinned instance type when the portable size is set, from either control", () => {
		const fields = getKindConfig("cluster")?.sections.flatMap((s) => s.fields) ?? [];
		const vcpu = fields.find((f) => f.key === "node_size_vcpu");
		const memory = fields.find((f) => f.key === "node_size_memory");
		const pinned = { instance_types: ["t3.large"] };
		expect(vcpu?.set?.(4, pinned)).toStrictEqual({
			node_size: { vcpu: 4, memory_gb: 8 },
			instance_types: [],
		});
		expect(memory?.set?.(32, pinned)).toStrictEqual({
			node_size: { vcpu: 2, memory_gb: 32 },
			instance_types: [],
		});
		// Emptying the size is not choosing a machine type: it clears only the size.
		expect(vcpu?.set?.(null, pinned)).toStrictEqual({ node_size: undefined });
	});

	it("normalizes the bucket name to S3-safe characters via the transform", () => {
		const field = getKindConfig("bucket")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === "name");
		expect(field?.transform?.("My Assets_2")).toBe("myassets2");
		expect(field?.transform?.("static-files")).toBe("static-files");
	});

	it("round-trips bucket CORS origins through the comma-separated text field", () => {
		const field = getKindConfig("bucket")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === "cors_origins");
		expect(field?.get?.({ cors_origins: ["https://a.com", "https://b.com"] })).toBe(
			"https://a.com, https://b.com",
		);
		expect(field?.set?.("https://a.com, https://b.com,", {})).toEqual({
			cors_origins: ["https://a.com", "https://b.com"],
		});
	});

	// The two registry switches are typed columns since #1811, not `provider_config` keys — so the
	// setter writes ONE field and touches nobody's bag, and the getter defaults to TRUE rather than
	// false. That default is the whole point: it is what every template already builds, and reading
	// an unset row as `false` would show an existing registry as "mutable, unscanned" and then, now
	// that the switch is carried, build it that way.
	it("reads and writes the registry switches as their own fields, defaulting to on", () => {
		const field = getKindConfig("registry")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === "immutable_tags");
		expect(field?.get?.({ immutable_tags: false })).toBe(false);
		expect(field?.get?.({ immutable_tags: true })).toBe(true);
		expect(field?.get?.({})).toBe(true);
		expect(field?.set?.(true, { name: "apps", provider_config: { namespace: "acme" } })).toEqual({
			immutable_tags: true,
		});
	});
});

describe("service config (W1)", () => {
	const field = (key: string) =>
		getKindConfig("service")
			?.sections.flatMap((s) => s.fields)
			.find((f) => f.key === key);
	const repoCfg = {
		type: "deployment",
		replicas: 2,
		source: { kind: "repo", repo_url: "https://github.com/acme/api.git", path: "." },
	};
	const imageCfg = {
		type: "job",
		replicas: 1,
		source: { kind: "image", image: "ghcr.io/org/api:1.4.0" },
	};
	const visible = (key: string, config: Record<string, unknown>) => {
		const f = field(key);
		const ctx: FieldCtx = { provider: null, config, caps: NO_CAPABILITIES };
		return !f?.visibleWhen || f.visibleWhen(config, ctx);
	};

	it("summarizes from type · replicas · source basename (repo and image); a job has no replicas (#10855)", () => {
		const summary = (config: object) =>
			getKindConfig("service")?.summary(config as Record<string, unknown>, null);
		expect(summary(repoCfg)).toBe("Deployment · 2 replicas · api");
		expect(summary({ ...repoCfg, replicas: 1 })).toBe("Deployment · 1 replica · api");
		expect(summary(imageCfg)).toBe("Job · api:1.4.0");
	});

	it("swaps the source discriminated union when the kind radio changes", () => {
		expect(field("source_kind")?.get?.(repoCfg)).toBe("repo");
		expect(field("source_kind")?.set?.("image", repoCfg)).toEqual({
			source: { kind: "image", image: "" },
		});
		expect(field("source_kind")?.set?.("repo", imageCfg)).toEqual({
			source: { kind: "repo", repo_url: "", path: "" },
		});
	});

	it("reads/writes repo_url and image only within their own branch", () => {
		expect(field("repo_url")?.get?.(repoCfg)).toBe("https://github.com/acme/api.git");
		// Reading the wrong branch is empty, never a crash on the missing union arm.
		expect(field("repo_url")?.get?.(imageCfg)).toBe("");
		expect(field("image")?.get?.(imageCfg)).toBe("ghcr.io/org/api:1.4.0");
		expect(field("repo_url")?.set?.("https://x/y", repoCfg)).toEqual({
			source: { kind: "repo", repo_url: "https://x/y", path: "." },
		});
	});

	it("shows repo + build fields only for a repo source, image field only for an image", () => {
		expect(visible("repo_url", repoCfg)).toBe(true);
		expect(visible("repo_url", imageCfg)).toBe(false);
		expect(visible("build_dockerfile", repoCfg)).toBe(true);
		expect(visible("build_dockerfile", imageCfg)).toBe(false);
		expect(visible("image", imageCfg)).toBe(true);
		expect(visible("image", repoCfg)).toBe(false);
	});

	it("round-trips nested resource requests/limits without clobbering siblings", () => {
		expect(field("requests_cpu")?.set?.("100m", {})).toEqual({
			resources: { requests: { cpu: "100m", memory: "" }, limits: { cpu: "", memory: "" } },
		});
		const cfg = {
			resources: {
				requests: { cpu: "100m", memory: "128Mi" },
				limits: { cpu: "500m", memory: "512Mi" },
			},
		};
		expect(field("requests_memory")?.get?.(cfg)).toBe("128Mi");
		expect(field("limits_cpu")?.set?.("1", cfg)).toEqual({
			resources: {
				requests: { cpu: "100m", memory: "128Mi" },
				limits: { cpu: "1", memory: "512Mi" },
			},
		});
	});

	it("toggles the optional probe and reveals the http path only for an http probe", () => {
		expect(field("probe_enabled")?.get?.({})).toBe(false);
		expect(field("probe_enabled")?.set?.(true, {})).toEqual({
			probe: { type: "http", port: 8080 },
		});
		expect(
			field("probe_enabled")?.set?.(false, { probe: { type: "http", port: 8080 } }),
		).toEqual({ probe: null });
		expect(visible("probe_path", { probe: { type: "http", port: 8080 } })).toBe(true);
		expect(visible("probe_path", { probe: { type: "tcp", port: 8080 } })).toBe(false);
	});

	it("hides replicas and the health check on a job or cron job, keeping what is stored (#10681)", () => {
		const probe = { type: "http", path: "/healthz", port: 8080 };
		for (const key of ["replicas", "probe_enabled", "probe_type", "probe_path", "probe_port"]) {
			expect(visible(key, { type: "deployment", replicas: 2, probe })).toBe(true);
			expect(visible(key, { replicas: 2, probe })).toBe(true);
			expect(visible(key, { type: "job", replicas: 2, probe })).toBe(false);
			expect(visible(key, { type: "cronjob", replicas: 2, probe })).toBe(false);
		}
		// Hidden, not cleared: the stored values still read back.
		expect(field("probe_enabled")?.get?.({ type: "job", probe })).toBe(true);
		expect(field("probe_path")?.get?.({ type: "job", probe })).toBe("/healthz");
	});

	it("edits backing-infra bindings through the dedicated bindings field type", () => {
		const bindings = field("bindings");
		expect(bindings?.type).toBe("bindings");
		expect(
			bindings?.get?.({
				bindings: [{ target: { kind: "database", name: "orders-db" }, inject: [] }],
			}),
		).toEqual([{ target: { kind: "database", name: "orders-db" }, inject: [] }]);
		expect(bindings?.set?.([], {})).toEqual({ bindings: [] });
	});
});

// ── #1412: a pluggable registry replaces the cloud's, so native-only surfaces must step aside ──
describe("registry connector selection", () => {
	const fieldsOf = (config: Record<string, unknown>) =>
		CONFIG_SCHEMA.registry!.sections
			.flatMap((sec) => sec.fields)
			.filter((f) => !f.visibleWhen || f.visibleWhen(config as never, { provider: "aws" } as never))
			.map((f) => f.key);

	it("shows the ECR/GAR/ACR knobs for the cloud's own registry", () => {
		const keys = fieldsOf({ name: "apps" });
		expect(keys).toContain("immutable_tags");
		expect(keys).toContain("vulnerability_scanning");
	});

	// They are cloud-registry features. Leaving them visible for Docker Hub would imply we can set
	// them on someone else's registry.
	it("hides them once a connector is selected", () => {
		const keys = fieldsOf({ name: "apps", provider: "dockerhub" });
		expect(keys).not.toContain("immutable_tags");
		expect(keys).not.toContain("vulnerability_scanning");
		// The connector itself is chosen in the environment-settings sheet, not here — it is
		// per-environment (dominantProvider collapses all rows), so it is deliberately NOT a field on
		// the individual card's inspector. The card's facts are what surface it.
		expect(keys).not.toContain("provider");
	});
});

// ── #1412: the DNS provider is chosen on the dns node's own inspector ──────────────────────────
describe("dns connector selection", () => {
	const dnsFields = CONFIG_SCHEMA.dns!.sections.flatMap((sec) => sec.fields);

	it("offers a dns connector field", () => {
		const field = dnsFields.find((f) => f.key === "provider");
		expect(field?.type).toBe("connector");
		expect(field?.category).toBe("dns");
	});

	// project_dns.zone_id is a column with its own field; Cloudflare declares a zone_id knob too.
	// Two inputs for one concept writing to two places is worse than either — the column wins.
	it("suppresses the connector's duplicate zone_id knob", () => {
		const field = dnsFields.find((f) => f.key === "provider");
		expect(field?.hiddenKnobs?.({ key: "zone_id", label: "Zone ID", type: "text" })).toBe(true);
		expect(field?.hiddenKnobs?.({ key: "proxied", label: "Proxied", type: "boolean" })).toBe(false);
	});

	it("keeps the column-backed zone field", () => {
		expect(dnsFields.map((f) => f.key)).toContain("zone_id");
	});
});

describe("cluster capacity type (#5315)", () => {
	const field = getKindConfig("cluster")
		?.sections.flatMap((s) => s.fields)
		.find((f) => f.key === "capacity_type");
	const ctx = (provider: CloudProviderSlug, config: Record<string, unknown> = {}): FieldCtx => ({
		provider,
		config,
		caps: NO_CAPABILITIES,
	});
	const spotNote = (provider: CloudProviderSlug): string | undefined => {
		const options = field?.options;
		const resolved = typeof options === "function" ? options(ctx(provider)) : options;
		return resolved?.find((o) => o.value === "spot")?.description;
	};

	it("says on azure that Spot is a separate worker pool and the system pool stays on-demand", () => {
		expect(spotNote("azure")).toMatch(/separate Spot worker pool/);
		expect(spotNote("azure")).toMatch(/system pool on Spot/);
		expect(spotNote("aws")).not.toMatch(/worker pool/);
		expect(spotNote("gcp")).toMatch(/Google Cloud/);
		expect(spotNote("alibaba")).toMatch(/Alibaba Cloud/);
	});

	it("is unavailable on GKE Autopilot, except while it says spot so it can be changed", () => {
		const autopilot = { provider_config: { enable_autopilot: true } };
		expect(field?.unavailableWhen?.(autopilot, ctx("gcp", autopilot))).toMatch(/Autopilot/);
		const stuck = { ...autopilot, capacity_type: "spot" };
		expect(field?.unavailableWhen?.(stuck, ctx("gcp", stuck))).toBeNull();
		expect(field?.unavailableWhen?.({}, ctx("gcp"))).toBeNull();
	});

	it("reads a Spot knob set by hand before the field owned it, rather than showing On-demand", () => {
		expect(field?.get?.({ provider_config: { gke_spot: true } })).toBe("spot");
		expect(field?.get?.({ provider_config: { aks_spot_enabled: true } })).toBe("spot");
		expect(field?.get?.({ provider_config: { ack_node_capacity_type: "SpotAsPriceGo" } })).toBe("spot");
		expect(field?.get?.({ provider_config: { ack_node_capacity_type: "NoSpot" } })).toBe("on_demand");
		// The column wins once set.
		expect(field?.get?.({ capacity_type: "on_demand", provider_config: { gke_spot: true } })).toBe("on_demand");
	});
});

// The serverless capacity range is read by the AWS and Alibaba templates only. On Azure and GCP it
// was shown and read by nothing; it is now withdrawn there with the reason, still visible, so the
// cells in infra/config-carriage-exclusions.yaml keep matching a real offer.
describe("database capacity range", () => {
	const fields = getKindConfig("database")?.sections.flatMap((s) => s.fields) ?? [];
	const reason = (key: string, provider: CloudProviderSlug) => {
		const f = fields.find((x) => x.key === key);
		const ctx: FieldCtx = { provider, config: {}, caps: NO_CAPABILITIES };
		return f?.unavailableWhen?.({}, ctx) ?? null;
	};

	it.each(["min_capacity", "max_capacity"])("withdraws %s on Azure and GCP with the reason", (key) => {
		expect(reason(key, "azure")).toMatch(/Flexible Server run on a compute size you choose/);
		expect(reason(key, "gcp")).toMatch(/Cloud SQL runs on a machine type you choose/);
	});

	it.each(["min_capacity", "max_capacity"])("offers %s on AWS and Alibaba, whose templates read it", (key) => {
		expect(reason(key, "aws")).toBeNull();
		expect(reason(key, "alibaba")).toBeNull();
	});
});
