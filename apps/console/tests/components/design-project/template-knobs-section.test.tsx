// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The generated "Advanced" section — every template variable a component can still set on a cloud,
// rendered from the manifest and written back into `provider_config`.
//
// Two properties carry the whole feature, and both are the kind that pass by accident if nobody
// pins them:
//
//   1. UNSETTING DELETES THE KEY. `provider_config.foo = null` is not "the template's default", it
//      is an override to null — a different apply, produced by a control that looked empty.
//   2. A KNOB THE MANIFEST EXCLUDES NEVER RENDERS. `typed` means the canvas already collects that
//      value through a real column, and a second generic control beside it is two writers of one
//      value where which one wins is a detail of the merge.
//
// The fixtures are the REAL manifest rather than a hand-made one, deliberately: a mocked knob shape
// is not the wire shape, and the thing under test is precisely the mapping from what the generator
// emits onto a control.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigFields } from "@/components/design-project/canvas/inspector/config-fields";
import {
	getKindConfig,
	NO_CAPABILITIES,
	type FieldDef,
} from "@/components/design-project/canvas/inspector/config-schema";
import { validateNodeConfig } from "@/components/design-project/canvas/inspector/node-validation";
import {
	CREDENTIAL_KEEP,
	KNOB_UNSET,
	hiddenTemplateKnobs,
	knobControl,
	knobEngine,
	knobField,
	knobFieldKey,
	knobHiddenReason,
	knobLabel,
	labelReadsRaw,
	templateKnobFields,
} from "@/components/design-project/canvas/inspector/template-knobs-section";
import {
	TEMPLATE_KNOBS,
	isCredentialKnob,
	knobsFor,
	type TemplateKnob,
	withheldCredentialKnobs,
} from "@/lib/cloud-providers/template-knobs";
import { useInspectorPrefsStore } from "@/lib/stores/use-inspector-prefs-store";
import type { NodeKind } from "@/components/design-project/canvas/graph/types";

/**
 * The generated field for one knob — the section's own when it is shown, else the control
 * `knobField` builds for it (a hidden knob's read/write rules still hold for a value stored before)
 * — or a failure naming the knob that has gone missing from the manifest.
 */
function fieldFor(kind: NodeKind, name: string): FieldDef {
	const shown = templateKnobFields("aws", kind).find((f) => f.key === `knob:${name}`);
	if (shown) return shown;
	const knob = knobsFor("aws", kind).find((k) => k.name === name);
	if (!knob) throw new Error(`no generated field for aws ${kind}.${name}`);
	return knobField(knob);
}

/** A field's `get`, or a failure — every knob field must read through the escape hatch. */
function readField(field: FieldDef, config: Record<string, unknown>): unknown {
	if (!field.get) throw new Error(`${field.key} has no get()`);
	return field.get(config);
}

/** A field's `set`, or a failure — every knob field must write through the escape hatch. */
function writeField(
	field: FieldDef,
	value: unknown,
	config: Record<string, unknown>,
): Partial<Record<string, unknown>> {
	if (!field.set) throw new Error(`${field.key} has no set()`);
	return field.set(value, config);
}

/** The `provider_config` a `set` patch would commit. */
function patched(patch: Partial<Record<string, unknown>>): Record<string, unknown> {
	const next = patch.provider_config;
	if (typeof next !== "object" || next === null || Array.isArray(next)) {
		throw new Error("patch did not carry a provider_config object");
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(next)) out[k] = v;
	return out;
}

beforeEach(() => {
	useInspectorPrefsStore.setState({ openSections: {}, tab: {} });
});

describe("a knob's type picks its control", () => {
	it("string → a monospace text field", () => {
		const field = fieldFor("cluster", "eks_ami_type");
		expect(field.type).toBe("text");
		expect(field.mono).toBe(true);
	});

	it("number → a numeric field that stores a real number, not the text you typed", () => {
		const field = fieldFor("cluster", "eks_volume_iops");
		expect(field.type).toBe("text");
		expect(patched(writeField(field, "3000", {}))).toEqual({ eks_volume_iops: 3000 });
	});

	it("bool → three states, because a knob has three and a switch has two", () => {
		const field = fieldFor("cluster", "ec2_spot_service_role");
		expect(field.type).toBe("select");
		expect(Array.isArray(field.options) ? field.options.map((o) => o.value) : []).toEqual([
			KNOB_UNSET,
			"true",
			"false",
		]);
	});

	it("list(string) → a row editor", () => {
		expect(fieldFor("cluster", "cluster_endpoint_public_access_cidrs").type).toBe("list");
	});

	it("list(object(…)) → JSON, never a string-row editor that would read it as zero rows", () => {
		const field = fieldFor("database", "rds_cluster_parameters");
		expect(field.type).toBe("text");
		expect(knobControl(knobsFor("aws", "database").filter((k) => k.name === "rds_cluster_parameters")[0])).toBe("json");
	});

	it("object and any → JSON", () => {
		expect(fieldFor("cluster", "eks_access_entries").type).toBe("text");
	});

	it("shows the template's own default in the box, so you can see what you are overriding", () => {
		const field = fieldFor("cluster", "eks_ami_type");
		expect(field.placeholder).toBe("BOTTLEROCKET_x86_64");
	});
});

describe("a change writes provider_config[name]", () => {
	it("a text knob", () => {
		expect(patched(writeField(fieldFor("database", "rds_default_username"), "svc", {}))).toEqual({
			rds_default_username: "svc",
		});
	});

	it("a bool knob writes a boolean, not the option's string", () => {
		const field = fieldFor("cluster", "ec2_spot_service_role");
		expect(patched(writeField(field, "true", {}))).toEqual({ ec2_spot_service_role: true });
		expect(patched(writeField(field, "false", {}))).toEqual({ ec2_spot_service_role: false });
	});

	it("a list knob writes the rows", () => {
		const field = fieldFor("cluster", "cluster_endpoint_public_access_cidrs");
		expect(patched(writeField(field, ["10.0.0.0/8"], {}))).toEqual({
			cluster_endpoint_public_access_cidrs: ["10.0.0.0/8"],
		});
	});

	it("a JSON knob parses what was typed", () => {
		const field = fieldFor("database", "rds_cluster_parameters");
		expect(patched(writeField(field, '[{"name":"timezone","value":"UTC"}]', {}))).toEqual({
			rds_cluster_parameters: [{ name: "timezone", value: "UTC" }],
		});
	});

	it("keeps the other knobs alongside it", () => {
		const field = fieldFor("cluster", "eks_ami_type");
		const patch = writeField(field, "AL2023_x86_64_STANDARD", {
			provider_config: { eks_volume_type: "gp3" },
		});
		expect(patched(patch)).toEqual({
			eks_volume_type: "gp3",
			eks_ami_type: "AL2023_x86_64_STANDARD",
		});
	});

	it("reads back what is stored", () => {
		const field = fieldFor("cluster", "eks_ami_type");
		expect(readField(field, { provider_config: { eks_ami_type: "BOTTLEROCKET_x86_64" } })).toBe(
			"BOTTLEROCKET_x86_64",
		);
	});
});

describe("unsetting DELETES the key — it never writes null or an empty value", () => {
	const stored = () => ({ provider_config: { eks_ami_type: "AL2", eks_volume_type: "gp3" } });

	it("clearing a text field", () => {
		const patch = writeField(fieldFor("cluster", "eks_ami_type"), "", stored());
		expect(patched(patch)).toEqual({ eks_volume_type: "gp3" });
		expect("eks_ami_type" in patched(patch)).toBe(false);
	});

	it("clearing a number field", () => {
		const patch = writeField(fieldFor("cluster", "eks_volume_iops"), "", {
			provider_config: { eks_volume_iops: 3000 },
		});
		expect(patched(patch)).toEqual({});
	});

	it("choosing the template default on a bool", () => {
		const patch = writeField(fieldFor("cluster", "ec2_spot_service_role"), KNOB_UNSET, {
			provider_config: { ec2_spot_service_role: true },
		});
		expect(patched(patch)).toEqual({});
	});

	it("removing every row of a list", () => {
		const patch = writeField(fieldFor("cluster", "eks_kms_key_users"), [], {
			provider_config: { eks_kms_key_users: ["arn:aws:iam::1:user/a"] },
		});
		expect(patched(patch)).toEqual({});
	});

	it("emptying a JSON field", () => {
		const patch = writeField(fieldFor("database", "rds_cluster_parameters"), "  ", {
			provider_config: { rds_cluster_parameters: [{ name: "a", value: "b" }] },
		});
		expect(patched(patch)).toEqual({});
	});

	it("an unset bool reads as the template default, not as off", () => {
		// Empty, so the select shows its first option — the template default — and the collapsed
		// section's summary carries no chip for a knob nobody touched.
		const field = fieldFor("cluster", "ec2_spot_service_role");
		expect(readField(field, {})).toBe("");
		expect(Array.isArray(field.options) ? field.options[0] : undefined).toEqual({
			value: KNOB_UNSET,
			label: "Template default (Off)",
		});
	});
});

describe("knobs the manifest excludes never render", () => {
	const keys = (kind: NodeKind, cloud: "aws" | "gcp" = "aws") =>
		templateKnobFields(cloud, kind).map((f) => f.key);

	it("a `typed` knob — the canvas already collects it through a real column", () => {
		// The database card's hand-written Advanced pair. A generic control beside either of them
		// would be a second writer of one value.
		expect(keys("database")).not.toContain("knob:rds_instance_type");
		expect(keys("database", "gcp")).not.toContain("knob:cloud_sql_engine_version");
		expect(keys("database", "gcp")).not.toContain("knob:cloud_sql_tier");
	});

	it("an `ownedByProvider` knob — the provider always emits it, so the user's value loses", () => {
		expect(keys("database")).not.toContain("knob:rds_iam_auth_enabled");
	});

	it("an unreachable knob — no merge lands on it, so the control would change nothing", () => {
		expect(keys("bucket")).not.toContain("knob:bucket_configuration");
		expect(keys("bucket")).not.toContain("knob:s3_create");
	});

	it("every rendered field is a knob `knobsFor` still offers, or a withheld credential's note", () => {
		for (const kind of ["cluster", "database", "cache", "bucket", "nosql", "secret"] as const) {
			const offered = new Set(knobsFor("aws", kind).map((k) => `knob:${k.name}`));
			const notes = new Set(
				withheldCredentialKnobs(TEMPLATE_KNOBS.knobs, "aws", kind).map((k) => `knob:${k.name}`),
			);
			for (const key of keys(kind)) expect(offered.has(key) || notes.has(key)).toBe(true);
		}
	});
});

describe("an item-shaped component sets its item's attributes, not the root variable", () => {
	it("a bucket's knobs are the `bucket_configuration` attributes and not the variable itself", () => {
		const names = knobsFor("aws", "bucket").map((k) => k.name);
		// Every one of these carries `itemScope: bucket_configuration` in the manifest — they land on
		// one entry of the map via `mergeItemProviderConfig`, and the write from the card is still a
		// plain `provider_config[name]` on this node. (The template describes none of them yet, so
		// the section hides them — see "only what can be shown truthfully" below.)
		expect(names).toContain("logging_bucket_name");
		expect(names).toContain("privileged_principal_actions");
		expect(names).not.toContain("bucket_configuration");
		for (const knob of knobsFor("aws", "bucket")) expect(knob.itemScope).toBe("bucket_configuration");
	});

	it("writes the attribute at the node's own provider_config root", () => {
		const patch = writeField(fieldFor("bucket", "logging_bucket_name"), "audit-logs", {});
		expect(patched(patch)).toEqual({ logging_bucket_name: "audit-logs" });
	});
});

describe("a sensitive knob's value is never rendered back", () => {
	// No settable knob is sensitive today; the flag is in the manifest schema and the day one is, a
	// card that echoed it would put it in the DOM, the accessibility tree and every screenshot.
	const secret: TemplateKnob = {
		cloud: "aws",
		component: "secret",
		name: "seed_token",
		kind: "string",
		typeExpr: "string",
		required: false,
		description: "A seed token.",
		sensitive: true,
		declaredIn: "infra/templates/project/aws/variables.tf",
		readBy: ["infra/templates/project/aws"],
		reportedByOutput: false,
		ceiling: false,
		reachable: true,
		ownedByProvider: false,
		typed: false,
	};

	it("reads back empty even when a value is stored", () => {
		expect(readField(knobField(secret), { provider_config: { seed_token: "hunter2" } })).toBe("");
	});

	it("an empty box is a no-op, so a focus-and-blur cannot silently delete it", () => {
		const patch = writeField(knobField(secret), "", { provider_config: { seed_token: "hunter2" } });
		expect(patched(patch)).toEqual({ seed_token: "hunter2" });
	});

	it("typing a new one replaces it", () => {
		const patch = writeField(knobField(secret), "hunter3", {
			provider_config: { seed_token: "hunter2" },
		});
		expect(patched(patch)).toEqual({ seed_token: "hunter3" });
	});
});

// The real-data look (#10761) found raw variable names as labels, HCL types dumped as help, and
// "Template default: ." for an empty default. A shown knob now reads like every other field.
describe("only what can be shown truthfully", () => {
	const BETA = ["aws", "gcp", "azure", "hetzner"] as const;
	const KINDS = ["cluster", "network", "database", "cache", "bucket", "nosql", "secret", "queue", "topic", "registry", "dns"] as const;

	it("a label is words, never the variable's name", () => {
		expect(knobLabel("eks_kms_key_users")).toBe("EKS KMS key users");
		expect(knobLabel("logging_bucket_name")).toBe("Logging bucket name");
		expect(knobLabel("privileged_principal_arns")).toBe("Privileged principal ARNs");
		for (const cloud of BETA) {
			for (const kind of KINDS) {
				for (const field of templateKnobFields(cloud, kind)) {
					expect({ cloud, kind, label: field.label }).not.toEqual({ cloud, kind, label: expect.stringMatching(/_/) });
				}
			}
		}
	});

	it("the help is one sentence, or absent, with no HCL type and no empty default", () => {
		for (const cloud of BETA) {
			for (const kind of KINDS) {
				for (const field of templateKnobFields(cloud, kind)) {
					if (field.description?.includes("A value stored here before")) continue; // a credential's note
					const d = field.description ?? "";
					expect({ cloud, kind, key: field.key, ok: (d === "" || /^[^]+?[.!?]$/.test(d)) && !/JSON, typed|Template default: \./.test(d) }).toEqual({
						cloud,
						kind,
						key: field.key,
						ok: true,
					});
				}
			}
		}
	});

	it("hides a knob the template does not describe, and a JSON-shaped one, and lists both", () => {
		const shown = new Set(templateKnobFields("aws", "database").map((f) => f.key));
		expect(shown.has("knob:rds_cluster_parameters")).toBe(false);
		expect(hiddenTemplateKnobs("aws", "database")).toContainEqual({ name: "rds_cluster_parameters", reason: "json" });
		expect(hiddenTemplateKnobs("aws", "bucket")).toContainEqual({ name: "logging_bucket_name", reason: "no-description" });
		for (const knob of knobsFor("aws", "cluster")) {
			expect(shown.has(knobFieldKey(knob)) && knobHiddenReason(knob) !== null).toBe(false);
		}
	});

	/** A synthetic knob with the given name and description, otherwise offerable. */
	const knob = (name: string, description: string, cloud = "azure"): TemplateKnob => ({
		cloud,
		component: "database",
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

	// Round 4 of the look (#10761) quoted these exact strings from the rendered sections. Each must
	// now be hidden, with its reason, rather than rendered.
	it.each([
		["azure_db_log_workspace_id", "Resource id of an existing Log Analytics workspace to receive azure_db_log_exports.", "code-in-text"],
		["azure_cache_log_workspace_id", "Resource id of an existing Log Analytics workspace to receive azure_cache_log_categories.", "code-in-text"],
		// The rule reads the text, so a knob with written copy (knob-copy.ts) is named otherwise here:
		// the real aks_authorized_ip_ranges, azure_db_storage_mb and rds_skip_final_snapshot are SHOWN
		// with their copy (#10855, see "settings a person would miss" below).
		["aks_api_ranges", "CIDRs allow-listed on the AKS public API server (api_server_access_profile.authorized_ip_ranges).", "code-in-text"],
		["admin_kubeconfig_cert_lifetime", "TTL for the Talos admin kubeconfig client cert (.cluster.adminKubeconfig.certLifetime).", "code-in-text"],
		["aks_upgrade_mode", "AKS cluster auto-upgrade channel: `patch` (the default) moves the cluster to each new patch of its minor; `none` turns automatic upgrades off.", "code-in-text"],
		["mysql_server_identity_id", "OPTIONAL, MySQL only.", "internal-note"],
		["talos_image_cache", "Talos snapshot cache mode: enabled (reuse a matching cached snapshot), refresh (rebuild and supersede the cached entry), disabled (rebuild per cluster, no cache entry — pre-#3027 behaviour).", "internal-note"],
		["azure_cache_sku", "SKU for Azure Cache for Redis (Basic, Standard, or Premium)", "retired-product"],
		["azure_db_disk_mb", "Maximum storage size in MB for the Azure Database flexible server", "raw-label"],
		["valkey_create_valkey_user_and_secret", "Create an access-controlled Valkey user and store its password in Secrets Manager.", "raw-label"],
		["rds_skip_last_snapshot", "Whether deleting the database skips its final snapshot.", "raw-label", "aws"],
	])("hides %s — %s", (name, description, reason, cloud = "azure") => {
		expect(knobHiddenReason(knob(name, description, cloud))).toBe(reason);
	});

	it("the quoted raw labels are hidden or no longer read raw", () => {
		expect(labelReadsRaw("Azure DB storage mb")).toBe(true);
		expect(labelReadsRaw("Valkey create valkey user and secret")).toBe(true);
		expect(labelReadsRaw("RDS skip final snapshot")).toBe(true);
		expect(labelReadsRaw("Valkey ECPU per second max")).toBe(true);
		// Product names are written as their makers write them, so these two no longer read raw.
		expect(knobLabel("aws_elasticache_user_name")).toBe("AWS ElastiCache user name");
		expect(knobLabel("mysql_server_identity_id")).toBe("MySQL server identity ID");
		// And a plain label is left alone.
		expect(labelReadsRaw("EKS KMS key users")).toBe(false);
	});

	it("a label naming another cloud's product is hidden on this cloud", () => {
		expect(knobHiddenReason(knob("cloud_dns_zone_name", "Name of the hosted zone.", "aws"))).toBe("other-cloud");
		expect(knobHiddenReason(knob("cloud_dns_zone_name", "Name of the hosted zone.", "gcp"))).toBeNull();
	});

	it("a unit written in capitals in prose is not mistaken for code", () => {
		expect(knobHiddenReason(knob("karpenter_cpu_limit", "The most vCPU the NodePool may launch in total.", "aws"))).toBeNull();
	});

	it("no shown knob on any beta cloud carries code, a maintainer's note or a raw label", () => {
		for (const cloud of BETA) {
			for (const kind of KINDS) {
				for (const field of templateKnobFields(cloud, kind)) {
					if (field.description?.includes("A value stored here before")) continue; // a credential's note
					const text = `${field.label} ${field.description ?? ""}`;
					expect({ cloud, key: field.key, text }).not.toEqual({
						cloud,
						key: field.key,
						text: expect.stringMatching(/`|\b\w+_\w+\b|#\d+|\bOPTIONAL\b|\bslug\b/),
					});
					expect({ cloud, key: field.key, raw: labelReadsRaw(field.label) }).toEqual({ cloud, key: field.key, raw: false });
				}
			}
		}
	});

	it("the help uses typographic quotes", () => {
		const zone = templateKnobFields("azure", "database").find((f) => f.key === "knob:azure_db_availability_zone");
		expect(zone?.description).toContain("\u201c1\u201d");
		expect(zone?.description).not.toContain('"');
	});
});

// The look found a PostgreSQL database offering "Mysql server identity ID — OPTIONAL, MySQL only".
// The manifest carries no engine, so a knob that names one engine is shown only on that engine.
describe("an engine's own knob is shown only for that engine", () => {
	const visible = (field: FieldDef | undefined, config: Record<string, unknown>) =>
		field !== undefined &&
		(!field.visibleWhen || field.visibleWhen(config, { provider: "aws", config, caps: NO_CAPABILITIES }));

	it("reads the engine from the knob's own words", () => {
		const redis = knobsFor("aws", "cache").find((k) => k.name === "redis_automatic_failover_enabled");
		const valkey = knobsFor("aws", "cache").find((k) => k.name === "valkey_snapshot_time");
		if (!redis || !valkey) throw new Error("aws cache knobs missing from the manifest");
		expect(knobEngine(redis, "cache")).toBe("redis");
		expect(knobEngine(valkey, "cache")).toBe("valkey");
	});

	it("a Valkey knob on a Redis cache is not rendered, and is on a Valkey one", () => {
		const field = templateKnobFields("aws", "cache").find((f) => f.key === "knob:valkey_snapshot_time");
		expect(visible(field, { engine: "redis" })).toBe(false);
		expect(visible(field, { engine: "valkey" })).toBe(true);
	});

	it("a Redis knob on a Valkey cache is not rendered", () => {
		const field = templateKnobFields("aws", "cache").find((f) => f.key === "knob:redis_automatic_failover_enabled");
		expect(visible(field, { engine: "valkey" })).toBe(false);
		expect(visible(field, { engine: "redis" })).toBe(true);
	});

	it("a knob that names no engine is not gated", () => {
		const field = templateKnobFields("aws", "database").find((f) => f.key === "knob:rds_deletion_protection");
		expect(field?.visibleWhen).toBeUndefined();
	});
});

describe("the section on the card", () => {
	it("appends one section named for the cloud, scoped to the cloud it was generated for", () => {
		const schema = getKindConfig("cluster", "aws");
		const section = schema?.sections.find((s) => s.id === "template-knobs");
		expect(section?.title).toBe("AWS settings");
		expect(section?.tier).toBe("advanced");
		expect(section?.providerScope).toEqual(["aws"]);
		expect(section?.fields.length).toBe(
			knobsFor("aws", "cluster").filter((k) => knobHiddenReason(k) === null).length,
		);
	});

	it("never shares a title with the hand-written Advanced section", () => {
		for (const kind of ["database", "cache"] as const) {
			const titles = getKindConfig(kind, "aws")?.sections.map((s) => s.title) ?? [];
			expect(new Set(titles).size).toBe(titles.length);
		}
	});

	it("leaves the hand-written Advanced fields exactly where they were", () => {
		const schema = getKindConfig("database", "aws");
		const hand = schema?.sections.find((s) => s.id === "db-advanced");
		expect(hand?.fields.map((f) => f.key)).toEqual(["engine_version", "instance_class"]);
	});

	it("asked by kind alone, it is the hand-written schema and nothing else", () => {
		// Every caller in the product asks this way today; adding a section here would change what
		// three unrelated surfaces render.
		expect(getKindConfig("cluster")).toBe(getKindConfig("cluster"));
		expect(getKindConfig("cluster")?.sections.some((s) => s.id === "template-knobs")).toBe(false);
	});

	it("a cell with no settable knobs gets no empty section", () => {
		// Hetzner's cache is in-cluster and has no settable knobs at all.
		expect(getKindConfig("cache", "hetzner")?.sections.some((s) => s.id === "template-knobs")).toBe(
			false,
		);
	});

	it("renders the knobs and commits one to provider_config", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const schema = getKindConfig("cluster", "aws");
		if (!schema) throw new Error("no cluster schema");
		render(
			<ConfigFields
				schema={schema}
				config={{ provider_config: {} }}
				provider="aws"
				kind="cluster"
				onChange={onChange}
			/>,
		);

		// The section is collapsed by default — the portable fields stay in front.
		expect(screen.queryByLabelText("EKS AMI type")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: /AWS settings/ }));

		const input = screen.getByLabelText("EKS AMI type");
		await user.type(input, "AL2023");
		await user.tab();

		expect(onChange).toHaveBeenCalledWith({ provider_config: { eks_ami_type: "AL2023" } });
	});
});

describe("per-knob validation says only what the template states", () => {
	it("a number knob rejects text", () => {
		const errors = validateNodeConfig("cluster", {
			provider_config: { eks_volume_iops: "fast" },
		});
		expect(errors[knobFieldKey(knobsFor("aws", "cluster").filter((k) => k.name === "eks_volume_iops")[0])]).toBe(
			"Must be a number.",
		);
	});

	it("a number knob accepts a number", () => {
		const errors = validateNodeConfig("cluster", {
			provider_config: { eks_volume_iops: 3000 },
		});
		expect(errors["knob:eks_volume_iops"]).toBeUndefined();
	});

	it("a JSON knob rejects what never parsed", () => {
		const errors = validateNodeConfig("database", {
			engine_family: "postgres",
			provider_config: { rds_cluster_parameters: "[{timezone" },
		});
		expect(errors["knob:rds_cluster_parameters"]).toBe("Must be valid JSON.");
	});

	it("a JSON knob accepts a parsed object", () => {
		const errors = validateNodeConfig("database", {
			engine_family: "postgres",
			provider_config: { rds_cluster_parameters: [{ name: "timezone", value: "UTC" }] },
		});
		expect(errors["knob:rds_cluster_parameters"]).toBeUndefined();
	});

	it("invents no constraint the template does not state — a string knob is never wrong", () => {
		const errors = validateNodeConfig("cluster", {
			provider_config: { eks_ami_type: "anything at all" },
		});
		expect(errors["knob:eks_ami_type"]).toBeUndefined();
	});

	it("knob errors cannot collide with a column error on the same card", () => {
		// The key is namespaced precisely because `value`, `location` and `keepers` are real knob
		// names and each is also a plausible column key.
		expect(knobFieldKey(knobsFor("aws", "cluster")[0])).toMatch(/^knob:/);
	});
});

// #5565. The canvas offered two credential knobs — `rds_extra_credentials` (its type declares a
// `password`) and a secret's `value` — and whatever was typed was stored in plaintext in the
// component's provider_config. The rule now lives in `offerableKnobs`, the one definition both the
// canvas and the CLI read, and the slot shows where the value goes instead.
describe("a credential knob is never offered — a note stands in its place (#5565)", () => {
	it("knobsFor offers no credential knob on any cloud or component", () => {
		for (const cloud of TEMPLATE_KNOBS.clouds) {
			for (const kind of ["cluster", "database", "cache", "bucket", "nosql", "secret", "queue", "topic", "registry", "dns"] as const) {
				const credentials = knobsFor(cloud, kind).filter(isCredentialKnob).map((k) => k.name);
				expect({ cloud, kind, credentials }).toEqual({ cloud, kind, credentials: [] });
			}
		}
	});

	it("the AWS database's rds_extra_credentials and the AWS secret's value are withheld", () => {
		expect(knobsFor("aws", "database").map((k) => k.name)).not.toContain("rds_extra_credentials");
		expect(knobsFor("aws", "secret").map((k) => k.name)).not.toContain("value");
		expect(withheldCredentialKnobs(TEMPLATE_KNOBS.knobs, "aws", "database").map((k) => k.name)).toEqual([
			"rds_extra_credentials",
		]);
		expect(withheldCredentialKnobs(TEMPLATE_KNOBS.knobs, "aws", "secret").map((k) => k.name)).toEqual(["value"]);
	});

	it("with nothing stored, the slot is a sentence, not a control", () => {
		const field = fieldFor("secret", "value");
		const note = field.unavailableWhen?.({}, { config: {}, provider: "aws", caps: NO_CAPABILITIES });
		expect(note).toMatch(/credential/i);
		expect(field.description).toContain("AWS Secrets Manager");
		expect(field.description).toContain("Auto-generate value");
		expect(fieldFor("database", "rds_extra_credentials").description).toContain("AWS Secrets Manager");
	});

	it("a value stored before is never read into the control, and only Remove writes", () => {
		const field = fieldFor("database", "rds_extra_credentials");
		const config = {
			provider_config: {
				rds_extra_credentials: { username: "u", database: "d", password: "hunter2" },
				rds_default_username: "svc",
			},
		};
		expect(field.unavailableWhen?.(config, { config, provider: "aws", caps: NO_CAPABILITIES })).toBeNull();
		expect(readField(field, config)).toBe(CREDENTIAL_KEEP);
		expect(JSON.stringify(field)).not.toContain("hunter2");
		expect(patched(writeField(field, CREDENTIAL_KEEP, config))).toEqual(config.provider_config);
		expect(patched(writeField(field, KNOB_UNSET, config))).toEqual({ rds_default_username: "svc" });
		// Whatever arrives, nothing typed is ever stored through this field.
		expect(patched(writeField(field, "hunter3", config))).toEqual(config.provider_config);
	});

	it("renders the note on the AWS secret card, with no box to type the value into", async () => {
		const user = userEvent.setup();
		const schema = getKindConfig("secret", "aws");
		if (!schema) throw new Error("no secret schema");
		render(
			<ConfigFields
				schema={schema}
				config={{ name: "api-key", provider_config: {} }}
				provider="aws"
				kind="secret"
				onChange={vi.fn()}
			/>,
		);
		await user.click(screen.getByRole("button", { name: /AWS settings/ }));
		expect(screen.getByText(/A credential, so it is not set here/)).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Value" })).not.toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Value" })).not.toBeInTheDocument();
	});
});
