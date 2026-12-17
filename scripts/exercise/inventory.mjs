#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE PRODUCT-EXERCISE INVENTORY (PX-S1, #9378): every user-reachable surface, generated from the
// code, committed as docs/exercise/inventory.json, and checked on every PR.
//
//   node scripts/exercise/inventory.mjs --write [--mcp-local <file>]   # pnpm gen:exercise-inventory
//   node scripts/exercise/inventory.mjs --check                        # pnpm check:exercise-inventory
//   node scripts/exercise/inventory.mjs --check-mcp-local <file>       # the Go job, with the binary
//   node scripts/exercise/inventory.mjs --json                         # the inventory on stdout
//   node scripts/exercise/inventory.mjs --compare-snapshot <file>      # name each count's delta
//   node scripts/exercise/inventory.mjs --self-test
//
// It is the DENOMINATOR of every layer of the exercise (spec §3): the scorecard counts routes,
// commands, tools, flows, machines and shapes against it, so a surface missing here is a surface
// nothing measures, and nothing says so. Three rules follow.
//
// 1. A SURFACE WITH NO ENTRY FAILS. `--check` regenerates the inventory from the tree and compares
//    it with the committed copy, entry by entry first: a route, command, remote tool, local tool,
//    GitHub flow, state machine or project shape the code has and the committed file does not is
//    named ("no entry"), and so is the reverse ("stale entry"). Then the bytes: any other
//    difference — a count, a `covered_by` fact — is "stale", with the command that fixes it. Both
//    exit 1. The fix is always to regenerate (`pnpm gen:exercise-inventory`), never to hand-edit.
//
// 2. AN EMPTY SCAN IS A REFUSAL, NOT A PASS. Every section throws when it cannot read what it
//    reads, every count has a floor (`FLOORS`, declarations.mjs), and the CLI section is held to
//    the CLI census's own runnable count, because its parsers are a copy (go-parse.mjs). A refusal
//    exits 1 with REFUSED in front, distinguishable from a finding.
//
// 3. IT IS DETERMINISTIC. No clock, no git, no network: two runs over one tree write the same
//    bytes, so the file carries no `generated_at` and no `app_commit` (a commit cannot name its
//    own sha, and a date would make every run a diff). Arrays are sorted; each entry is one line,
//    so two PRs that add different surfaces touch different lines.
//
// The local MCP server's tool list is read from the BINARY (`alethia mcp -o json`), which needs Go.
// This script never builds Go: `--check` carries the committed `mcp_local.tools` over unchanged, and
// the Go job of ci.yml regenerates the list and runs `--check-mcp-local` against it.
//
// Do NOT pipe it. A pipe reports the exit code of its last command, which is always 0.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FLOORS, GITHUB_FLOWS, STATE_MACHINES, DIMENSION_SHAPES } from "./lib/declarations.mjs";
import { routeBudgetFacts, parseSubset, BUDGETS_PATH } from "./lib/perf-budgets.mjs";
import {
	METHODS,
	catalogSection,
	cliSection,
	consoleSection,
	githubSection,
	machinesSection,
	mcpLocalShape,
	mcpRemoteSection,
	readMcpCatalog,
} from "./lib/sections.mjs";
import { byCodeUnit, makeTree } from "./lib/tree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const INVENTORY_PATH = "docs/exercise/inventory.json";
export const SCHEMA = "product-exercise-inventory/v1";
const REGENERATE = "pnpm gen:exercise-inventory";

/** A refusal: the instrument could not measure. Printed and counted apart from a finding. */
export class Refusal extends Error {}

// ── build ──────────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} BuildOptions
 * @property {Record<string, number>} [floors]   census floors; the self-test lowers them
 * @property {Array<object>|null} [mcpLocalTools] the local tool list, or null when not measured
 * @property {number|null} [censusRunnable]      the CLI census's runnable count to hold the copy to
 */

/**
 * The inventory of the tree at `root`.
 * @param {string} root
 * @param {BuildOptions} [opts]
 * @returns {Record<string, unknown>}
 */
export function buildInventory(root, opts = {}) {
	const tree = makeTree(root);
	const floors = opts.floors ?? FLOORS;
	/** @template T @param {string} what @param {() => T} fn @returns {T} */
	const read = (what, fn) => {
		try {
			return fn();
		} catch (err) {
			if (err instanceof Refusal) throw err;
			throw new Refusal(`${what}: ${/** @type {Error} */ (err).message}`);
		}
	};
	const budgets = read("perf budgets", () => routeBudgetFacts(parseSubset(tree.read(BUDGETS_PATH))));
	const consoleS = read("console routes", () => consoleSection(tree, budgets));
	const cli = read("cli", () => cliSection(tree));
	const mcpRemote = read("remote MCP tools", () => mcpRemoteSection(tree));
	const localShape = read("local MCP shape", () => mcpLocalShape(tree));
	const github = read("GitHub flows", () => githubSection(tree));
	const catalog = read("catalog", () => catalogSection(tree));
	const machines = read("state machines", () => machinesSection(tree));
	const localTools = opts.mcpLocalTools ?? null;

	const routes = consoleS.routes;
	const cmds = cli.commands;
	const runnable = cmds.filter((c) => c.runnable);
	const counts = {
		console_pages: routes.length,
		console_private: routes.filter((r) => r.surface === "private").length,
		console_public: routes.filter((r) => r.surface === "public").length,
		api_route_handlers: consoleS.apiRoutes.length,
		cli_reachable_commands: cmds.length,
		cli_runnable: runnable.length,
		cli_groups_only: cmds.length - runnable.length,
		cli_hidden_literals: cli.hidden_literals.length,
		cli_flag_declarations: cmds.reduce((n, c) => n + c.flags.length, 0),
		cli_top_level: cmds.filter((c) => !c.path.includes(" ")).length,
		cli_exit_codes: Object.keys(cli.exit_codes).length,
		cli_error_codes: cli.error_codes.length,
		cli_real_binary_covered: runnable.filter((c) => c.covered_by.real_binary_real_control_plane).length,
		mcp_remote_tools: mcpRemote.length,
		mcp_local_tools: localTools === null ? null : localTools.length,
		github_flows: github.length,
		catalog_cells: catalog.cells.length,
		catalog_cells_with_a_real_cloud_dimension: catalog.cells.filter((c) => c.real_cloud_dimensions.length > 0).length,
		catalog_cells_with_no_real_cloud_dimension: catalog.cells.filter((c) => c.real_cloud_dimensions.length === 0).length,
		catalog_cells_git_managed_with_real_dimension: catalog.cells.filter((c) => c.management === "git" && c.real_cloud_dimensions.length > 0).length,
		catalog_invalid_cells: catalog.invalid_cells,
		committed_green_cloud_dimension_pairs: catalog.committed_green_bundles.length,
		component_kinds: catalog.component_kinds.length,
		gated_knobs: catalog.gated_knobs,
		job_types: catalog.job_types.length,
		state_machines: machines.length,
		state_machines_explicit_table: machines.filter((m) => m.covered_by.explicit_table).length,
		state_machines_model_tested: machines.filter((m) => m.covered_by.model_based).length,
		private_routes_with_flow_spec: routes.filter((r) => r.surface === "private" && r.covered_by.flow_specs_heuristic.length > 0).length,
		public_routes_with_flow_spec: routes.filter((r) => r.surface === "public" && r.covered_by.flow_specs_heuristic.length > 0).length,
	};

	for (const [k, floor] of Object.entries(floors)) {
		const n = /** @type {Record<string, number|null>} */ (counts)[k];
		if (typeof n !== "number" || n === 0) throw new Refusal(`${k} is ${n}: an empty scan is not a clean one`);
		if (n < floor) throw new Refusal(`${k} is ${n}, below its census floor of ${floor} (FLOORS, scripts/exercise/lib/declarations.mjs) — the scan is reading less of the tree than it should`);
	}
	if (opts.censusRunnable !== undefined && opts.censusRunnable !== null && opts.censusRunnable !== counts.cli_runnable) {
		throw new Refusal(
			`the copied CLI parsers count ${counts.cli_runnable} runnable commands and the CLI census counts ${opts.censusRunnable}: scripts/exercise/lib/go-parse.mjs has drifted from scripts/check-cli-surface.mjs — copy the census's functions again`,
		);
	}

	return {
		schema: SCHEMA,
		generator: "scripts/exercise/inventory.mjs",
		regenerate: REGENERATE,
		methods: METHODS,
		counts,
		console_routes: routes,
		api_route_families: consoleS.families,
		api_routes: consoleS.apiRoutes,
		cli,
		mcp_remote: mcpRemote,
		mcp_local: {
			derived_from: "cmdmeta registry, by the rule in apps/cli/internal/mcp/tools.go",
			enumerate_with: "alethia mcp -o json",
			toolsets: localShape.toolsets,
			groups: localShape.groups,
			tools: localTools,
		},
		github_flows: github,
		catalog,
		state_machines: machines,
	};
}

/**
 * The CLI census's runnable count, read from its own `--json` ("0 of N runnable commands").
 * @param {string} root
 * @returns {number}
 */
export function censusRunnable(root) {
	const out = execFileSync(process.execPath, [path.join(root, "scripts/check-cli-surface.mjs"), "--json"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	return runnableFromCensus(JSON.parse(out));
}

/**
 * @param {{censuses?: Array<{name: string, rendered?: string}>}} doc
 * @returns {number}
 */
export function runnableFromCensus(doc) {
	const ex = doc.censuses?.find((c) => c.name === "examples");
	const m = /of (\d+) runnable/.exec(ex?.rendered ?? "");
	if (m === null) throw new Refusal("the CLI census's --json no longer says how many runnable commands it counted");
	return Number(m[1]);
}

// ── serialise ──────────────────────────────────────────────────────────────────────────────

/**
 * JSON with one array element per line for arrays of objects, objects expanded two levels deep,
 * and everything deeper compact: a new surface is a new line, and a diff reads entry by entry.
 * @param {unknown} value
 * @returns {string}
 */
export function serialize(value) {
	return `${ser(value, 0)}\n`;
}

/**
 * @param {unknown} v
 * @param {number} depth
 * @returns {string}
 */
function ser(v, depth) {
	const pad = (d) => "  ".repeat(d);
	if (Array.isArray(v)) {
		if (v.length > 0 && v.every((x) => x !== null && typeof x === "object" && !Array.isArray(x))) {
			return `[\n${v.map((x) => pad(depth + 1) + JSON.stringify(x)).join(",\n")}\n${pad(depth)}]`;
		}
		return JSON.stringify(v);
	}
	if (v !== null && typeof v === "object" && depth < 2) {
		const entries = Object.entries(v);
		if (entries.length === 0) return "{}";
		return `{\n${entries.map(([k, x]) => `${pad(depth + 1)}${JSON.stringify(k)}: ${ser(x, depth + 1)}`).join(",\n")}\n${pad(depth)}}`;
	}
	return JSON.stringify(v);
}

// ── compare ────────────────────────────────────────────────────────────────────────────────

/** Each surface kind, and how its entries are keyed. */
const SURFACES = [
	["route", (inv) => inv.console_routes?.map((r) => r.route)],
	["api route", (inv) => inv.api_routes?.map((r) => r.route)],
	["command", (inv) => inv.cli?.commands?.map((c) => c.path)],
	["remote MCP tool", (inv) => inv.mcp_remote?.map((t) => t.name)],
	["local MCP tool", (inv) => inv.mcp_local?.tools?.map((t) => t.name) ?? []],
	["GitHub flow", (inv) => inv.github_flows?.map((f) => f.id)],
	["state machine", (inv) => inv.state_machines?.map((m) => m.enum)],
	["project shape", (inv) => inv.catalog?.cells?.map((c) => `${c.cloud}/${c.source}/${c.placement}/${c.management}`)],
];

/**
 * Entry-level differences between the inventory the tree produces and the committed one.
 * @param {Record<string, any>} generated
 * @param {Record<string, any>} committed
 * @returns {{missing: string[], stale: string[]}} missing = in the code, not in the file
 */
export function membership(generated, committed) {
	const missing = [];
	const stale = [];
	for (const [kind, keys] of SURFACES) {
		const g = new Set(keys(generated) ?? []);
		const c = new Set(keys(committed) ?? []);
		for (const k of [...g].sort(byCodeUnit)) if (!c.has(k)) missing.push(`${kind} ${k}`);
		for (const k of [...c].sort(byCodeUnit)) if (!g.has(k)) stale.push(`${kind} ${k}`);
	}
	return { missing, stale };
}

/**
 * The first differing lines of two serialisations, for the failure message.
 * @param {string} a committed
 * @param {string} b generated
 * @param {number} [limit]
 * @returns {string[]}
 */
export function lineDiff(a, b, limit = 40) {
	const al = a.split("\n");
	const bl = b.split("\n");
	const bSet = new Set(bl);
	const aSet = new Set(al);
	const out = [];
	for (const l of al) if (!bSet.has(l)) out.push(`- ${l}`);
	for (const l of bl) if (!aSet.has(l)) out.push(`+ ${l}`);
	return out.length > limit ? [...out.slice(0, limit), `… ${out.length - limit} more lines`] : out;
}

/**
 * The verdict of `--check`, as data, so the self-test can drive it without a process.
 * @param {string} root
 * @param {BuildOptions} [opts]
 * @returns {{code: 0|1, lines: string[]}}
 */
export function check(root, opts = {}) {
	let committedText;
	try {
		committedText = readFileSync(path.join(root, INVENTORY_PATH), "utf8");
	} catch {
		return { code: 1, lines: [`REFUSED: ${INVENTORY_PATH} is missing — run \`${REGENERATE}\` and commit it`] };
	}
	let committed;
	try {
		committed = JSON.parse(committedText);
	} catch (err) {
		return { code: 1, lines: [`REFUSED: ${INVENTORY_PATH} is not JSON (${/** @type {Error} */ (err).message}) — regenerate it, never hand-edit`] };
	}
	if (committed.schema !== SCHEMA) return { code: 1, lines: [`REFUSED: ${INVENTORY_PATH} has schema ${committed.schema}, want ${SCHEMA}`] };
	let generated;
	try {
		generated = buildInventory(root, { ...opts, mcpLocalTools: committed.mcp_local?.tools ?? null });
	} catch (err) {
		if (err instanceof Refusal) return { code: 1, lines: [`REFUSED: ${err.message}`] };
		throw err;
	}
	const { missing, stale } = membership(generated, committed);
	const lines = [];
	for (const m of missing) lines.push(`no entry: ${m} exists in the code and not in ${INVENTORY_PATH}`);
	for (const s of stale) lines.push(`stale entry: ${s} is in ${INVENTORY_PATH} and no longer in the code`);
	const text = serialize(generated);
	if (text !== committedText) {
		if (lines.length === 0) lines.push(`stale: ${INVENTORY_PATH} differs from what the tree generates:`);
		lines.push(...lineDiff(committedText, text).map((l) => `    ${l}`));
	}
	if (lines.length > 0) {
		lines.push(`Fix: run \`${REGENERATE}\` and commit ${INVENTORY_PATH}. Never edit it by hand.`);
		return { code: 1, lines };
	}
	const c = /** @type {Record<string, unknown>} */ (generated.counts);
	return {
		code: 0,
		lines: [
			`exercise inventory: in sync — ${c.console_pages} routes (${c.console_private} private), ${c.api_route_handlers} API handlers, ${c.cli_runnable}/${c.cli_reachable_commands} runnable commands, ${c.mcp_remote_tools} remote tools, ${c.mcp_local_tools ?? "NOT MEASURED"} local tools, ${c.github_flows} GitHub flows, ${c.state_machines} state machines, ${c.catalog_cells} project shapes`,
		],
	};
}

/**
 * The verdict of `--check-mcp-local`: the committed local tool list against the binary's.
 * @param {Record<string, any>} committed
 * @param {Array<Record<string, unknown>>} fromBinary
 * @returns {{code: 0|1, lines: string[]}}
 */
export function checkMcpLocal(committed, fromBinary) {
	const have = /** @type {Array<Record<string, unknown>>|null} */ (committed.mcp_local?.tools ?? null);
	const lines = [];
	if (have === null) lines.push(`mcp_local.tools is not measured in ${INVENTORY_PATH} (null); the binary lists ${fromBinary.length} tools`);
	else {
		const h = new Map(have.map((t) => [t.name, JSON.stringify(t)]));
		const b = new Map(fromBinary.map((t) => [t.name, JSON.stringify(t)]));
		for (const [n, v] of b) {
			if (!h.has(n)) lines.push(`no entry: local MCP tool ${n}`);
			else if (h.get(n) !== v) lines.push(`changed: local MCP tool ${n}: ${h.get(n)} → ${v}`);
		}
		for (const n of h.keys()) if (!b.has(n)) lines.push(`stale entry: local MCP tool ${n}`);
	}
	if (lines.length === 0) return { code: 0, lines: [`exercise inventory: the ${fromBinary.length} local MCP tools match \`alethia mcp -o json\``] };
	lines.push(
		`Fix: \`go run ./apps/cli mcp -o json > /tmp/mcp.json && node scripts/exercise/inventory.mjs --write --mcp-local /tmp/mcp.json\` (or take the catalog from this job's artifact), and commit ${INVENTORY_PATH}.`,
	);
	return { code: 1, lines };
}

/**
 * Count deltas against a v1 snapshot (the spec's companion file), one line per count.
 * @param {Record<string, any>} generated
 * @param {Record<string, any>} snapshot
 * @returns {string[]}
 */
export function snapshotDeltas(generated, snapshot) {
	const out = [];
	const g = generated.counts ?? {};
	const s = snapshot.counts ?? {};
	for (const k of [...new Set([...Object.keys(s), ...Object.keys(g)])].sort(byCodeUnit)) {
		if (!(k in s)) out.push(`${k}: ${g[k]} (new count; not in the snapshot)`);
		else if (!(k in g)) out.push(`${k}: not counted here (snapshot ${s[k]})`);
		else if (g[k] !== s[k]) out.push(`${k}: ${g[k]} (snapshot ${s[k]}, delta ${typeof g[k] === "number" && typeof s[k] === "number" ? g[k] - s[k] : "n/a"})`);
	}
	return out;
}

// ── self-test ──────────────────────────────────────────────────────────────────────────────

/**
 * Write a minimal fixture repository under `dir`: enough of every input each section reads.
 * @param {string} dir
 */
function writeFixture(dir) {
	const put = (rel, text) => {
		mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		writeFileSync(path.join(dir, rel), text);
	};
	put("apps/console/components/shell/app-shell.tsx", "export function AppShell() { return null; }\n");
	put("apps/console/app/layout.tsx", "export default function L() { return null; }\n");
	put("apps/console/app/page.tsx", "export default function P() { return null; }\n");
	put("apps/console/app/(public)/login/page.tsx", "export default function P() { return null; }\n");
	put("apps/console/app/(private)/[org]/layout.tsx", 'import { AppShell } from "@/components/shell/app-shell";\nexport default function L() { return AppShell(); }\n');
	put("apps/console/app/(private)/[org]/page.tsx", "export const metadata = { title: 'x' };\nexport default function P() { return null; }\n");
	put("apps/console/app/(private)/[org]/projects/page.tsx", "export const metadata = { title: 'x' };\nexport default function P() { return null; }\n");
	put("apps/console/app/api/cli/projects/route.ts", "export function GET() {}\n");
	put("apps/console/e2e/flows/projects.spec.ts", 'test("x", () => page.goto("/acme/projects"));\n');
	for (const f of GITHUB_FLOWS) {
		for (const r of f.routes) put(r, "export function POST() {}\n");
		for (const c of f.code) put(/\.(?:ts|go)$/.test(c) ? c : `${c}/index.ts`, "export {};\n");
	}
	const enums = Object.keys(STATE_MACHINES)
		.filter((k) => !k.includes(":"))
		.map((k) => `export const e_${k} = pgEnum("${k}", [${STATE_MACHINES[k].terminal.concat(["a"]).map((s) => `"${s}"`).join(", ")}]);`);
	enums.push('export const pm = pgEnum("placement_mode", ["namespace", "vcluster", "dedicated"]);');
	enums.push('export const mm = pgEnum("project_management_mode", ["ui", "git"]);');
	enums.push('export const jt = pgEnum("provision_job_type", ["PLAN", "DEPLOY"]);');
	put("apps/console/lib/db/schema/enums.ts", `${enums.join("\n")}\n`);
	put("packages/support/src/enums.ts", 'export const s = pgEnum("support_case_status", ["open", "closed"]);\n');
	for (const d of Object.values(STATE_MACHINES)) if (d.declared) put(d.declared.file, `export const ${d.declared.marker} = {};\n`);
	// Each listed model test imports its machine's table, which is the link that credits it.
	for (const d of Object.values(STATE_MACHINES)) {
		for (const t of d.model_tests ?? []) {
			if (!d.declared) continue;
			const rel = path.posix.relative(path.posix.dirname(t), d.declared.file).replace(/\.tsx?$/, "");
			put(t, `import { ${d.declared.marker} } from "${rel.startsWith(".") ? rel : `./${rel}`}";\n`);
		}
	}
	put(
		"apps/console/lib/ai/mcp/surface.ts",
		'export const EXTERNAL_TOOLS = {\n\tlist_resources: { kind: "read", scope: "read", group: "resources", description: "a } in a string" },\n\t...MORE_TOOLS,\n} satisfies X;\n',
	);
	put("apps/console/lib/ai/mcp/more.ts", 'export const SCOPE = "apply";\nexport const MORE_TOOLS = {\n\trequest_apply: { kind: "write", scope: SCOPE, group: "operations" },\n};\n');
	put("apps/console/tests/lib/ai/mcp/reads.test.ts", 'it("list_resources", () => call("list_resources"));\n');
	put(
		"apps/cli/cmd/root.go",
		[
			"package cmd",
			'var rootCmd = &cobra.Command{Use: "alethia"}',
			'var projectCmd = &cobra.Command{Use: "project"}',
			'var projectListCmd = &cobra.Command{Use: "list [org]", RunE: run}',
			"func init() {",
			"\trootCmd.AddCommand(projectCmd)",
			"\tprojectCmd.AddCommand(projectListCmd)",
			'\tprojectListCmd.Flags().StringVar(&x, "limit", "", "")',
			'\tprojectCmd.PersistentFlags().StringP("env", "e", "", "")',
			"\taddYesFlag(projectListCmd, &yes)",
			"\tfor _, c := range []*cobra.Command{projectListCmd} {",
			'\t\tc.Flags().Bool(cmdmeta.DryRunFlag, false, "")',
			"\t}",
			"\tregisterShellGlobalFlags(rootCmd)",
			"}",
			"// a helper that names its flags literally, through a FlagSet local, and through another helper",
			"func addYesFlag(cmd *cobra.Command, target *bool) {",
			'\tf := cmd.Flags()',
			'\tf.BoolVarP(target, "yes", "y", false, "")',
			"\taddSelector(cmd)",
			"}",
			"// a helper that takes its names from a spec table",
			"func addSelector(cmd *cobra.Command) {",
			"\tfor _, f := range selectorFields {",
			'\t\tcmd.Flags().String(f.Flag, "", f.Usage)',
			"\t}",
			"}",
			"var selectorFields = []selectorField{",
			'\t{Flag: "type", Usage: "a {brace} in a string"},',
			"\t{Flag: selectorKeyStatus},",
			"}",
			'const selectorKeyStatus = "status"',
			"// a root helper whose names come from a Command/Key lookup",
			"func registerShellGlobalFlags(cmd *cobra.Command) {",
			'\tout := mustShellField("alethia", shellKeyOutput)',
			"\tcmd.PersistentFlags().StringP(out.Flag, out.Shorthand, out.Default, out.Usage)",
			"}",
			'var shellFields = []shellField{{Command: "alethia", Key: shellKeyOutput, Flag: "output"}}',
			"// a table filtered per command, and a catalog guard (the registerOpsVerb shape)",
			'var projectShowCmd = &cobra.Command{Use: "show"}',
			"func init() {",
			"\tprojectCmd.AddCommand(projectShowCmd)",
			"\tregisterVerb(projectShowCmd)",
			"\tregisterVerb(projectListCmd)",
			"}",
			"func registerVerb(cmd *cobra.Command) {",
			'\tpath := "alethia project " + cmd.Use',
			"\tfor _, f := range verbFields {",
			"\t\tif f.Command != path {",
			"\t\t\tcontinue",
			"\t\t}",
			'\t\tcmd.Flags().String(f.Flag, "", "")',
			"\t}",
			"\tif a, ok := actionFor(path); ok && !a.ReadOnly {",
			'\t\tcmd.Flags().Bool("force", false, "")',
			"\t}",
			"}",
			'var verbFields = []verbField{{Command: "alethia project show", Flag: "reason"}, {Command: "alethia project list", Flag: "why"}}',
			'var actions = []action{{Command: "alethia project show", ReadOnly: true}, {Command: "alethia project list"}}',
			"func actionFor(path string) (action, bool) {",
			"\tfor _, a := range actions {",
			"\t\tif a.Command == path {",
			"\t\t\treturn a, true",
			"\t\t}",
			"\t}",
			"\treturn action{}, false",
			"}",
			"var metaProject = []cmdmeta.Meta{",
			'\t{Path: "alethia project list", Examples: []cmdmeta.Example{{Cmd: "alethia project list"}}},',
			"}",
			"",
		].join("\n"),
	);
	put("apps/cli/pkg/cmdmeta/cmdmeta.go", 'package cmdmeta\nconst DryRunFlag = "dry-run"\n');
	put("apps/cli/cmd/root_test.go", "package cmd\nfunc TestList(t *testing.T) { _ = projectListCmd }\n");
	put("apps/cli/cmd/addon_bump_test.go", "package cmd\n");
	put("test/e2e/t2_cli_demo.go", 'package e2e\nvar steps = []Step{{\n\tArgv:  []string{"project", "list"},\n\tReach: CLIDriven,\n}}\n');
	put("apps/cli/pkg/clierr/registry.go", 'package clierr\nconst (\n\tExitOK = 0\n\tExitCLITooOld = 14\n)\nconst (\n\tCodeInternal = "internal"\n\tCodeDeleteBlocked = api.CodeDeleteBlocked\n)\n');
	put("apps/cli/internal/mcp/tools.go", 'package mcp\nconst (\n\tToolSetReadOnly ToolSet = "read-only"\n\tToolSetStandard ToolSet = "standard"\n)\nvar toolGroups = []string{"deploy", "inspect"}\n');
	put("apps/console/lib/cloud-providers/generated/offer-surface.json", JSON.stringify({ providers: ["aws", "hetzner"], offers: [{ gated: true }] }));
	put("apps/console/components/create-project/create-project.wizard.ts", 'export const CREATE_SOURCES = ["standard", "blank"] as const;\n');
	put("apps/console/lib/cli/project-components.ts", "const KINDS: Record<string, KindDef> = {\n\tnetwork: {},\n\tcluster: {},\n};\n");
	for (const c of ["aws", "hetzner"]) put(`test/e2e/fixtures/addon_catalog.${c}.json`, JSON.stringify([{ id: "a" }]));
	const dims = Object.entries(DIMENSION_SHAPES).filter(([, s]) => s.kind === "dimension").map(([d]) => d);
	put("scripts/e2e/resolve-dimension.sh", `DIMENSIONS="${dims.join(" ")}"\n`);
	put(".github/workflows/e2e-nightly.yml", "on:\n  workflow_dispatch:\n    inputs:\n      fabric_demo:\n        type: boolean\n");
	put("demos/proofs/aws/20261001T000000Z/provision-summary.json", JSON.stringify({ outcome: "success", dimension: "floor" }));
	put(BUDGETS_PATH, readFileSync(path.join(ROOT, BUDGETS_PATH), "utf8"));
}

/** @returns {number} 0 when every assertion held */
function selfTest() {
	let failed = 0;
	const ok = (label, pass, detail = "") => {
		console.log(`${pass ? "PASS" : "FAIL"} - ${label}${pass || detail === "" ? "" : `\n       ${detail}`}`);
		if (!pass) failed++;
	};
	const dir = mkdtempSync(path.join(tmpdir(), "px-inventory-"));
	const small = Object.fromEntries(Object.keys(FLOORS).map((k) => [k, 1]));
	const opts = { floors: small };
	const put = (rel, text) => {
		mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		writeFileSync(path.join(dir, rel), text);
	};
	const edit = (rel, fn) => put(rel, fn(readFileSync(path.join(dir, rel), "utf8")));
	const commit = () => put(INVENTORY_PATH, serialize(buildInventory(dir, opts)));
	const refused = (fn) => {
		try {
			fn();
			return null;
		} catch (err) {
			return err instanceof Refusal ? err.message : `not a refusal: ${err}`;
		}
	};
	try {
		writeFixture(dir);
		const a = serialize(buildInventory(dir, opts));
		const b = serialize(buildInventory(dir, opts));
		ok("two runs over one tree write the same bytes", a === b);
		const inv = JSON.parse(a);
		ok("the fixture's surfaces are all found", inv.counts.console_pages === 4 && inv.counts.cli_runnable === 1 && inv.counts.mcp_remote_tools === 2 && inv.counts.github_flows === 14);
		ok("a spread and a resolved constant are read (request_apply scope apply)", inv.mcp_remote.some((t) => t.name === "request_apply" && t.scope === "apply"));
		ok("a `}` inside a string does not end the tool literal early", inv.mcp_remote.find((t) => t.name === "list_resources")?.group === "resources");
		ok("a private route is private and the audit covers it", inv.console_routes.some((r) => r.route === "/[org]/projects" && r.surface === "private" && r.covered_by.audit_leg_R1_R8_T5_T7_B1_B6));
		ok("the flow heuristic finds the spec naming the route", inv.console_routes.find((r) => r.route === "/[org]/projects")?.covered_by.flow_specs_heuristic.includes("e2e/flows/projects.spec.ts"));
		ok("a public route is public and outside the audit", inv.console_routes.some((r) => r.route === "/login" && r.surface === "public" && !r.covered_by.audit_leg_R1_R8_T5_T7_B1_B6));
		ok("flags carry their persistence (*--env) and literal names", JSON.stringify(inv.cli.commands.find((c) => c.path === "project")?.flags) === '["*--env"]');
		const listFlags = JSON.stringify(inv.cli.commands.find((c) => c.path === "project list")?.flags);
		ok(
			"a helper's flags reach the command it is given: literal, FlagSet local, nested helper, spec table, constant, range loop (#9420)",
			listFlags === '["--dry-run","--force","--limit","--status","--type","--why","--yes"]',
			listFlags,
		);
		ok(
			"a table entry naming a Command applies to that command only, and a catalog guard that fails registers nothing",
			JSON.stringify(inv.cli.commands.find((c) => c.path === "project show")?.flags) === '["--reason"]',
			JSON.stringify(inv.cli.commands.find((c) => c.path === "project show")?.flags),
		);
		ok("a parent's persistent flag is folded into its child's inherited_flags", JSON.stringify(inv.cli.commands.find((c) => c.path === "project list")?.inherited_flags) === '["*--env"]');
		ok("the root's persistent flags are listed once, as global_flags", JSON.stringify(inv.cli.global_flags) === '["*--output"]', JSON.stringify(inv.cli.global_flags));
		ok("every declaration in the fixture resolves (no computed names)", inv.cli.flag_declarations_with_computed_names === 0, String(inv.cli.flag_declarations_with_computed_names));
		ok("the real-binary column reads the CLIDriven beat", inv.cli.commands.find((c) => c.path === "project list")?.covered_by.real_binary_real_control_plane === true);
		ok("an error code whose value is another package's constant is still counted", inv.cli.error_codes.includes("delete_blocked"));
		ok("exit codes are snake-cased with acronyms kept (cli_too_old)", inv.cli.exit_codes["14"] === "cli_too_old");
		ok("each array element is one line", a.split("\n").some((l) => l.startsWith('    {"route":"/[org]/projects"')));
		ok("no clock and no commit in the file", !("generated_at" in inv) && !("app_commit" in inv));

		commit();
		ok("--check passes on a freshly committed inventory", check(dir, opts).code === 0, check(dir, opts).lines.join("\n"));

		put("apps/console/app/(private)/[org]/billing/page.tsx", "export const metadata = { title: 'x' };\nexport default function P() { return null; }\n");
		let v = check(dir, opts);
		ok("a planted route with no entry fails, naming the route", v.code === 1 && v.lines.some((l) => l.startsWith("no entry: route /[org]/billing")), v.lines.join("\n"));
		rmSync(path.join(dir, "apps/console/app/(private)/[org]/billing"), { recursive: true });

		edit("apps/cli/cmd/root.go", (s) => s.replace("func init() {", 'var projectGetCmd = &cobra.Command{Use: "get", Run: run}\nfunc init() {\n\tprojectCmd.AddCommand(projectGetCmd)'));
		v = check(dir, opts);
		ok("a planted command with no entry fails, naming the command", v.code === 1 && v.lines.some((l) => l.startsWith("no entry: command project get")), v.lines.join("\n"));
		edit("apps/cli/cmd/root.go", (s) => s.replace('var projectGetCmd = &cobra.Command{Use: "get", Run: run}\n', "").replace("\n\tprojectCmd.AddCommand(projectGetCmd)", ""));

		edit("apps/console/lib/ai/mcp/more.ts", (s) => s.replace("};", '\tcancel_job: { kind: "write", scope: "plan", group: "jobs" },\n};'));
		v = check(dir, opts);
		ok("a planted remote tool with no entry fails, naming the tool", v.code === 1 && v.lines.some((l) => l.startsWith("no entry: remote MCP tool cancel_job")), v.lines.join("\n"));
		edit("apps/console/lib/ai/mcp/more.ts", (s) => s.replace('\tcancel_job: { kind: "write", scope: "plan", group: "jobs" },\n', ""));
		ok("removing the planted surfaces returns to green", check(dir, opts).code === 0, check(dir, opts).lines.join("\n"));

		rmSync(path.join(dir, "apps/console/app/(public)/login"), { recursive: true });
		v = check(dir, opts);
		ok("a deleted route leaves a stale entry, named", v.code === 1 && v.lines.some((l) => l.startsWith("stale entry: route /login")), v.lines.join("\n"));
		commit();

		put("apps/cli/cmd/more_test.go", 'package cmd\nfunc TestX(t *testing.T) { run("project") }\n');
		edit("test/e2e/t2_cli_demo.go", (s) => s.replace("CLIDriven", "ConsoleOnly"));
		v = check(dir, opts);
		ok("a covered_by change alone is stale (no membership change), with the fix command", v.code === 1 && v.lines[0].startsWith("stale:") && v.lines.at(-1)?.includes(REGENERATE), v.lines.join("\n"));
		edit("test/e2e/t2_cli_demo.go", (s) => s.replace("ConsoleOnly", "CLIDriven"));
		rmSync(path.join(dir, "apps/cli/cmd/more_test.go"));

		put("apps/console/app/api/git/github/uninstall/route.ts", "export function POST() {}\n");
		ok("a GitHub route no flow claims is a refusal naming it", (refused(() => buildInventory(dir, opts)) ?? "").includes("apps/console/app/api/git/github/uninstall/route.ts"));
		rmSync(path.join(dir, "apps/console/app/api/git/github/uninstall"), { recursive: true });

		edit("apps/console/lib/db/schema/enums.ts", (s) => `${s}export const z = pgEnum("widget_status", ["on", "off"]);\n`);
		ok("a state machine with no declaration is a refusal naming it", (refused(() => buildInventory(dir, opts)) ?? "").includes("widget_status"));
		edit("apps/console/lib/db/schema/enums.ts", (s) => s.replace('export const z = pgEnum("widget_status", ["on", "off"]);\n', ""));

		// #9495: two machines whose names share a prefix. widget_part's model test must not credit
		// widget, and a test is credited only through the row that lists it AND its import of the table.
		{
			edit("apps/console/lib/db/schema/enums.ts", (s) => `${s}export const w1 = pgEnum("widget_status", ["on", "off"]);\nexport const w2 = pgEnum("widget_part_status", ["on", "off"]);\n`);
			put("apps/console/lib/state-machines/widget.ts", "export const WIDGET_EVENTS = {};\n");
			put("apps/console/lib/state-machines/widget-part.ts", "export const WIDGET_PART_EVENTS = {};\n");
			put("apps/console/tests/exercise/state/widget-part-model.test.ts", 'import type { X } from "@/lib/state-machines/widget";\nimport { WIDGET_PART_EVENTS } from "@/lib/state-machines/widget-part";\n');
			const widgetPart = {
				name: "widget part",
				table: "explicit",
				declared: { file: "apps/console/lib/state-machines/widget-part.ts", marker: "WIDGET_PART_EVENTS" },
				terminal: [],
				tests: "",
				model_tests: ["apps/console/tests/exercise/state/widget-part-model.test.ts"],
			};
			const widget = { name: "widget", table: "explicit", declared: { file: "apps/console/lib/state-machines/widget.ts", marker: "WIDGET_EVENTS" }, terminal: [], tests: "" };
			const machines = { ...STATE_MACHINES, widget_status: widget, widget_part_status: widgetPart };
			const read = (m, d = undefined) => {
				try {
					return machinesSection(makeTree(dir), m, d);
				} catch (err) {
					return String(err);
				}
			};
			const got = read(machines);
			const row = (key) => (Array.isArray(got) ? got.find((r) => r.enum === key)?.covered_by : undefined);
			ok("a model test named for one machine does not credit another whose name is its prefix", row("widget_status")?.model_based === false, JSON.stringify(got).slice(0, 300));
			ok("the machine whose row lists the test and whose table it imports is credited", row("widget_part_status")?.model_based === true, JSON.stringify(got).slice(0, 300));

			const wrong = read({ ...machines, widget_status: { ...widget, model_tests: widgetPart.model_tests } });
			ok("listing a test that imports only another machine's table (or only its types) is a refusal", typeof wrong === "string" && wrong.includes("widget_status") && wrong.includes("imports none"), String(wrong).slice(0, 300));
			const missing = read({ ...machines, widget_part_status: { ...widgetPart, model_tests: ["apps/console/tests/exercise/state/gone.test.ts"] } });
			ok("a listed model test that does not exist is a refusal", typeof missing === "string" && missing.includes("does not exist"), String(missing).slice(0, 300));
			const census = [{ enum: "widget_status", table: { file: "apps/console/lib/state-machines/widget.ts", marker: "WIDGET_EVENTS" }, tableModule: "apps/console/lib/state-machines/widget.ts" }];
			const undeclaredRow = read({ ...machines, widget_status: { ...widget, declared: undefined } }, census);
			ok("a machine the census declares but its row does not is a refusal", typeof undeclaredRow === "string" && undeclaredRow.includes("the census declares widget_status"), String(undeclaredRow).slice(0, 300));

			edit("apps/console/lib/db/schema/enums.ts", (s) => s.replace('export const w1 = pgEnum("widget_status", ["on", "off"]);\nexport const w2 = pgEnum("widget_part_status", ["on", "off"]);\n', ""));
			rmSync(path.join(dir, "apps/console/lib/state-machines/widget.ts"));
			rmSync(path.join(dir, "apps/console/lib/state-machines/widget-part.ts"));
			rmSync(path.join(dir, "apps/console/tests/exercise/state/widget-part-model.test.ts"));
		}

		ok("the real floors refuse the fixture (a short read is not a pass)", (refused(() => buildInventory(dir, {})) ?? "").includes("below its census floor"));
		ok("a census disagreement is a refusal", (refused(() => buildInventory(dir, { ...opts, censusRunnable: 99 })) ?? "").includes("drifted"));
		ok("the census count is read from its --json", runnableFromCensus({ censuses: [{ name: "examples", rendered: "0 of 183 runnable commands without an example" }] }) === 183);

		edit("apps/console/lib/ai/mcp/surface.ts", () => "export const EXTERNAL_TOOLS = {} satisfies X;\n");
		edit("apps/console/lib/ai/mcp/more.ts", () => "export {};\n");
		ok("zero remote tools is a refusal, not an empty pass", (refused(() => buildInventory(dir, opts)) ?? "").includes("mcp_remote_tools is 0"));
		writeFixture(dir);
		for (const p of ["apps/console/app/page.tsx", "apps/console/app/(public)", "apps/console/app/(private)/[org]/page.tsx", "apps/console/app/(private)/[org]/projects"]) {
			rmSync(path.join(dir, p), { recursive: true, force: true });
		}
		ok("zero routes is a refusal", refused(() => buildInventory(dir, opts)) !== null);
		writeFixture(dir);
		edit("apps/cli/cmd/root.go", () => "package cmd\n");
		ok("zero commands is a refusal", (refused(() => buildInventory(dir, opts)) ?? "").includes("cobra"));
		writeFixture(dir);
		rmSync(path.join(dir, INVENTORY_PATH));
		ok("a missing committed inventory is a refusal", check(dir, opts).lines[0].startsWith("REFUSED"));

		const catalogDoc = JSON.stringify({ catalog: [{ name: "project_list", command: "alethia project list", read_only: true, destructive: false, idempotent: true, tool_sets: ["read-only", "standard"] }] });
		const tools = readMcpCatalog(catalogDoc);
		ok("the binary's catalog is read", tools.length === 1 && tools[0].name === "project_list");
		ok("a document with no catalog is refused", (() => {
			try {
				readMcpCatalog('{"tools": []}');
				return false;
			} catch {
				return true;
			}
		})());
		ok("an unmeasured local list fails --check-mcp-local", checkMcpLocal({ mcp_local: { tools: null } }, tools).code === 1);
		ok("a matching local list passes", checkMcpLocal({ mcp_local: { tools } }, tools).code === 0);
		ok("a local tool the binary adds is named", checkMcpLocal({ mcp_local: { tools: [] } }, tools).lines[0] === "no entry: local MCP tool project_list");
		ok("a local tool whose sets changed is named", checkMcpLocal({ mcp_local: { tools: [{ ...tools[0], tool_sets: ["standard"] }] } }, tools).lines[0].startsWith("changed:"));
		ok("snapshot deltas name each changed count", snapshotDeltas({ counts: { a: 2, b: 1 } }, { counts: { a: 1, b: 1, c: 3 } }).join("|") === "a: 2 (snapshot 1, delta 1)|c: not counted here (snapshot 3)");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log(failed === 0 ? "\nself-test: all passed" : `\nself-test: ${failed} FAILED`);
	return failed === 0 ? 0 : 1;
}

// ── entry ──────────────────────────────────────────────────────────────────────────────────

const USAGE = [
	"Usage: node scripts/exercise/inventory.mjs --write [--mcp-local <file>]",
	"       node scripts/exercise/inventory.mjs --check",
	"       node scripts/exercise/inventory.mjs --check-mcp-local <file>",
	"       node scripts/exercise/inventory.mjs --json",
	"       node scripts/exercise/inventory.mjs --compare-snapshot <file>",
	"       node scripts/exercise/inventory.mjs --self-test",
].join("\n");

/**
 * The committed inventory, or null when there is none yet.
 * @returns {Record<string, any>|null}
 */
function committedInventory() {
	try {
		return JSON.parse(readFileSync(path.join(ROOT, INVENTORY_PATH), "utf8"));
	} catch {
		return null;
	}
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const argv = process.argv.slice(2);
	const [mode, arg] = argv;
	const known = ["--write", "--check", "--check-mcp-local", "--json", "--compare-snapshot", "--self-test", "--help", "-h"];
	if (!known.includes(mode ?? "")) {
		console.error(`inventory: ${mode === undefined ? "a mode is required" : `unknown argument ${mode}`}\n\n${USAGE}`);
		process.exit(2);
	}
	try {
		if (mode === "--help" || mode === "-h") {
			console.log(USAGE);
		} else if (mode === "--self-test") {
			process.exit(selfTest());
		} else if (mode === "--check") {
			const v = check(ROOT, { censusRunnable: censusRunnable(ROOT) });
			for (const l of v.lines) (v.code === 0 ? console.log : console.error)(l);
			process.exit(v.code);
		} else if (mode === "--check-mcp-local") {
			if (arg === undefined) throw new Refusal("--check-mcp-local needs the file `alethia mcp -o json` wrote");
			const committed = committedInventory();
			if (committed === null) throw new Refusal(`${INVENTORY_PATH} is missing`);
			const fromBinary = readMcpCatalog(readFileSync(arg, "utf8"));
			const v = checkMcpLocal(committed, fromBinary);
			for (const l of v.lines) (v.code === 0 ? console.log : console.error)(l);
			if (v.code !== 0) {
				console.error("\nThe regenerated mcp_local.tools, for reference:");
				console.error(JSON.stringify(fromBinary));
			}
			process.exit(v.code);
		} else {
			const localFile = argv.indexOf("--mcp-local");
			const tools =
				localFile !== -1
					? readMcpCatalog(readFileSync(argv[localFile + 1], "utf8"))
					: (committedInventory()?.mcp_local?.tools ?? null);
			const inv = buildInventory(ROOT, { mcpLocalTools: tools, censusRunnable: censusRunnable(ROOT) });
			if (mode === "--write") {
				mkdirSync(path.dirname(path.join(ROOT, INVENTORY_PATH)), { recursive: true });
				writeFileSync(path.join(ROOT, INVENTORY_PATH), serialize(inv));
				console.log(`wrote ${INVENTORY_PATH}${tools === null ? " (mcp_local.tools NOT MEASURED: pass --mcp-local <alethia mcp -o json output>)" : ""}`);
			} else if (mode === "--json") {
				process.stdout.write(serialize(inv));
			} else {
				if (arg === undefined) throw new Refusal("--compare-snapshot needs the snapshot file");
				const deltas = snapshotDeltas(inv, JSON.parse(readFileSync(arg, "utf8")));
				console.log(deltas.length === 0 ? "no count differs from the snapshot" : deltas.join("\n"));
			}
		}
	} catch (err) {
		console.error(`${err instanceof Refusal ? "REFUSED" : "inventory: error"}: ${/** @type {Error} */ (err).message}`);
		process.exit(1);
	}
}
