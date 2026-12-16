// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The inventory's sections, one function each, every one reading the tree it is handed and nothing
// else (no clock, no git, no network), so two runs over one tree produce the same bytes.
//
// Each section returns its entries SORTED and states its method in `METHODS` beside the number,
// because a count whose method is not written down next to it is three greps giving three answers
// (#4373). A section that cannot find what it reads THROWS: the caller turns that into a refusal,
// never into an empty list.

import { collectConsoleRoutes } from "../../lib/console-routes.mjs";
import { literalEnd, parseCommands, parseEdges, parseFuncs, parseRegistry, reachableCommands } from "./go-parse.mjs";
import { DIMENSION_SHAPES, GITHUB_FLOWS, GITHUB_ROUTE_ROOTS, SHAPE_RULES, STATE_MACHINES } from "./declarations.mjs";
import { exportConstValue, objectEntries, stringArray, stringLiteral } from "./ts-parse.mjs";
import { byCodeUnit } from "./tree.mjs";

/** @typedef {import("./tree.mjs").Tree} Tree */

/** How each section was enumerated. Printed into the inventory, so every number carries its method. */
export const METHODS = {
	console_routes:
		"every page.{tsx,ts,jsx,js} under apps/console/app, route = path minus (group) and @slot segments; private = the audit seam (collectConsoleRoutes in scripts/lib/console-routes.mjs); flow_specs_heuristic = apps/console/e2e/** files (audit/ excluded) containing the route's last two static segments",
	api_routes: "every route.ts under apps/console/app; family = /api/<first segment>, or page-level outside /api",
	cli: "scripts/check-cli-surface.mjs parseCommands/parseEdges/parseFuncs/reachableCommands/parseRegistry (copied verbatim in scripts/exercise/lib/go-parse.mjs and held to the census's runnable count at run time), plus a <cmdVar>.Flags()/PersistentFlags() declaration scan with a literal name and spec.RegisterFlags(<cmd>, <spec>) Flag: fields; real-binary coverage = Argv beats with Reach: CLIDriven in test/e2e/t2_cli_demo.go",
	mcp_remote:
		"EXTERNAL_TOOLS in apps/console/lib/ai/mcp/surface.ts with every ...SPREAD resolved to its export const under apps/console/lib/ai/mcp/; kind/scope/group read as literals or resolved constants",
	mcp_local:
		"`alethia mcp -o json` (apps/cli/cmd/mcp.go), the catalog of the tool rule in apps/cli/internal/mcp/tools.go; the Go job regenerates and checks it (inventory.mjs --check-mcp-local); toolsets and groups read from tools.go",
	github_flows:
		"declared in scripts/exercise/lib/declarations.mjs (GITHUB_FLOWS); every path checked to exist and every route.ts under the GitHub route roots claimed by a flow",
	catalog:
		"clouds: offer-surface.json providers; sources: CREATE_SOURCES (create-project.wizard.ts); placement_mode and project_management_mode pgEnums; component kinds: KINDS (lib/cli/project-components.ts); add-ons: test/e2e/fixtures/addon_catalog.<cloud>.json; dimensions: DIMENSIONS in scripts/e2e/resolve-dimension.sh mapped through DIMENSION_SHAPES; proofs: demos/proofs/<cloud>/<stamp>/provision-summary.json with outcome success",
	state_machines:
		"every pgEnum whose name carries status/state in apps/console/lib/db/schema/*.ts, plus the package and client machines that declare a table (STATE_MACHINES in declarations.mjs); states always read from the code",
};

// ── console ────────────────────────────────────────────────────────────────────────────────

const PAGE_FILE = /\/page\.(?:tsx|ts|jsx|js)$/;
const CONSOLE_APP = "apps/console/app";

/**
 * The URL a Next app-router file serves: route groups `(x)` and parallel slots `@x` dropped.
 * @param {string} file repo-relative, under apps/console/app
 * @returns {string}
 */
export function routeOf(file) {
	const segs = file
		.slice(CONSOLE_APP.length + 1)
		.split("/")
		.slice(0, -1)
		.filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
	return `/${segs.join("/")}`;
}

/**
 * The file-name stem a visual baseline for `route` carries (R11, PX-L1): `/` is `root`, every other
 * route drops its brackets and joins segments with `__`. A baseline counts when a file under
 * apps/console/e2e/audit/__screenshots__/ starts with `<stem>-`.
 * @param {string} route
 * @returns {string}
 */
export function baselineStem(route) {
	if (route === "/") return "root";
	return route.slice(1).replace(/[[\]]/g, "").replace(/\//g, "__");
}

/**
 * @param {Tree} tree
 * @param {{routeClasses: Map<string, string>, measuredClasses: Set<string>}} budgets
 *        route → class from perf-budgets.yaml, and the classes whose lab LCP row is measured
 */
export function consoleSection(tree, budgets) {
	const pages = tree.list(CONSOLE_APP, (rel) => PAGE_FILE.test(rel));
	if (pages.length === 0) throw new Error(`no page file under ${CONSOLE_APP}`);
	const seam = collectConsoleRoutes({ repoRoot: tree.root });
	const privateFiles = new Set(seam.routes.map((r) => r.file));
	for (const f of pages) {
		if (f.includes("/(private)/") && !privateFiles.has(f)) {
			throw new Error(`${f} is under (private) but not in the audit's route seam — the two disagree about the denominator`);
		}
	}
	const e2e = tree
		.list("apps/console/e2e", (rel) => /\.(?:ts|tsx)$/.test(rel) && !rel.startsWith("apps/console/e2e/audit/"))
		.map((rel) => ({ rel: rel.slice("apps/console/".length), text: tree.read(rel) }));
	const auditFiles = tree.list("apps/console/e2e/audit", (rel) => /\.(?:ts|tsx|mjs)$/.test(rel));
	const publicAudited = auditFiles.some((rel) => /--scope public|scope:\s*["'](?:public|\(public\))["']/.test(tree.read(rel)));
	const baselines = tree
		.list("apps/console/e2e/audit/__screenshots__")
		.map((rel) => rel.split("/").pop() ?? "");

	const routes = pages.map((file) => {
		const route = routeOf(file);
		const surface = privateFiles.has(file) ? "private" : "public";
		const statics = route.split("/").filter((s) => s !== "" && !s.startsWith("["));
		const key = statics.slice(-2).join("/");
		const flows = key === "" ? [] : e2e.filter((f) => f.text.includes(key)).map((f) => f.rel);
		const cls = budgets.routeClasses.get(route);
		const stem = baselineStem(route);
		return {
			route,
			file,
			surface,
			covered_by: {
				audit_leg_R1_R8_T5_T7_B1_B6: surface === "private" || publicAudited,
				flow_specs_heuristic: flows,
				web_vitals_budget: cls !== undefined && budgets.measuredClasses.has(cls),
				visual_baseline: baselines.some((b) => b.startsWith(`${stem}-`)),
			},
		};
	});
	routes.sort((a, b) => byCodeUnit(a.route, b.route));
	for (let i = 1; i < routes.length; i++) {
		if (routes[i].route === routes[i - 1].route) {
			throw new Error(`two page files serve ${routes[i].route}: ${routes[i - 1].file} and ${routes[i].file}`);
		}
	}

	const handlers = tree.list(CONSOLE_APP, (rel) => rel.endsWith("/route.ts"));
	const apiRoutes = handlers
		.map((file) => {
			const route = routeOf(file);
			const segs = route.split("/");
			const family = segs[1] === "api" && segs[2] ? `/api/${segs[2]}` : "page-level";
			return { route, family };
		})
		.sort((a, b) => byCodeUnit(a.route, b.route));
	/** @type {Record<string, number>} */
	const families = {};
	for (const r of apiRoutes) families[r.family] = (families[r.family] ?? 0) + 1;
	return { routes, apiRoutes, families: sortKeys(families) };
}

// ── cli ────────────────────────────────────────────────────────────────────────────────────

const FLAG_DECL =
	/^(?:String|Bool|Int|Int8|Int16|Int32|Int64|Uint|Uint8|Uint16|Uint32|Uint64|Float32|Float64|Duration|StringArray|StringSlice|IntSlice|Int32Slice|Int64Slice|UintSlice|Float32Slice|Float64Slice|BoolSlice|DurationSlice|Count|StringToString|StringToInt|IP|IPSlice|IPMask|IPNet|BytesHex|BytesBase64)?(?:Var)?P?$/;

/**
 * The argument text of the call whose `(` is at `open`, Go literals respected.
 * @param {string} src
 * @param {number} open
 * @returns {string}
 */
function goCallArgs(src, open) {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const skip = literalEnd(src, i);
		if (skip !== -1) {
			i = skip;
			continue;
		}
		if (src[i] === "(") depth++;
		else if (src[i] === ")") {
			depth--;
			if (depth === 0) return src.slice(open + 1, i);
		}
	}
	return "";
}

/**
 * Flag declarations per command variable: `<cmd>.Flags().X(…"name"…)` and the persistent form,
 * and `spec.RegisterFlags(<cmd>, <spec>)` whose `spec.Spec{…}` literal names its fields' `Flag:`.
 * A declaration whose name is not a literal is counted in `computed` and named nowhere.
 * @param {Tree} tree
 * @param {string[]} files
 * @param {Set<string>} cmdVars
 * @returns {{flags: Map<string, string[]>, computed: number}}
 */
function scanFlags(tree, files, cmdVars) {
	/** @type {Map<string, Set<string>>} */
	const flags = new Map();
	let computed = 0;
	const add = (cmd, name) => {
		if (!flags.has(cmd)) flags.set(cmd, new Set());
		flags.get(cmd)?.add(name);
	};
	/** @type {Map<string, string>} */
	const specs = new Map();
	for (const file of files) {
		const src = tree.read(file);
		for (const m of src.matchAll(/^var\s+([A-Za-z0-9_]+)\s*=\s*spec\.Spec\{/gm)) {
			specs.set(m[1], src.slice(m.index, m.index + 20000));
		}
	}
	for (const file of files) {
		const src = tree.read(file);
		for (const m of src.matchAll(/\b([A-Za-z0-9_]+)\.(Persistent)?Flags\(\)\.([A-Za-z0-9]+)\(/g)) {
			if (!cmdVars.has(m[1]) || !FLAG_DECL.test(m[3]) || m[3] === "") continue;
			const args = goCallArgs(src, (m.index ?? 0) + m[0].length - 1);
			const name = /"((?:[^"\\]|\\.)*)"/.exec(args);
			const firstArg = args.split(",")[m[3].includes("Var") ? 1 : 0]?.trim() ?? "";
			if (name === null || !firstArg.startsWith('"')) {
				computed++;
				continue;
			}
			add(m[1], `${m[2] ? "*" : ""}--${name[1]}`);
		}
		for (const m of src.matchAll(/spec\.Register(Persistent)?Flags\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\)/g)) {
			const body = specs.get(m[3]);
			if (!cmdVars.has(m[2]) || body === undefined) {
				computed++;
				continue;
			}
			const open = body.indexOf("{");
			let depth = 0;
			let end = open;
			for (let i = open; i < body.length; i++) {
				const skip = literalEnd(body, i);
				if (skip !== -1) {
					i = skip;
					continue;
				}
				if (body[i] === "{") depth++;
				else if (body[i] === "}" && --depth === 0) {
					end = i;
					break;
				}
			}
			for (const f of body.slice(open, end).matchAll(/\bFlag:\s*"([^"]+)"/g)) add(m[2], `${m[1] ? "*" : ""}--${f[1]}`);
		}
	}
	/** @type {Map<string, string[]>} */
	const out = new Map();
	for (const [cmd, set] of flags) out.set(cmd, [...set].sort(byCodeUnit));
	return { flags: out, computed };
}

/**
 * `snake_case` of a Go identifier tail, acronym runs kept together: `CLITooOld` → `cli_too_old`.
 * @param {string} s
 * @returns {string}
 */
export function snake(s) {
	return s
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase();
}

/**
 * @param {Tree} tree
 */
export function cliSection(tree) {
	const files = tree.list("apps/cli/cmd", (rel) => rel.endsWith(".go") && !rel.endsWith("_test.go"));
	if (files.length === 0) throw new Error("no non-test .go file under apps/cli/cmd");
	const tests = tree.list("apps/cli/cmd", (rel) => rel.endsWith("_test.go")).map((rel) => tree.read(rel));
	const cmds = parseCommands(tree, files);
	if (cmds.size === 0) throw new Error("parsed zero cobra command literals under apps/cli/cmd");
	const funcs = parseFuncs(tree, files);
	const { edges } = parseEdges(tree, files, funcs);
	const { reachable } = reachableCommands(cmds, edges);
	const registry = new Map(parseRegistry(tree, files).map((e) => [e.path, e]));
	const { flags, computed } = scanFlags(tree, files, new Set(cmds.keys()));

	const demo = tree.exists("test/e2e/t2_cli_demo.go") ? tree.read("test/e2e/t2_cli_demo.go") : "";
	if (demo === "") throw new Error("test/e2e/t2_cli_demo.go is missing — the real-binary column has no source");
	const driven = new Set();
	const beats = [...demo.matchAll(/\bArgv:\s*\[\]string\{([^}]*)\}/g)];
	beats.forEach((m, i) => {
		const until = beats[i + 1]?.index ?? demo.length;
		const reach = /\bReach:\s*([A-Za-z0-9_]+)/.exec(demo.slice(m.index, until));
		if (reach?.[1] !== "CLIDriven") return;
		driven.add([...m[1].matchAll(/"([^"]+)"/g)].map((w) => w[1]).join(" "));
	});
	const matrixFiles = tree.list("apps/cli/internal/matrix").map((rel) => tree.read(rel));

	const commands = reachable
		.map(({ cmd, path }) => {
			const rel = path.replace(/^alethia /, "");
			const words = rel.split(" ").map((w) => `"${w}"`).join(", ");
			const varRe = new RegExp(`\\b${cmd.varName}\\b`);
			return {
				path: rel,
				runnable: cmd.runnable,
				positionals: cmd.positionals,
				flags: flags.get(cmd.varName) ?? [],
				file: cmd.file,
				covered_by: {
					go_unit_fake_client: cmd.runnable && tests.some((t) => varRe.test(t) || t.includes(words)),
					registry_example: (registry.get(path)?.examples ?? 0) > 0,
					real_binary_real_control_plane: driven.has(rel),
					matrix_valid_invalid_edge: matrixFiles.some((t) => t.includes(`"${path}"`)),
				},
			};
		})
		.sort((a, b) => byCodeUnit(a.path, b.path));

	const hidden = [...cmds.values()]
		.filter((c) => c.hidden)
		.map((c) => ({ var: c.varName, file: c.file }))
		.sort((a, b) => byCodeUnit(a.var, b.var));

	const registrySrc = tree.read("apps/cli/pkg/clierr/registry.go");
	/** @type {Record<string, string>} */
	const exitCodes = {};
	for (const m of registrySrc.matchAll(/^\s*Exit([A-Za-z]+)\s*=\s*(\d+)\s*$/gm)) exitCodes[m[2]] = snake(m[1]);
	// A code whose value is another package's constant (`CodeDeleteBlocked = api.CodeDeleteBlocked`)
	// is recorded by its own name in snake case: the value is not in this file, and dropping it
	// would make the registry read one code short.
	const errorCodes = [...registrySrc.matchAll(/^\s*Code([A-Za-z]+)\s*=\s*(?:"([a-z_]+)"|[A-Za-z_.]+)\s*$/gm)]
		.map((m) => m[2] ?? snake(m[1]))
		.sort(byCodeUnit);
	if (Object.keys(exitCodes).length === 0 || errorCodes.length === 0) {
		throw new Error("apps/cli/pkg/clierr/registry.go: read zero exit codes or zero error codes");
	}
	const sortedExit = Object.fromEntries(Object.entries(exitCodes).sort((a, b) => Number(a[0]) - Number(b[0])));
	return {
		root: "alethia",
		exit_codes: sortedExit,
		error_codes: errorCodes,
		error_codes_source: "apps/cli/pkg/clierr/registry.go",
		hidden_literals: hidden,
		flag_declarations_with_computed_names: computed,
		commands,
	};
}

// ── mcp ────────────────────────────────────────────────────────────────────────────────────

const MCP_DIR = "apps/console/lib/ai/mcp";

/**
 * @param {Tree} tree
 */
export function mcpRemoteSection(tree) {
	const files = tree.list(MCP_DIR, (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"));
	const srcOf = new Map(files.map((f) => [f, tree.read(f)]));
	/** @param {string} name @returns {{file: string, src: string, at: number}|null} */
	const findConst = (name) => {
		for (const [file, src] of srcOf) {
			const at = exportConstValue(src, name);
			if (at !== -1) return { file, src, at };
		}
		return null;
	};
	/** @param {string} raw */
	const scalar = (raw) => {
		const t = raw.trim();
		if (t === "null") return null;
		const lit = stringLiteral(t);
		if (lit !== null) return lit;
		const c = findConst(t.replace(/\s+satisfies\s+.*$/, ""));
		if (c === null) throw new Error(`${MCP_DIR}: cannot resolve the constant ${t}`);
		const end = c.src.indexOf("\n", c.at);
		const v = stringLiteral(c.src.slice(c.at, end).replace(/;\s*$/, "").replace(/\s+satisfies\s+.*$/, ""));
		if (v === null) throw new Error(`${c.file}: ${t} is not a string constant`);
		return v;
	};

	const root = findConst("EXTERNAL_TOOLS");
	if (root === null) throw new Error(`${MCP_DIR}: no EXTERNAL_TOOLS`);
	/** @type {Array<{name: string, kind: string|null, scope: string|null, group: string|null, source: string}>} */
	const tools = [];
	/** @param {{file: string, src: string, at: number}} where @param {string[]} seen */
	const walk = (where, seen) => {
		for (const e of objectEntries(where.src, where.at)) {
			if (e.spread !== null) {
				if (seen.includes(e.spread)) throw new Error(`spread cycle at ${e.spread}`);
				const next = findConst(e.spread);
				if (next === null) throw new Error(`${where.file}: cannot resolve ...${e.spread}`);
				walk(next, [...seen, e.spread]);
				continue;
			}
			if (e.key === null || !e.value.startsWith("{")) throw new Error(`${where.file}: an EXTERNAL_TOOLS entry is not a literal: ${e.value.slice(0, 60)}`);
			const fields = new Map(objectEntries(e.value, 0).map((f) => [f.key, f.value]));
			const field = (k) => (fields.has(k) ? scalar(/** @type {string} */ (fields.get(k))) : null);
			tools.push({ name: e.key, kind: field("kind"), scope: field("scope"), group: field("group"), source: where.file });
		}
	};
	walk(root, []);

	const unitTests = tree.list("apps/console/tests/lib/ai/mcp").map((rel) => tree.read(rel));
	const agentPath = tree.list("scripts/e2e/agent").map((rel) => tree.read(rel));
	const exercise = tree.list("apps/console/tests/exercise/mcp").map((rel) => ({ rel, text: tree.read(rel) }));
	const wholeSurface = (text) => /\blistExternalTools\(|\bEXTERNAL_TOOLS\b/.test(text);
	/** @param {string} kind @param {string} name */
	const layer = (kind, name) =>
		exercise.some((f) => f.rel.includes(kind) && (f.text.includes(`"${name}"`) || wholeSurface(f.text)));

	return tools
		.map((t) => ({
			...t,
			covered_by: {
				unit_handler_test: unitTests.some((x) => x.includes(`"${t.name}"`) || x.includes(`${t.name}:`) || x.includes(`.${t.name}`)),
				scripted_client_b3_agent_path: agentPath.some((x) => x.includes(`"${t.name}"`) || x.includes(`'${t.name}'`)),
				schema_fuzz: layer("fuzz", t.name),
				scope_refusal_matrix: layer("refusal", t.name),
			},
		}))
		.sort((a, b) => byCodeUnit(a.name, b.name));
}

/**
 * The local server's tool sets and groups, read from tools.go. The tool list itself comes from the
 * binary (`alethia mcp -o json`); see readMcpCatalog.
 * @param {Tree} tree
 */
export function mcpLocalShape(tree) {
	const src = tree.read("apps/cli/internal/mcp/tools.go");
	const sets = [...src.matchAll(/^\s*ToolSet[A-Za-z]+\s+ToolSet\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
	const groups = /var toolGroups = \[\]string\{([^}]*)\}/.exec(src);
	if (sets.length === 0 || groups === null) throw new Error("apps/cli/internal/mcp/tools.go: no ToolSet constants or toolGroups");
	return { toolsets: sets, groups: [...groups[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) };
}

/**
 * The tool list from `alethia mcp -o json`, normalised and sorted. Throws on any other shape.
 * @param {string} text the command's stdout
 * @returns {Array<{name: string, command: string, read_only: boolean, destructive: boolean, tool_sets: string[]}>}
 */
export function readMcpCatalog(text) {
	const doc = JSON.parse(text);
	if (!Array.isArray(doc?.catalog) || doc.catalog.length === 0) {
		throw new Error("not the output of `alethia mcp -o json`: no non-empty `catalog` array");
	}
	return doc.catalog
		.map((t) => {
			if (typeof t.name !== "string" || typeof t.command !== "string" || !Array.isArray(t.tool_sets)) {
				throw new Error(`catalog entry has the wrong shape: ${JSON.stringify(t).slice(0, 120)}`);
			}
			return {
				name: t.name,
				command: t.command,
				read_only: t.read_only === true,
				destructive: t.destructive === true,
				tool_sets: [...t.tool_sets],
			};
		})
		.sort((a, b) => byCodeUnit(a.name, b.name));
}

// ── github ─────────────────────────────────────────────────────────────────────────────────

/**
 * @param {Tree} tree
 */
export function githubSection(tree) {
	const claimed = new Set(GITHUB_FLOWS.flatMap((f) => f.routes));
	for (const root of GITHUB_ROUTE_ROOTS) {
		for (const rel of tree.list(root, (r) => r.endsWith("/route.ts"))) {
			if (!claimed.has(rel)) throw new Error(`the GitHub route ${rel} has no flow in GITHUB_FLOWS (scripts/exercise/lib/declarations.mjs)`);
		}
	}
	const tests = tree.list("apps/console/tests", (rel) => /\.test\.tsx?$/.test(rel)).map((rel) => tree.read(rel));
	const realE2e = [...tree.list("apps/console/e2e/exercise/github"), ...tree.list("test/exercise/github")].map((rel) => tree.read(rel));
	return GITHUB_FLOWS.map((f) => {
		for (const p of [...f.routes, ...f.code]) {
			if (!tree.exists(p)) throw new Error(`GITHUB_FLOWS ${f.id} names ${p}, which is not in the tree`);
		}
		const unit = f.code.some((p) => {
			if (p.startsWith("apps/cli/")) return tree.exists(p.replace(/\.go$/, "_test.go"));
			const spec = `@/${p.slice("apps/console/".length).replace(/\.tsx?$/, "")}`;
			return tests.some((t) => t.includes(spec));
		});
		return {
			id: f.id,
			flow: f.flow,
			routes: f.routes,
			entries: f.entries,
			code: f.code,
			covered_by: { unit_or_integration: unit, real_github_e2e: realE2e.some((t) => t.includes(`"${f.id}"`)) },
		};
	});
}

// ── catalog ────────────────────────────────────────────────────────────────────────────────

/**
 * The values of `pgEnum("<name>", [...])` anywhere in `files`.
 * @param {Tree} tree
 * @param {string[]} files
 * @returns {Map<string, {values: string[], file: string}>}
 */
export function pgEnums(tree, files) {
	/** @type {Map<string, {values: string[], file: string}>} */
	const out = new Map();
	for (const file of files) {
		const src = tree.read(file);
		for (const m of src.matchAll(/pgEnum\(\s*"([a-z0-9_]+)"\s*,\s*\[/g)) {
			const open = (m.index ?? 0) + m[0].length - 1;
			out.set(m[1], { values: stringArray(src, open), file });
		}
	}
	return out;
}

/**
 * @param {Tree} tree
 */
export function catalogSection(tree) {
	const offer = JSON.parse(tree.read("apps/console/lib/cloud-providers/generated/offer-surface.json"));
	const clouds = offer.providers;
	if (!Array.isArray(clouds) || clouds.length === 0) throw new Error("offer-surface.json: no providers");
	const wizard = tree.read("apps/console/components/create-project/create-project.wizard.ts");
	const sources = stringArray(wizard, exportConstValue(wizard, "CREATE_SOURCES"));
	const enums = pgEnums(tree, tree.list("apps/console/lib/db/schema", (r) => r.endsWith(".ts")));
	const placements = enums.get("placement_mode")?.values;
	const management = enums.get("project_management_mode")?.values;
	const jobTypes = enums.get("provision_job_type")?.values;
	if (!placements || !management || !jobTypes) throw new Error("schema: placement_mode, project_management_mode or provision_job_type missing");
	const comp = tree.read("apps/console/lib/cli/project-components.ts");
	const kindsAt = comp.search(/const KINDS\b[^=]*=\s*\{/);
	if (kindsAt === -1) throw new Error("project-components.ts: no KINDS");
	const kinds = objectEntries(comp, comp.indexOf("{", comp.indexOf("=", kindsAt)))
		.map((e) => e.key)
		.filter((k) => k !== null);
	/** @type {Record<string, number>} */
	const addons = {};
	for (const c of clouds) {
		const rel = `test/e2e/fixtures/addon_catalog.${c}.json`;
		const doc = JSON.parse(tree.read(rel));
		const list = Array.isArray(doc) ? doc : (doc.addons ?? doc.catalog ?? doc.items);
		if (!Array.isArray(list)) throw new Error(`${rel}: not a list of add-ons`);
		addons[c] = list.length;
	}
	const dimSrc = tree.read("scripts/e2e/resolve-dimension.sh");
	const dims = /^DIMENSIONS="([^"]+)"/m.exec(dimSrc)?.[1].split(/\s+/) ?? [];
	if (dims.length === 0) throw new Error("resolve-dimension.sh: no DIMENSIONS");
	const nightly = tree.read(".github/workflows/e2e-nightly.yml");
	for (const d of dims) if (!(d in DIMENSION_SHAPES)) throw new Error(`dimension ${d} has no row in DIMENSION_SHAPES`);
	for (const [d, s] of Object.entries(DIMENSION_SHAPES)) {
		if (s.kind === "dimension" && !dims.includes(d)) throw new Error(`DIMENSION_SHAPES names ${d}, which DIMENSIONS no longer has`);
		if (s.kind === "dispatch-input" && !new RegExp(`^\\s+${d}:`, "m").test(nightly)) throw new Error(`DIMENSION_SHAPES names the dispatch input ${d}, which e2e-nightly.yml no longer has`);
	}
	const sweep = tree.exists("scripts/exercise/plan-sweep.mjs");

	const cells = [];
	for (const cloud of clouds)
		for (const source of sources)
			for (const placement of placements)
				for (const mgmt of management) {
					const rules = [];
					if (placement !== "dedicated") rules.push("R1");
					if (["blank", "byo-helm", "byo-iac"].includes(source)) rules.push("R2");
					if (source === "import") rules.push("R3");
					if (mgmt === "git") rules.push("R4");
					const dimsHere = Object.entries(DIMENSION_SHAPES)
						.filter(([, s]) => s.sources.includes(source) && s.placements.includes(placement) && s.management.includes(mgmt) && (s.clouds === null || s.clouds.includes(cloud)) && !(s.exclude ?? []).includes(cloud))
						.map(([d, s]) => (s.kind === "dispatch-input" ? `${d} (dispatch input)` : d));
					cells.push({ cloud, source, placement, management: mgmt, rules, real_cloud_dimensions: dimsHere, design_plan_exercise: sweep });
				}

	/** @type {Map<string, string>} */
	const newest = new Map();
	for (const rel of tree.list("demos/proofs", (r) => r.endsWith("/provision-summary.json"))) {
		const parts = rel.split("/");
		if (parts.length !== 5) continue;
		let doc;
		try {
			doc = JSON.parse(tree.read(rel));
		} catch {
			continue;
		}
		if (doc?.outcome !== "success" || typeof doc.dimension !== "string") continue;
		const key = `${parts[2]}\u0000${doc.dimension}`;
		const stamp = parts[3].replace(/[^0-9]/g, "").slice(0, 8);
		if ((newest.get(key) ?? "") < stamp) newest.set(key, stamp);
	}
	const bundles = [...newest.entries()]
		.map(([k, stamp]) => {
			const [cloud, dimension] = k.split("\u0000");
			return { cloud, dimension, newest: stamp };
		})
		.sort((a, b) => byCodeUnit(`${a.cloud}/${a.dimension}`, `${b.cloud}/${b.dimension}`));

	return {
		clouds,
		create_sources: sources,
		placement_modes: placements,
		management_modes: management,
		component_kinds: kinds,
		addons_per_cloud: addons,
		gated_knobs: offer.offers.length,
		job_types: jobTypes,
		e2e_dimensions: dims,
		shape_rules: SHAPE_RULES,
		invalid_cells: 0,
		committed_green_bundles: bundles,
		cells,
	};
}

// ── state machines ─────────────────────────────────────────────────────────────────────────

/**
 * @param {Tree} tree
 */
export function machinesSection(tree) {
	const schemaEnums = pgEnums(tree, tree.list("apps/console/lib/db/schema", (r) => r.endsWith(".ts")));
	const packageEnums = pgEnums(tree, tree.list("packages/support/src", (r) => r.endsWith(".ts")));
	const machineEnums = [...schemaEnums.keys()].filter((n) => /status|state/.test(n));
	for (const n of machineEnums) {
		if (!(n in STATE_MACHINES)) throw new Error(`the state machine ${n} (${schemaEnums.get(n)?.file}) has no row in STATE_MACHINES (scripts/exercise/lib/declarations.mjs)`);
	}
	const exerciseTests = tree.list("apps/console/tests/exercise/state").map((r) => r.split("/").pop() ?? "");
	const out = [];
	for (const [key, d] of Object.entries(STATE_MACHINES)) {
		let states = null;
		let source = null;
		if (key.startsWith("pkg:")) {
			const e = packageEnums.get(key.slice(4));
			if (!e) throw new Error(`STATE_MACHINES ${key}: no such enum under packages/support/src`);
			states = e.values;
			source = e.file;
		} else if (!key.startsWith("ts:")) {
			const e = schemaEnums.get(key);
			if (!e) throw new Error(`STATE_MACHINES names ${key}, which is no longer a pgEnum in the console schema`);
			states = e.values;
			source = e.file;
		}
		for (const t of d.terminal) if (states !== null && !states.includes(t)) throw new Error(`STATE_MACHINES ${key}: terminal state ${t} is not a value of the enum`);
		let explicit = false;
		if (d.declared) {
			if (!tree.exists(d.declared.file) || !tree.read(d.declared.file).includes(d.declared.marker)) {
				throw new Error(`STATE_MACHINES ${key}: ${d.declared.file} no longer declares ${d.declared.marker}`);
			}
			explicit = true;
			source ??= d.declared.file;
		}
		const slug = key.replace(/^(?:pkg|ts):/, "").replace(/_(?:status|state)$/, "");
		const declaredTable = `apps/console/lib/state-machines/${slug.replace(/_/g, "-")}.ts`;
		if (!explicit && tree.exists(declaredTable)) explicit = true;
		const modelBased =
			(d.model_tests ?? []).some((p) => tree.exists(p)) || exerciseTests.some((f) => f.startsWith(slug.replace(/_/g, "-")));
		out.push({
			name: d.name,
			enum: key,
			source,
			states,
			table: d.table,
			terminal: d.terminal,
			tests: d.tests,
			covered_by: { explicit_table: explicit, model_based: modelBased },
		});
	}
	return out.sort((a, b) => byCodeUnit(a.enum, b.enum));
}

/**
 * A copy of `obj` with its keys in code-unit order.
 * @template T
 * @param {Record<string, T>} obj
 * @returns {Record<string, T>}
 */
export function sortKeys(obj) {
	return Object.fromEntries(Object.entries(obj).sort((a, b) => byCodeUnit(a[0], b[0])));
}
