// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Guards for the registry-driven canvas card. The design system is grayscale — a service can't be
// told apart by hue — so the FACTS are the differentiator, and they must be (a) present for every
// kind, (b) bounded (the card renders at most 3), and (c) cloud-HONEST: on a compute-only cloud a
// database is an in-cluster CloudNativePG chart, not a managed service, and the card has to say so.

import { describe, expect, it } from "vitest";
import {
	NODE_REGISTRY,
	type NodeFact,
} from "@/components/design-project/canvas/graph/node-registry";
import type {
	NodeConfig,
	NodeConfigMap,
	NodeKind,
} from "@/components/design-project/canvas/graph/types";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { lodForZoom, LOD_THRESHOLD } from "@/lib/canvas/use-canvas-lod";

const KINDS = Object.keys(NODE_REGISTRY) as NodeKind[];

/** Run a kind's fact builder against its own default config for the given provider. */
function factsFor(kind: NodeKind, provider: CloudProviderSlug): NodeFact[] {
	const def = NODE_REGISTRY[kind];
	const config = def.defaultData(provider) as NodeConfig;
	const build = def.card.facts as (ctx: {
		config: NodeConfig;
		provider: CloudProviderSlug | null;
	}) => NodeFact[];
	return build({ config, provider });
}

/** Queue facts for an explicit config — `factsFor` can only reach a kind's defaults. */
function queueFacts(
	provider: CloudProviderSlug,
	overrides: Partial<NodeConfigMap["queue"]>,
): NodeFact[] {
	const def = NODE_REGISTRY.queue;
	const config = { ...def.defaultData(provider), ...overrides } as NodeConfig;
	const build = def.card.facts as (ctx: {
		config: NodeConfig;
		provider: CloudProviderSlug | null;
	}) => NodeFact[];
	return build({ config, provider });
}

describe("NODE_REGISTRY card spec", () => {
	it("every kind declares a card with a fact builder", () => {
		for (const kind of KINDS) {
			expect(NODE_REGISTRY[kind].card, `${kind} has no card spec`).toBeDefined();
			expect(
				typeof NODE_REGISTRY[kind].card.facts,
				`${kind} has no fact builder`,
			).toBe("function");
		}
	});

	it("facts stay within the card's budget (the renderer shows at most 3)", () => {
		for (const kind of KINDS) {
			for (const provider of ["aws", "gcp", "azure", "alibaba", "hetzner"] as const) {
				const facts = factsFor(kind, provider);
				expect(
					facts.length,
					`${kind} on ${provider} emits ${facts.length} facts; the card renders at most 3`,
				).toBeLessThanOrEqual(3);
			}
		}
	});

	it("every fact carries a label (an unset value is allowed — it renders as a dash)", () => {
		for (const kind of KINDS) {
			for (const fact of factsFor(kind, "aws")) {
				expect(fact.label, `${kind} emitted a fact with no label`).toBeTruthy();
				expect(typeof fact.value).toBe("string");
			}
		}
	});
});

describe("cards are cloud-honest", () => {
	it("a Hetzner database says it runs as CloudNativePG, not a managed service", () => {
		const values = factsFor("database", "hetzner").map((f) => f.value);
		expect(values).toContain("CloudNativePG");
	});

	it("a Hetzner cache is Valkey whatever engine the config carries", () => {
		// The in-cluster chart is Valkey-only; the default config still says "redis".
		expect(NODE_REGISTRY.cache.defaultData("hetzner").engine).toBe("redis");
		const engine = factsFor("cache", "hetzner").find((f) => f.label === "Engine");
		expect(engine?.value).toBe("Valkey");
	});

	it("a Hetzner queue says it runs as RabbitMQ", () => {
		const values = factsFor("queue", "hetzner").map((f) => f.value);
		expect(values).toContain("RabbitMQ");
	});

	// #1812. The inspector's summary was guarded against Alibaba and this card was not, so the same
	// config rendered "Standard" in one place and "FIFO" in the other — over a queue Alibaba builds
	// unordered either way. Both read `carriesOrderedDelivery` now.
	it("an Alibaba queue never says FIFO, however the switch is set", () => {
		const delivery = (provider: CloudProviderSlug) =>
			queueFacts(provider, { ordered: true }).find((f) => f.label === "Delivery")?.value;

		expect(delivery("alibaba")).toBe("standard");
		// The three clouds that carry the switch still say so.
		expect(delivery("aws")).toBe("FIFO");
		expect(delivery("gcp")).toBe("FIFO");
		expect(delivery("azure")).toBe("FIFO");
	});

	it("a managed-cloud database shows capacity, not an in-cluster chart", () => {
		const facts = factsFor("database", "aws");
		expect(facts.map((f) => f.label)).toContain("Capacity");
		expect(facts.map((f) => f.value)).not.toContain("CloudNativePG");
	});
});

describe("card handles mirror the derived edge topology", () => {
	// deriveEdges (lib/canvas/store/derive.ts) links network → cluster → every leaf. The nubs a card draws
	// must match, or an edge lands on a node with nowhere to attach.
	it("the network sources only", () => {
		expect(NODE_REGISTRY.network.card.handles).toEqual({ source: true });
	});

	it("the cluster both sources and targets", () => {
		expect(NODE_REGISTRY.cluster.card.handles).toEqual({ source: true, target: true });
	});

	it("leaves declare no handles and fall back to target-only", () => {
		for (const kind of ["database", "cache", "queue", "topic", "nosql", "bucket"] as const) {
			expect(
				NODE_REGISTRY[kind].card.handles,
				`${kind} should inherit the target-only default`,
			).toBeUndefined();
		}
	});
});

describe("classification drives the card's rule", () => {
	it("BYO charts are external (drawn dashed — not owned by the design)", () => {
		expect(NODE_REGISTRY.chart.classification).toBe("external");
	});

	it("the project is the root anchor", () => {
		expect(NODE_REGISTRY.project.classification).toBe("root");
	});
});

describe("lodForZoom", () => {
	it("sheds detail as the viewport zooms out", () => {
		expect(lodForZoom(0.3)).toBe("glyph");
		expect(lodForZoom(0.7)).toBe("compact");
		expect(lodForZoom(1.2)).toBe("full");
	});

	it("is half-open at each threshold (a boundary zoom picks the richer tier)", () => {
		expect(lodForZoom(LOD_THRESHOLD.glyph - 0.001)).toBe("glyph");
		expect(lodForZoom(LOD_THRESHOLD.glyph)).toBe("compact");
		expect(lodForZoom(LOD_THRESHOLD.compact - 0.001)).toBe("compact");
		expect(lodForZoom(LOD_THRESHOLD.compact)).toBe("full");
	});
});

// ── #1412: a registry card must not describe a service the project doesn't use ─────────────────
describe("registry card facts", () => {
	const facts = (config: Record<string, unknown>) =>
		NODE_REGISTRY.registry.card?.facts?.({
			config: config as never,
			provider: "aws",
		} as never) ?? [];

	it("names the cloud service for the cloud's own registry", () => {
		const labels = facts({ name: "apps", provider_config: {} }).map((f) => f.label);
		expect(labels).toEqual(["Service", "Tags", "Scanning"]);
	});

	// A row set to a connector gets no ECR/AR/ACR repository of its own: it is a pull credential for
	// the connector's registry (the cloud's registry stays beside it, compose.go). Keeping "Service:
	// ECR" would name a repository that does not exist, and Tags/Scanning are ECR/GAR/ACR features
	// the connector's registry ignores.
	it("names the connector and its host once one is selected", () => {
		const out = facts({
			name: "apps",
			provider: "harbor",
			provider_config: { registry_url: "harbor.acme.io" },
		});
		expect(out.map((f) => f.label)).toEqual(["Registry", "Host"]);
		expect(out.find((f) => f.label === "Host")?.value).toBe("harbor.acme.io");
		expect(out.map((f) => f.value)).not.toContain("ECR");
	});

	it("falls back to the Docker Hub namespace when there is no registry_url", () => {
		const out = facts({
			name: "apps",
			provider: "dockerhub",
			provider_config: { namespace: "acme" },
		});
		expect(out.find((f) => f.label === "Host")?.value).toBe("acme");
	});
});
