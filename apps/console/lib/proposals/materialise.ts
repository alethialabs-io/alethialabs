// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Materialising a proposal (spec git-app-pr-loop.md §4.1): the stored proposal is cloud-indifferent
// — the inferred stacks, the detected services and the checked evidence — and this turns it into a
// CHANGESET for one placement. It is a pure function of what is stored plus the price table, so a
// new placement re-materialises without a scan and without a model call.
//
// The changes are exactly what the existing differ produces for a new project: the scans are merged
// into one project form (`mergeScansToFormData`, so two repositories become ONE changeset) and
// diffed against nothing (`diffConfig`). Each change then gets its key, its evidence, its confidence
// and its monthly cost; a decision already taken on a key is carried over.

import { diffConfig } from "@/lib/config-diff";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { type CostItem, computeCostItems } from "@/lib/cost/compute-cost-items";
import { clusterCostMeta } from "@/lib/cost/project-cost";
import { countPublicServices } from "@/lib/cost/service-rates";
import type { RegionPrices } from "@/lib/pricing/region-prices";
import type { InferredNeed } from "@/lib/scanner/schema";
import { mergeScansToFormData, type ScanInput } from "@/lib/scanner/to-project";
import type { ProjectFormData } from "@/lib/validations/project-form.schema";
import type { DesignProposalInference, DesignProposalSource } from "@/types/jsonb.types";
import {
	type ProposalChange,
	type ProposalChangeset,
	type ProposalCost,
	type ProposalEvidence,
	type ProposalPlacement,
	proposalChangeKey,
	proposalNameField,
} from "./contract";

/** The components a project has one of per environment; their key carries no name. */
const SINGLETON_TYPES: ReadonlySet<string> = new Set(["network", "cluster", "dns", "repositories"]);

/**
 * The identity a changeset is shaped with while it has no placement. The form requires one, the
 * changeset never shows it (`placement` is null), and a real placement re-materialises over it.
 */
const UNPLACED_IDENTITY = "unplaced";

/** Everything a changeset is materialised from. */
export interface MaterialiseInput {
	proposalId: string;
	revision: number;
	baseDesignRevision: string | null;
	inferences: readonly DesignProposalInference[];
	sources: readonly DesignProposalSource[];
	evidence: readonly ProposalEvidence[];
	/** Null while no verified cloud account is chosen: the changes are listed without a cost. */
	placement: ProposalPlacement | null;
	/** The cloud the payloads are shaped for when `placement` is null. */
	shapeProvider: CloudProviderSlug;
	/** The live price table for the placement's region, or null to price on the fallback rates. */
	prices: RegionPrices | null;
	/** The changes of the revision being replaced; their decisions carry over by key. */
	previous?: readonly ProposalChange[];
}

/** The path of the Dockerfile of a detected service at `servicePath` ("" is the repository root). */
export function dockerfilePath(servicePath: string): string {
	return servicePath === "" ? "Dockerfile" : `${servicePath.replace(/\/$/, "")}/Dockerfile`;
}

/** Reads a string field of a payload, or undefined. */
function stringField(payload: Record<string, unknown>, field: string): string | undefined {
	const v = payload[field];
	return typeof v === "string" ? v : undefined;
}

/** The evidence entries that back one need from the repository at `repoUrl`. */
function needEvidence(need: InferredNeed, repoUrl: string, evidence: readonly ProposalEvidence[]): ProposalEvidence[] {
	return (need.evidence ?? []).map(
		(claim) =>
			evidence.find((e) => e.repo_url === repoUrl && e.path === claim.path && e.signal === claim.signal) ?? {
				repo_url: repoUrl,
				path: claim.path,
				signal: claim.signal,
				verified: false,
			},
	);
}

/** The evidence for a promoted service: its Dockerfile, as the inference step recorded it. */
function serviceEvidence(payload: Record<string, unknown>, evidence: readonly ProposalEvidence[]): ProposalEvidence[] {
	const source = payload.source;
	if (typeof source !== "object" || source === null) return [];
	const repoUrl = Reflect.get(source, "repo_url");
	const path = Reflect.get(source, "path");
	if (typeof repoUrl !== "string" || typeof path !== "string") return [];
	const file = dockerfilePath(path);
	return evidence.filter((e) => e.repo_url === repoUrl && e.path === file);
}

/** The monthly estimate of a whole form on `provider`, line by line. */
function costItems(form: ProjectFormData, provider: CloudProviderSlug, prices: RegionPrices | null): CostItem[] {
	return computeCostItems(
		{
			instanceTypes: form.cluster.instance_types ?? [],
			nodeSize: form.cluster.node_size ?? null,
			capacityType: form.cluster.capacity_type ?? null,
			nodeDesiredSize: form.cluster.node_desired_size ?? 2,
			singleNatGateway: form.network.single_nat_gateway ?? true,
			databases: form.databases,
			caches: form.caches,
			cloudfrontWaf: false,
			applicationWaf: false,
			nosqlCount: form.nosql_tables.length,
			secretsCount: form.secrets.length,
			publicServices: countPublicServices(form.services, form.dns.domain_name),
		},
		prices,
		clusterCostMeta(provider, provider),
	).items;
}

/**
 * The monthly cost of one change, read from the estimate's line items. The cluster is its nodes and
 * control plane, the network its NAT gateway, a database or cache its own line, a secret its share of
 * the secrets line and a NoSQL table nothing (on-demand). A kind the estimate does not price
 * (queues, topics, services, repositories, DNS) is null, not zero: nothing measured it. So is a
 * kind it does price when this cloud's rate is not known (a line with a null cost).
 */
function changeCost(
	componentType: string,
	name: string | undefined,
	items: readonly CostItem[],
	secrets: { label: string; count: number },
	basis: ProposalCost["basis"],
): ProposalCost | null {
	const sum = (pick: (i: CostItem) => boolean) =>
		items.filter(pick).reduce<number | null>((s, i) => (s === null || i.cost === null ? null : s + i.cost), 0);
	let monthly: number | null;
	switch (componentType) {
		case "cluster":
			monthly = sum((i) => i.label.endsWith(" Nodes") || i.label.endsWith(" Control Plane"));
			break;
		case "network":
			monthly = sum((i) => i.label === "NAT Gateway");
			break;
		case "database":
			monthly = sum((i) => i.label === `DB: ${name || "unnamed"}`);
			break;
		case "cache":
			monthly = sum((i) => i.label === `Cache: ${name || "unnamed"}`);
			break;
		case "secret": {
			const line = items.find((i) => i.label === secrets.label);
			monthly = line?.cost && secrets.count > 0 ? line.cost / secrets.count : 0;
			break;
		}
		case "nosql":
			monthly = 0;
			break;
		default:
			monthly = null;
	}
	return monthly === null ? null : { monthly: Math.round(monthly * 100) / 100, currency: "USD", basis };
}

/**
 * Materialises a stored proposal for a placement (see the file comment). Throws only when the
 * proposal has nothing to materialise (no inferences); the merge itself guarantees a valid form.
 */
export function materialiseChangeset(input: MaterialiseInput): ProposalChangeset {
	const provider = input.placement?.provider ?? input.shapeProvider;
	const scans: ScanInput[] = input.inferences.map((inf) => {
		const src = input.sources.find((s) => s.repo_url === inf.repo_url && s.scan_path === inf.scan_path);
		return { stack: inf.stack, repoUrl: inf.repo_url, ref: src?.ref ?? undefined, services: inf.services };
	});
	const repoOfNeed = new Map<InferredNeed, string>();
	for (const inf of input.inferences) for (const need of inf.stack.needs) repoOfNeed.set(need, inf.repo_url);
	const origins = new Map<string, InferredNeed>();

	const form = mergeScansToFormData(scans, {
		identityId: input.placement?.identity_id ?? UNPLACED_IDENTITY,
		provider,
		region: input.placement?.region,
		onComponent: (kind, name, need) => origins.set(proposalChangeKey(kind, name), need),
	});

	const priced = input.placement !== null;
	const items = priced ? costItems(form, provider, input.prices) : [];
	const secrets = { label: clusterCostMeta(provider, provider).secretsService, count: form.secrets.length };
	// Live only when the table IS a read of AWS's prices: a failed or skipped read answers the
	// built-in rates, marked `source: "fallback"`, and those are labelled as what they are.
	const basis: ProposalCost["basis"] =
		provider === "aws" && input.prices !== null && input.prices.source !== "fallback" ? "live" : "fallback";
	const previous = new Map((input.previous ?? []).map((c) => [c.key, c]));

	const changes = diffConfig(null, form).map((row): ProposalChange => {
		const name = SINGLETON_TYPES.has(row.component_type)
			? undefined
			: stringField(row.payload, proposalNameField(row.component_type));
		const key = proposalChangeKey(row.component_type, name);
		const need = origins.get(key);
		const repoUrl = need ? repoOfNeed.get(need) : undefined;
		// A described need's `repoUrl` is "": its evidence is the description's words, not a file.
		const why =
			need && repoUrl !== undefined
				? needEvidence(need, repoUrl, input.evidence)
				: row.component_type === "service"
					? serviceEvidence(row.payload, input.evidence)
					: [];
		const before = previous.get(key);
		return {
			key,
			op: row.op,
			component_type: row.component_type,
			payload: before?.decision === "edited" ? before.payload : row.payload,
			why,
			confidence: need ? need.confidence : 1,
			cost: priced ? changeCost(row.component_type, name, items, secrets, basis) : null,
			decision: before?.decision ?? "pending",
		};
	});

	return {
		proposal_id: input.proposalId,
		revision: input.revision,
		base_design_revision: input.baseDesignRevision,
		placement: input.placement,
		changes,
	};
}
