// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// knob-decisions: an unreachable settable template knob fails unless it carries a decision.
//
// STD-02 K4 says every variable a project template declares is one of three things: SHOWN (a person
// can set it — the console's Advanced section offers it, exactly the generator's `offerable` rule),
// OWNED (the cloud provider writes it from a typed field, or reserves it), or a RECORDED DECISION. A
// knob that is none of the three is the defect this check exists for: the template would honour a
// value, or advertises a feature, and no surface can reach it, so nobody can tell a deliberate
// omission from a forgotten one.
//
// Input: apps/console/lib/cloud-providers/generated/template-knobs.json, the committed manifest that
// `check:template-knobs` keeps current with the templates and the Go providers. Recorded ceilings
// (`ceiling: true`, verified against infra/templates/project/knob-exclusions.yaml by that check) are
// decisions already and are not re-asked here.
//
// The decisions live in DECISIONS below, in this file, so the check reads them where it runs. Each
// has a kind, and every kind except `withheld` is VERIFIED rather than taken on trust:
//
//   writer     another Go writer sets the variable (a connector's composer, the provisioner). The named
//              file must contain the variable's name as a quoted string, or the decision fails.
//   extension  read by .tf files a user adds next to the template, so nothing in the template reads it.
//              Fails if a template resource starts reading it (it is then an ordinary knob).
//   withheld   deliberately not offered: the template default holds. The reason says why.
//   backlog    a defect that is not fixed yet: a variable to wire or delete. The reason names the fix.
//
// A decision whose knob no longer needs one (it became shown or owned, or is no longer declared) is
// STALE and fails, so this list can only describe the templates as they are.
//
// The check proves it can fail on every run: it evaluates a planted manifest with one knob of each
// failing shape and returns a finding if any of them passes.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const title = "Every template knob is shown, owned by its provider, or carries a recorded decision (STD-02 K4)";

const MANIFEST = "apps/console/lib/cloud-providers/generated/template-knobs.json";
const COMPOSE = "packages/core/categories/compose.go";
const DEPLOY = "packages/core/provisioner/deploy.go";

const CONNECTOR = "The connector composer sets it from the environment's connectors (a third-party registry or secrets store, a cross-account pull role); it is not a design knob.";

/**
 * One recorded decision per (cloud, knob).
 * @typedef {{cloud: string, knob: string, kind: "writer"|"extension"|"withheld"|"backlog", reason: string, writer?: string}} Decision
 * @type {Decision[]}
 */
export const DECISIONS = [
	// ── Written by the connector composer (packages/core/categories/compose.go) ─────────────────
	...[
		["alibaba", "registry_pull_provider"],
		["alibaba", "secrets_xacct_provider"],
		["alibaba", "registry_provider"],
		["aws", "helm_repo_pull_public_enabled"],
		["aws", "helm_repo_pull_target_role_arns"],
		["aws", "registry_pull_provider"],
		["aws", "registry_pull_target_role_arn"],
		["aws", "secrets_xacct_provider"],
		["aws", "secrets_provider"],
		["aws", "secrets_xacct_target_role_arn"],
		["azure", "registry_pull_provider"],
		["azure", "secrets_xacct_provider"],
		["azure", "secrets_provider"],
		["gcp", "registry_pull_provider"],
		["gcp", "secrets_xacct_provider"],
		["gcp", "registry_provider"],
		["gcp", "secrets_provider"],
	].map(([cloud, knob]) => ({ cloud, knob, kind: "writer", writer: COMPOSE, reason: CONNECTOR })),

	// ── Written by the provisioner ─────────────────────────────────────────────────────────────
	{
		cloud: "aws",
		knob: "vpc_id",
		kind: "writer",
		writer: DEPLOY,
		reason: "The provisioner sets it from the network's existing VPC id when the environment attaches to a network instead of building one, and resolves that VPC's subnets in the same step.",
	},

	// ── Extension points ────────────────────────────────────────────────────────────────────────
	...[
		["aws", "custom_iac_vars"],
		["azure", "custom_iac_vars"],
		["gcp", "custom_iac_vars"],
	].map(([cloud, knob]) => ({
		cloud,
		knob,
		kind: "extension",
		reason: "Values for .tf files a user adds next to the template; the template itself reads nothing from it by design.",
	})),

	// ── Withheld: the template default holds ────────────────────────────────────────────────────
	...[
		"cost_guard_allow_large_instances",
		"cost_guard_expiry_tag_keys",
		"cost_guard_max_disk_gb",
		"cost_guard_max_nodes",
		"cost_guard_max_rds_acu",
		"cost_guard_require_expiry_tag",
	].map((knob) => ({
		cloud: "aws",
		knob,
		kind: "withheld",
		reason: "A plan-time money guard with a safe default. A design must not be able to loosen the guard that limits its own spend, so no design surface offers it.",
	})),
	{
		cloud: "aws",
		knob: "provision_eks",
		kind: "withheld",
		reason: "Every Alethia environment on AWS has a cluster (it is where the services run), so the switch that builds a stack without one is not offered.",
	},
	{
		cloud: "aws",
		knob: "sqs_iam_role_name",
		kind: "withheld",
		reason: "A queue-wide role for named ServiceAccounts. Workload identity per service comes with service bindings (wave 1); offering a free-text role and ServiceAccount list before that would grant access nothing on the board shows.",
	},
	{
		cloud: "aws",
		knob: "sqs_iam_role_service_accounts",
		kind: "withheld",
		reason: "The ServiceAccount list for sqs_iam_role_name, withheld with it for the same reason.",
	},
	{
		cloud: "aws",
		knob: "sqs_username",
		kind: "withheld",
		reason: "Creates an IAM user that works with static access keys. Alethia is keyless, so this is never offered.",
	},
	{
		cloud: "aws",
		knob: "custom_secret_keepers",
		kind: "withheld",
		reason: "On AWS a secret's regeneration handles ride on its own custom_secrets entry (`keepers`, merged over this map and winning a shared key), which the secret's settings reach; the root map would be a second way to say the same thing.",
	},
	{
		cloud: "azure",
		knob: "storage_account_replication",
		kind: "withheld",
		reason: "No bucket surface offers replication yet; the template default (LRS) holds. Offering it needs a typed bucket field with Azure's own choices and their prices.",
	},
	{
		cloud: "azure",
		knob: "storage_account_tier",
		kind: "withheld",
		reason: "No bucket surface offers the performance tier yet; the template default (Standard) holds.",
	},
	{
		cloud: "azure",
		knob: "cosmos_db_consistency_level",
		kind: "withheld",
		reason: "No nosql surface offers a consistency level yet; the template default (Session) holds.",
	},
	{
		cloud: "azure",
		knob: "cosmos_db_continuous_backup_tier",
		kind: "withheld",
		reason: "Point-in-time recovery uses the free 7-day tier; the billed 30-day tier is not offered until backups are a product surface with their cost shown.",
	},
	{
		cloud: "azure",
		knob: "cosmos_db_kind",
		kind: "withheld",
		reason: "The nosql kind is a key-value table with a partition key, which is the document (GlobalDocumentDB) account; the MongoDB kind is a different API that nothing on the board binds to.",
	},
	{
		cloud: "azure",
		knob: "service_bus_sku",
		kind: "withheld",
		reason: "No queue surface offers the namespace tier yet; the template default (Standard) holds, which is the lowest tier that also carries topics.",
	},
	{
		cloud: "azure",
		knob: "key_vault_purge_protection_enabled",
		kind: "withheld",
		reason: "A safe default (on) that Azure never lets anyone turn off once a vault exists. Offering the switch would only ever offer the unsafe direction.",
	},

	// ── Backlog: to wire or delete ─────────────────────────────────────────────────────────────
	{
		cloud: "aws",
		knob: "resources_tags",
		kind: "backlog",
		reason: "Declared and read by nothing (its own description says the repositories carry the default tags). Delete it from infra/templates/project/aws/variables.tf.",
	},
];

/** The kinds a decision may have. */
const KINDS = new Set(["writer", "extension", "withheld", "backlog"]);

/**
 * The console's own `offerable` rule from gen-template-knobs.mjs: what the Advanced section shows.
 * @param {any} k
 * @returns {boolean}
 */
const shown = (k) => k.reachable && (k.readBy.length > 0 || k.reportedByOutput) && !k.ceiling && !k.ownedByProvider && !k.typed;

/**
 * A knob needs a decision when it is neither shown, nor owned or typed by the provider, nor a recorded ceiling.
 * @param {any} k
 * @returns {boolean}
 */
const needsDecision = (k) => !shown(k) && !k.ownedByProvider && !k.typed && !k.ceiling;

/**
 * Evaluates a manifest's knobs against decisions and returns one finding per problem.
 * @param {any[]} knobs the manifest's `knobs`
 * @param {Decision[]} decisions
 * @param {(path: string) => string | null} read returns a repository file's text, or null when absent
 * @returns {string[]}
 */
export function evaluate(knobs, decisions, read) {
	const findings = [];
	const key = (cloud, knob) => `${cloud}/${knob}`;
	const byKey = new Map();
	for (const d of decisions) {
		const k = key(d.cloud, d.knob);
		if (byKey.has(k)) findings.push(`${k}: recorded twice in DECISIONS`);
		byKey.set(k, d);
		if (!KINDS.has(d.kind)) findings.push(`${k}: unknown decision kind "${d.kind}"`);
		if (typeof d.reason !== "string" || d.reason.trim().length < 20) findings.push(`${k}: a decision needs a reason a person can read`);
	}
	const declared = new Map();
	for (const k of knobs) {
		// Item-scoped attributes are recorded on their own row; the root name is unique per cloud otherwise.
		const id = k.itemScope ? key(k.cloud, `${k.itemScope}.${k.name}`) : key(k.cloud, k.name);
		declared.set(id, k);
	}
	const cache = new Map();
	const fileText = (path) => {
		if (!cache.has(path)) cache.set(path, read(path));
		return cache.get(path);
	};
	for (const [id, k] of declared) {
		if (!needsDecision(k)) continue;
		const d = byKey.get(id);
		if (!d) {
			const what = k.readBy.length > 0 ? "the template reads it" : k.reportedByOutput ? "an output echoes it" : "nothing reads it";
			findings.push(`${id} (${k.component}): ${what}, but no surface can set it and no provider writes it — offer it, have the provider own it, or record a decision in scripts/beta-checks/knob-decisions.mjs`);
			continue;
		}
		if (d.kind === "writer") {
			const text = d.writer ? fileText(d.writer) : null;
			if (text === null || !text.includes(`"${k.name}"`)) {
				findings.push(`${id}: recorded as written by ${d.writer ?? "(no file named)"}, which does not write "${k.name}"`);
			}
		}
		if (d.kind === "extension" && k.readBy.length > 0) {
			findings.push(`${id}: recorded as an extension point, but ${k.readBy.join(", ")} reads it — it is an ordinary knob now`);
		}
	}
	for (const [id] of byKey) {
		const k = declared.get(id);
		if (!k) findings.push(`${id}: a decision for a variable the template no longer declares — delete the decision`);
		else if (!needsDecision(k)) findings.push(`${id}: a decision for a knob that is now shown or owned by its provider — delete the decision`);
	}
	return findings;
}

/**
 * Evaluates a planted manifest holding one knob of each failing shape, and returns a finding for each
 * shape the evaluator let through. An empty list means the check can fail.
 * @returns {string[]}
 */
function selfTest() {
	const base = { component: "x", readBy: [], reportedByOutput: false, ceiling: false, reachable: false, ownedByProvider: false, typed: false };
	const knobs = [
		{ ...base, cloud: "t", name: "undecided_read", readBy: ["t"] },
		{ ...base, cloud: "t", name: "undecided_echo", reportedByOutput: true },
		{ ...base, cloud: "t", name: "bad_writer", readBy: ["t"] },
		{ ...base, cloud: "t", name: "read_extension", readBy: ["t"] },
		{ ...base, cloud: "t", name: "now_owned", readBy: ["t"], ownedByProvider: true },
		{ ...base, cloud: "t", name: "good_writer", readBy: ["t"] },
	];
	const decisions = [
		{ cloud: "t", knob: "bad_writer", kind: "writer", writer: "w.go", reason: "planted: the writer does not write it" },
		{ cloud: "t", knob: "read_extension", kind: "extension", reason: "planted: an extension a resource reads" },
		{ cloud: "t", knob: "now_owned", kind: "withheld", reason: "planted: stale, the provider owns it now" },
		{ cloud: "t", knob: "gone", kind: "withheld", reason: "planted: stale, the variable is not declared" },
		{ cloud: "t", knob: "good_writer", kind: "writer", writer: "w.go", reason: "planted: the writer writes it, must pass" },
	];
	const found = evaluate(knobs, decisions, (p) => (p === "w.go" ? 'tfvars["good_writer"] = x' : null));
	const problems = [];
	for (const id of ["undecided_read", "undecided_echo", "bad_writer", "read_extension", "now_owned", "gone"]) {
		if (!found.some((f) => f.startsWith(`t/${id}`))) problems.push(`self-test: a planted ${id} knob was not reported — the check cannot fail on that shape`);
	}
	if (found.some((f) => f.startsWith("t/good_writer"))) problems.push("self-test: a verified writer decision was reported — the check fails what it should pass");
	return problems;
}

/**
 * The beta check: the self-test, then the committed manifest against DECISIONS.
 * @param {{root: string}} ctx
 * @returns {Promise<string[]>}
 */
export default async function check({ root }) {
	const problems = selfTest();
	const path = join(root, MANIFEST);
	if (!existsSync(path)) return [...problems, `${MANIFEST} is missing — nothing was measured`];
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	if (!Array.isArray(manifest.knobs) || manifest.knobs.length === 0) {
		return [...problems, `${MANIFEST} lists no knobs — nothing was measured`];
	}
	const read = (p) => {
		const full = join(root, p);
		return existsSync(full) ? readFileSync(full, "utf8") : null;
	};
	return [...problems, ...evaluate(manifest.knobs, DECISIONS, read)];
}
