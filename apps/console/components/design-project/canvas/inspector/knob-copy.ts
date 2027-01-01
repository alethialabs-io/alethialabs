// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Written copy for the generated settings a person needs, where the template's own words cannot be
// shown (#10855, the round-5 look at #10761).
//
// `template-knobs-section.ts` shows a knob only when its template text reads as a sentence, and
// hides the rest. That rule is right for the long tail and wrong for a handful of settings a person
// would miss: the Kubernetes API allow-list (AWS showed its equivalent, GKE and AKS did not — a
// security control missing on two clouds), a database's storage size, whether deleting a database
// keeps a final snapshot, and node labels, taints and extra pools. Each of those gets its label and
// help here, in plain words, and — where the template's type is a list of objects or a fixed set of
// values — the control a person can use instead of a JSON box or a free-text field.
//
// An entry here is SHOWN whatever the text rules say. It cannot make a knob settable that the
// manifest withholds: `templateKnobFields` still starts from `knobsFor`, so a withheld, typed,
// unreachable or credential knob never reaches this table's lookup.
//
// Keyed `<cloud>:<name>`, or `*:<name>` for a variable every cloud's template declares the same way
// (node labels, taints and extra pools share one type across clouds).

import type { CloudProviderSlug } from "@/lib/cloud-providers";
import type { FieldOption } from "./config-schema";

/** A fixed-value select: the stored values and what each is called. */
interface SelectControl {
	kind: "select";
	options: FieldOption[];
}

/**
 * The control a written knob gets when the generated one would not do.
 *
 *   select       — a string with a fixed set of values (the template's `contains([...])` check).
 *   key-value    — a `map(string)`, typed as `key=value` pairs separated by commas.
 *   taints       — `list(object({ key, value, effect }))`, one row per taint.
 *   cidr-blocks  — `list(object({ cidr_block, display_name }))`, one row per address range.
 *   node-pools   — the extra node pools' `list(object(…))`, one row per pool.
 */
export type KnobCopyControl =
	| SelectControl
	| { kind: "key-value" }
	| { kind: "taints" }
	| { kind: "cidr-blocks" }
	| { kind: "node-pools" };

/** What a person reads for one knob. */
export interface KnobCopy {
	label: string;
	/** One sentence, or null when the label already says it all. */
	help: string | null;
	/** Shown after the label, e.g. "(MB)". */
	unit?: string;
	control?: KnobCopyControl;
}

/** The Kubernetes API allow-list, said the same way on every cloud that has one. */
const API_ALLOW_LIST = "Kubernetes API allowed IP ranges";

const COPY: Readonly<Record<string, KnobCopy>> = {
	// ── who can reach the Kubernetes API ──────────────────────────────────────────────────────
	"aws:cluster_endpoint_public_access_cidrs": {
		label: API_ALLOW_LIST,
		help: "Address ranges (CIDR) that may reach the cluster's public Kubernetes API.",
	},
	"azure:aks_authorized_ip_ranges": {
		label: API_ALLOW_LIST,
		help: "Address ranges (CIDR) that may reach the cluster's Kubernetes API. Empty leaves it open to every address.",
	},
	"gcp:gke_master_authorized_cidr_blocks": {
		label: API_ALLOW_LIST,
		help: "Address ranges (CIDR) that may reach the cluster's Kubernetes API. The default allows every address.",
		control: { kind: "cidr-blocks" },
	},
	"gcp:gke_enable_private_endpoint": {
		label: "Private Kubernetes API only",
		help: "When on, the Kubernetes API is reachable only from private addresses inside the network.",
	},
	"gcp:gke_enable_private_nodes": {
		label: "Private nodes",
		help: "When on, nodes get private addresses only, with no public IP.",
	},

	// ── databases ─────────────────────────────────────────────────────────────────────────────
	"azure:azure_db_storage_mb": {
		label: "Storage size",
		unit: "MB",
		help: "The most storage the database server may use.",
	},
	"aws:rds_skip_final_snapshot": {
		label: "Delete without a final snapshot",
		help: "Off by default: deleting or replacing the database keeps a final snapshot until someone deletes it.",
	},
	"gcp:cloud_sql_edition": {
		label: "Cloud SQL edition",
		help: "Enterprise Plus needs a performance-optimised machine tier.",
		control: {
			kind: "select",
			options: [
				{ value: "ENTERPRISE", label: "Enterprise" },
				{ value: "ENTERPRISE_PLUS", label: "Enterprise Plus" },
			],
		},
	},
	"gcp:cloud_sql_query_insights_enabled": {
		label: "Query insights",
		help: "Per-query latency, load and plans in the Cloud SQL console.",
	},

	// ── cluster upgrades ──────────────────────────────────────────────────────────────────────
	"aws:eks_support_type": {
		label: "EKS support policy",
		help: "Extended keeps a version running past standard support, billed at the extended-support rate.",
		control: {
			kind: "select",
			options: [
				{ value: "STANDARD", label: "Standard" },
				{ value: "EXTENDED", label: "Extended" },
			],
		},
	},
	"azure:aks_automatic_upgrade_channel": {
		label: "Automatic patch upgrades",
		help: "Patch moves the cluster to each new patch of its version inside the maintenance window.",
		control: {
			kind: "select",
			options: [
				{ value: "patch", label: "Patch" },
				{ value: "none", label: "None" },
			],
		},
	},
	"azure:aks_node_os_upgrade_channel": {
		label: "Node OS upgrades",
		help: "How the nodes' operating system is kept up to date inside the maintenance window.",
		control: {
			kind: "select",
			options: [
				{ value: "NodeImage", label: "New node image weekly" },
				{ value: "SecurityPatch", label: "Security patches only" },
				{ value: "Unmanaged", label: "The OS updates itself" },
				{ value: "None", label: "None" },
			],
		},
	},
	"gcp:gke_block_minor_upgrades": {
		label: "Hold minor version upgrades",
		help: "When on, GKE keeps the cluster on its minor version until that version's end of support; patches still arrive.",
	},

	// ── nodes ─────────────────────────────────────────────────────────────────────────────────
	"gcp:gke_disk_type": {
		label: "Node disk type",
		help: "The disk attached to each node.",
		control: {
			kind: "select",
			options: [
				{ value: "pd-standard", label: "Standard persistent disk" },
				{ value: "pd-balanced", label: "Balanced persistent disk" },
				{ value: "pd-ssd", label: "SSD persistent disk" },
				{ value: "hyperdisk-balanced", label: "Hyperdisk Balanced" },
			],
		},
	},
	"aws:karpenter_instance_families": {
		label: "Karpenter instance families",
		help: "EC2 instance families Karpenter may launch, such as c7g or m7g. Empty allows every family.",
	},
	"aws:karpenter_instance_categories": {
		label: "Karpenter instance categories",
		help: "EC2 instance categories Karpenter may launch, such as c, m, r or t. Empty allows every category.",
	},
	"aws:karpenter_capacity_types": {
		label: "Karpenter capacity types",
		help: "Spot, on-demand, or both.",
	},
	"*:node_labels": {
		label: "Node labels",
		help: "Labels on every node, written as key=value and separated by commas. A pool's own label wins for the same key.",
		control: { kind: "key-value" },
	},
	"*:node_taints": {
		label: "Node taints",
		help: "Taints on the nodes of every extra pool; the default pool keeps none. A pool's own taint wins for the same key and effect.",
		control: { kind: "taints" },
	},
	"*:extra_node_pools": {
		label: "Extra node pools",
		help: "Node pools beside the default pool, each with its own machine type and size.",
		control: { kind: "node-pools" },
	},
};

/** The written copy for one knob on one cloud, or null when its generated text stands. */
export function knobCopy(cloud: CloudProviderSlug | string, name: string): KnobCopy | null {
	return COPY[`${cloud}:${name}`] ?? COPY[`*:${name}`] ?? null;
}
