#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CI guard: in a project template, a relationship has ONE owner — the container's inline argument
 * or a separate attachment resource, never both.
 *
 * WHY. The aws provider documents each of these pairs as conflicting: an aws_route_table with
 * inline `route` blocks and an aws_route for the same table, an aws_security_group with inline
 * `ingress` and an aws_security_group_rule, an aws_sqs_queue with `policy` and an
 * aws_sqs_queue_policy. With both, each apply rewrites what the other wrote, so the plan after a
 * clean apply is never empty and drift detection reports the environment "modified" on every check
 * — a detector that is permanently red is a detector nobody reads. The drift package dismisses the
 * one-owner shape (an attachment reported back on its container, packages/core/drift/awsbackref.go
 * and awssqs.go); it cannot and must not dismiss the two-owner shape, because there the next apply
 * really does change the cloud.
 *
 * `aws_route_table` is stricter: an inline `route` is refused even with no aws_route in sight,
 * because routes are also written by resources this scan cannot pair by type — a gateway VPC
 * endpoint's `route_table_ids`, a transit-gateway propagation — and an inline set removes them on
 * the next apply. Routes belong in aws_route.
 *
 * WHAT IT ASKS. Per module directory: for each resource of a listed container type, does its body
 * set (at its own top level: an argument, a block, or a `dynamic` block) an attribute whose
 * attachment type is declared anywhere in the same directory? A third-party module (registry
 * source) is not scanned; the modules this repo calls are checked by the drift tier instead.
 *
 *   node scripts/check-templates-single-owner.mjs              # scan infra/templates/project
 *   node scripts/check-templates-single-owner.mjs --self-test  # the guard's own fixtures
 */

import fs from "node:fs";
import path from "node:path";

/** container type → [attribute, attachment types that also write it ([] = always refused)]. */
const PAIRS = {
	aws_route_table: [["route", []]],
	aws_security_group: [
		["ingress", ["aws_security_group_rule", "aws_vpc_security_group_ingress_rule"]],
		["egress", ["aws_security_group_rule", "aws_vpc_security_group_egress_rule"]],
	],
	aws_network_acl: [
		["ingress", ["aws_network_acl_rule"]],
		["egress", ["aws_network_acl_rule"]],
	],
	aws_iam_role: [
		["managed_policy_arns", ["aws_iam_role_policy_attachment", "aws_iam_role_policy_attachments_exclusive"]],
		["inline_policy", ["aws_iam_role_policy", "aws_iam_role_policies_exclusive"]],
	],
	aws_sqs_queue: [
		["policy", ["aws_sqs_queue_policy"]],
		["redrive_policy", ["aws_sqs_queue_redrive_policy"]],
		["redrive_allow_policy", ["aws_sqs_queue_redrive_allow_policy"]],
	],
	aws_sns_topic: [["policy", ["aws_sns_topic_policy"]]],
	// azurerm: a virtual network's inline `subnet` and azurerm_subnet; an NSG's inline `security_rule`
	// and azurerm_network_security_rule; a route table's inline `route` and azurerm_route; a subnet's
	// own NSG / route-table argument and the association resource (azurerm 5 has both forms).
	azurerm_virtual_network: [["subnet", ["azurerm_subnet"]]],
	azurerm_network_security_group: [["security_rule", ["azurerm_network_security_rule"]]],
	azurerm_route_table: [["route", ["azurerm_route"]]],
	azurerm_subnet: [
		["network_security_group_id", ["azurerm_subnet_network_security_group_association"]],
		["route_table_id", ["azurerm_subnet_route_table_association"]],
	],
	aws_s3_bucket: [
		["policy", ["aws_s3_bucket_policy"]],
		["versioning", ["aws_s3_bucket_versioning"]],
		["server_side_encryption_configuration", ["aws_s3_bucket_server_side_encryption_configuration"]],
		["lifecycle_rule", ["aws_s3_bucket_lifecycle_configuration"]],
		["cors_rule", ["aws_s3_bucket_cors_configuration"]],
	],
};

/**
 * Mask comments, strings and heredoc bodies with spaces, preserving every position, so braces and
 * identifiers inside them are not read as structure. Interpolations inside a string stay masked:
 * their braces are balanced, but no attribute is ever declared inside one.
 */
function mask(src) {
	let out = "";
	let i = 0;
	const n = src.length;
	const blank = (s) => s.replace(/[^\n]/g, " ");
	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === "#" || (ch === "/" && next === "/")) {
			const end = src.indexOf("\n", i);
			const stop = end === -1 ? n : end;
			out += blank(src.slice(i, stop));
			i = stop;
			continue;
		}
		if (ch === "/" && next === "*") {
			const end = src.indexOf("*/", i + 2);
			const stop = end === -1 ? n : end + 2;
			out += blank(src.slice(i, stop));
			i = stop;
			continue;
		}
		if (ch === "<" && next === "<") {
			const m = /^<<-?\s*([A-Za-z_][A-Za-z0-9_]*)[^\n]*\n/.exec(src.slice(i));
			if (m) {
				const close = new RegExp(`\\n\\s*${m[1]}\\s*(?=\\n|$)`).exec(src.slice(i + m[0].length));
				const stop = close ? i + m[0].length + close.index + close[0].length : n;
				out += blank(src.slice(i, stop));
				i = stop;
				continue;
			}
		}
		if (ch === '"') {
			let j = i + 1;
			let depth = 0;
			while (j < n) {
				const c = src[j];
				if (depth === 0 && c === "\\") {
					j += 2;
					continue;
				}
				if (depth === 0 && c === '"') break;
				if (c === "$" && src[j + 1] === "{") {
					depth++;
					j += 2;
					continue;
				}
				if (depth > 0 && c === "{") depth++;
				else if (depth > 0 && c === "}") depth--;
				j++;
			}
			out += blank(src.slice(i, j + 1));
			i = j + 1;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** Index of the brace closing the one at `open` in masked code, or -1. */
function closing(code, open) {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === "{") depth++;
		else if (code[i] === "}" && --depth === 0) return i;
	}
	return -1;
}

/**
 * The names a block body sets at its own top level: `name = …`, `name {`, and `dynamic "name" {`.
 * `body` is masked; `raw` is the same span unmasked, read only for a dynamic block's label.
 */
function topLevelNames(body, raw) {
	const names = new Set();
	let depth = 0;
	let lineStart = true;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "{" || ch === "[" || ch === "(") depth++;
		else if (ch === "}" || ch === "]" || ch === ")") depth--;
		else if (ch === "\n") {
			lineStart = true;
			continue;
		}
		if (lineStart && depth === 0 && /[A-Za-z_]/.test(ch)) {
			const rest = body.slice(i);
			const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*(=(?!=)|\{)/.exec(rest);
			if (m) names.add(m[1]);
			const d = /^dynamic\s+"([^"]+)"\s*\{/.exec(raw.slice(i));
			if (d) names.add(d[1]);
		}
		if (ch !== " " && ch !== "\t") lineStart = false;
	}
	return names;
}

/** Every resource block in one directory's .tf files: { type, name, file, line, names }. */
function resourcesIn(files) {
	const out = [];
	for (const [file, src] of files) {
		const code = mask(src);
		const header = /\bresource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g;
		for (let m = header.exec(src); m; m = header.exec(src)) {
			// A header inside a comment or a heredoc is masked: the `resource` keyword is blank there.
			if (code.slice(m.index, m.index + 8) !== "resource") continue;
			const open = m.index + m[0].length - 1;
			const close = closing(code, open);
			if (close === -1) continue;
			out.push({
				type: m[1],
				name: m[2],
				file,
				line: src.slice(0, m.index).split("\n").length,
				names: topLevelNames(code.slice(open + 1, close), src.slice(open + 1, close)),
			});
		}
	}
	return out;
}

/** The findings for one directory's files (a Map of file name → source). */
function findingsFor(files) {
	const resources = resourcesIn(files);
	const declaredTypes = new Set(resources.map((r) => r.type));
	const findings = [];
	for (const r of resources) {
		for (const [attr, attachments] of PAIRS[r.type] ?? []) {
			if (!r.names.has(attr)) continue;
			if (attachments.length === 0) {
				findings.push(`${r.file}:${r.line}: ${r.type}.${r.name} sets \`${attr}\` inline — manage each one with its own resource`);
				continue;
			}
			const also = attachments.filter((t) => declaredTypes.has(t));
			if (also.length > 0) {
				findings.push(`${r.file}:${r.line}: ${r.type}.${r.name} sets \`${attr}\` inline while this module also declares ${also.join(", ")} — pick one owner`);
			}
		}
	}
	return { findings, examined: resources.filter((r) => PAIRS[r.type]).length };
}

/** Every directory under `dir` holding .tf files. */
function moduleDirs(dir, out = []) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	if (entries.some((e) => e.isFile() && e.name.endsWith(".tf"))) out.push(dir);
	for (const e of entries) {
		if (e.isDirectory() && !e.name.startsWith(".")) moduleDirs(path.join(dir, e.name), out);
	}
	return out;
}

/** Scan the project templates and exit non-zero on any finding. */
function main() {
	const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "infra", "templates", "project");
	let findings = [];
	let examined = 0;
	for (const dir of moduleDirs(root)) {
		const files = new Map();
		for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".tf")).sort()) {
			files.set(path.relative(path.join(root, "..", "..", ".."), path.join(dir, f)), fs.readFileSync(path.join(dir, f), "utf8"));
		}
		const r = findingsFor(files);
		findings = findings.concat(r.findings);
		examined += r.examined;
	}
	if (findings.length > 0) {
		console.error(`check-templates-single-owner: ${findings.length} relationship(s) with two owners\n`);
		for (const f of findings) console.error(`  ${f}`);
		process.exit(1);
	}
	if (examined === 0) {
		// A scan that matched nothing asked nothing: refuse rather than pass.
		console.error("check-templates-single-owner: examined 0 container resources — the scan is broken");
		process.exit(1);
	}
	console.log(`check-templates-single-owner: ${examined} container resource(s) examined, each relationship has one owner`);
}

/** The guard's fixtures: each must produce exactly the stated number of findings. */
function selfTest() {
	const cases = [
		["inline route is always refused", `resource "aws_route_table" "a" {\n  vpc_id = "x"\n  route {\n    cidr_block = "0.0.0.0/0"\n  }\n}\n`, 1],
		["dynamic route is refused", `resource "aws_route_table" "a" {\n  dynamic "route" {\n    for_each = []\n    content {}\n  }\n}\n`, 1],
		["route table with aws_route only", `resource "aws_route_table" "a" {\n  vpc_id = "x"\n}\nresource "aws_route" "r" {\n  route_table_id = aws_route_table.a.id\n}\n`, 0],
		["queue policy inline AND attached", `resource "aws_sqs_queue" "q" {\n  policy = "{}"\n}\nresource "aws_sqs_queue_policy" "p" {\n  queue_url = aws_sqs_queue.q.id\n}\n`, 1],
		["queue policy attached only", `resource "aws_sqs_queue" "q" {\n  name = "q"\n}\nresource "aws_sqs_queue_policy" "p" {\n  policy = "{}"\n}\n`, 0],
		["queue policy inline only", `resource "aws_sqs_queue" "q" {\n  policy = jsonencode({ a = 1 })\n}\n`, 0],
		["sg inline ingress AND rule", `resource "aws_security_group" "s" {\n  ingress {\n    from_port = 1\n  }\n}\nresource "aws_security_group_rule" "r" {\n  type = "ingress"\n}\n`, 1],
		["nested attr of the same name is not top level", `resource "aws_sqs_queue" "q" {\n  tags = {\n    policy = "x"\n  }\n}\nresource "aws_sqs_queue_policy" "p" {}\n`, 0],
		["a commented-out block is not a block", `resource "aws_route_table" "a" {\n  # route {\n  /* route { } */\n  vpc_id = "x"\n}\n`, 0],
		["a heredoc mentioning route is not a block", `resource "aws_route_table" "a" {\n  description = <<EOT\nroute {\nEOT\n}\n`, 0],
		["a string holding a brace does not end the block", `resource "aws_sqs_queue" "q" {\n  name = "a}b"\n  policy = "\${jsonencode({ x = "}" })}"\n}\nresource "aws_sqs_queue_policy" "p" {}\n`, 1],
		["azure vnet inline subnet AND azurerm_subnet", `resource "azurerm_virtual_network" "v" {\n  subnet {\n    name = "a"\n  }\n}\nresource "azurerm_subnet" "s" {\n  virtual_network_name = azurerm_virtual_network.v.name\n}\n`, 1],
		["azure subnet nsg argument AND association", `resource "azurerm_subnet" "s" {\n  network_security_group_id = "x"\n}\nresource "azurerm_subnet_network_security_group_association" "a" {}\n`, 1],
		["azure vnet with azurerm_subnet only", `resource "azurerm_virtual_network" "v" {\n  name = "v"\n}\nresource "azurerm_subnet" "s" {}\n`, 0],
		["a resource header inside a comment is not a resource", `# resource "aws_route_table" "a" {\n#   route {}\n# }\n`, 0],
	];
	let failures = 0;
	for (const [name, src, want] of cases) {
		const { findings } = findingsFor(new Map([["fixture.tf", src]]));
		if (findings.length !== want) {
			failures++;
			console.error(`FAIL ${name}: want ${want} finding(s), got ${findings.length}\n  ${findings.join("\n  ")}`);
		} else console.log(`ok   ${name}`);
	}
	if (failures > 0) {
		console.error(`\ncheck-templates-single-owner self-test: ${failures} failure(s)`);
		process.exit(1);
	}
	console.log("\nself-test: all passed");
}

if (process.argv.includes("--self-test")) selfTest();
else main();
