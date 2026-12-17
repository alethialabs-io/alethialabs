// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The CLI census's Go parsers, copied VERBATIM from scripts/check-cli-surface.mjs (PX-S1, #9378).
//
// Copied rather than imported because that script runs its census when it is loaded and exports
// nothing, and it is outside this unit's scope. A copy is a second definition of "which commands
// exist", which is the defect the census itself warns about, so the copy is held to the original
// at run time, not by review: `inventory.mjs` runs `check-cli-surface.mjs --json` and refuses when
// the runnable count this copy produces differs from the census's own (`crossCheckCensus`). The
// day the census exports these, delete this file and import them.
//
// Every function below is byte-identical to the census's, including its comments, except for the
// added `export`. Do not edit them here; edit the census, then copy.

/**
 * @typedef {object} GoCommand
 * @property {string} varName    the package-level identifier, e.g. "teamsCreateCmd"
 * @property {string} use        the Use string, e.g. "create [name]"
 * @property {string} nameToken  the first word of Use, e.g. "create"
 * @property {boolean} hidden
 * @property {boolean} runnable  has a Run or RunE
 * @property {string[]} positionals  placeholders in Use beyond the name
 * @property {string} body       the composite-literal source, for reachability seeding
 * @property {string} file
 */

/** @typedef {{read: (rel: string) => string}} Io */

/** Where a registry entry list starts: `var metaX = []cmdmeta.Meta{`. */
export const META_SLICE = /\[\]cmdmeta\.Meta\s*\{/g;



/**
 * If a Go comment, string or rune literal STARTS at `i`, the index of its LAST character; -1 when
 * nothing does.
 *
 * Extracted so the brace matcher and the signature scanner below cannot come to disagree about
 * what a `{` inside a string is. Two scanners answering that question with two rules is the same
 * defect class as two greps answering one census question — one of them is silently wrong and
 * nothing says which.
 * @param {string} src
 * @param {number} i
 * @returns {number} index of the literal's last character, or -1
 */
export function literalEnd(src, i) {
	const c = src[i];
	if (c === "/" && src[i + 1] === "/") {
		const nl = src.indexOf("\n", i);
		return nl === -1 ? src.length : nl;
	}
	if (c === "/" && src[i + 1] === "*") {
		const end = src.indexOf("*/", i + 2);
		return end === -1 ? src.length : end + 1;
	}
	if (c === "`") {
		const end = src.indexOf("`", i + 1);
		return end === -1 ? src.length : end;
	}
	if (c === '"' || c === "'") {
		for (let j = i + 1; j < src.length; j++) {
			if (src[j] === "\\") {
				j++;
				continue;
			}
			if (src[j] === c || src[j] === "\n") return j;
			if (j === src.length - 1) return j;
		}
		return src.length;
	}
	return -1;
}

/**
 * Find the matching close brace for the `{` at `open`, respecting Go string, rune and comment
 * syntax. A brace counter that does not know about `"}"` inside a Long string closes the literal
 * early and every field after it disappears — which reads as a command with no Run.
 * @param {string} src
 * @param {number} open index of the opening brace
 * @returns {number} index of the matching close brace, or -1
 */
export function matchBrace(src, open) {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const skip = literalEnd(src, i);
		if (skip !== -1) {
			i = skip;
			continue;
		}
		const c = src[i];
		if (c === "{") depth++;
		else if (c === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * Whether the `{` at `brace` opens an inline `interface`/`struct` TYPE rather than a block.
 *
 * The keyword immediately before it is the whole discriminator: `interface {` and `struct {` are
 * the only two composite type literals Go writes with a brace, and a body brace is preceded by a
 * `)`, a result type or a `}` — never by either word.
 * @param {string} src
 * @param {number} brace
 * @returns {boolean}
 */
export function opensCompositeType(src, brace) {
	let i = brace - 1;
	while (i >= 0 && /\s/.test(src[i])) i--;
	const end = i + 1;
	while (i >= 0 && /[A-Za-z0-9_]/.test(src[i])) i--;
	const word = src.slice(i + 1, end);
	return word === "interface" || word === "struct";
}

/**
 * The index of a func's BODY brace, given the `(` that opens its parameter list.
 *
 * `src.indexOf("{", declIndex)` — what this replaced (#4513) — assumes the first `{` after the
 * declaration opens the body. For a signature carrying an inline composite type it does not, and
 * the captured "body" is then the TYPE:
 *
 *     func promptGrantsAdd(c interface {
 *         memberLister
 *         teamLister
 *         roleLister
 *     }, orgID string, in grantsAddAnswers) (grantsAddAnswers, error) {
 *
 * captured three lines, so the real 110-line form was never walked and `alethia grants add` — a
 * command whose seven inputs are all asked for — reported as having no form. `map[string]interface{}`
 * in a parameter or a result does exactly the same, silently, to every func that carries one.
 * Measured on `dev` 2026-09-09: ELEVEN top-level funcs in apps/cli/cmd had their body cut short —
 * nine on a `map[string]interface{}`, two on an inline `interface{…}` — and three lanes were then
 * specced from the resulting number.
 *
 * So: walk the signature from the parameter list, skip every balanced literal inside it, and take
 * the first `{` that is outside every paren and bracket AND is not introduced by
 * `interface`/`struct`. Scanning "from the closing paren of the parameter list" is not enough on
 * its own — the RESULT may be a `map[string]interface{}` too.
 * @param {string} src
 * @param {number} parenOpen index of the `(` opening the parameter list
 * @returns {number} index of the body's `{`, or -1
 */
export function funcBodyOpen(src, parenOpen) {
	let paren = 0;
	let bracket = 0;
	for (let i = parenOpen; i < src.length; i++) {
		const skip = literalEnd(src, i);
		if (skip !== -1) {
			i = skip;
			continue;
		}
		const c = src[i];
		if (c === "(") paren++;
		else if (c === ")") paren--;
		else if (c === "[") bracket++;
		else if (c === "]") bracket--;
		else if (c === "{") {
			if (paren <= 0 && bracket <= 0 && !opensCompositeType(src, i)) return i;
			const close = matchBrace(src, i);
			if (close === -1) return -1;
			i = close;
		}
	}
	return -1;
}

/**
 * Every `var xCmd = &cobra.Command{…}` in package `cmd`.
 *
 * Measured 2026-09-08: all 156 command literals in apps/cli/cmd are written in exactly this shape,
 * with none built inline inside an AddCommand call — so this parse sees the whole tree rather than
 * a convenient subset of it. `parseCommands` reports what it found; the CALLER refuses a zero.
 * @param {Io} io
 * @param {string[]} files repo-relative .go paths
 * @returns {Map<string, GoCommand>} keyed on the variable name
 */
export function parseCommands(io, files) {
	/** @type {Map<string, GoCommand>} */
	const cmds = new Map();
	const decl = /^var\s+([A-Za-z0-9_]+)\s*=\s*&cobra\.Command\{/gm;
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(decl)) {
			const open = src.indexOf("{", m.index + m[0].length - 1);
			const close = matchBrace(src, open);
			if (close === -1) continue;
			const body = src.slice(open, close + 1);
			const use = /(?:^|[\n{,])\s*Use:\s*(?:"((?:[^"\\]|\\.)*)"|`([^`]*)`)/.exec(body);
			const useText = use ? (use[1] ?? use[2] ?? "") : "";
			const parts = useText.trim().split(/\s+/).filter(Boolean);
			cmds.set(m[1], {
				varName: m[1],
				use: useText,
				nameToken: parts[0] ?? "",
				hidden: /(?:^|[\n{,])\s*Hidden:\s*true/.test(body),
				runnable: /(?:^|[\n{,])\s*RunE?:/.test(body),
				positionals: parts.slice(1).filter((p) => /^[[<]/.test(p)),
				body,
				file,
			});
		}
	}
	return cmds;
}

/**
 * Parent → children edges, from every `parent.AddCommand(a, b, c)` in the package AND from every
 * REGISTRATION HELPER that hides one.
 *
 * The second half is not a refinement, it is the difference between seeing the break-glass group
 * and not seeing it. Measured 2026-09-08: a direct-`AddCommand`-only parse left THIRTEEN command
 * literals with no parent — the whole `ops` group — because `ops_approve.go` registers its verbs
 * through `registerOpsVerb(opsApproveCmd)`, a one-argument helper whose body does the AddCommand.
 * The parse was not wrong about the code it read; it was silently reading less of the tree than it
 * appeared to, and a form-coverage ratio that quietly omits a noun group is exactly the number
 * #4373 says not to publish. It was found by cross-checking the literal count against the edge
 * count, which is why the caller reports any REMAINING orphans rather than dropping them.
 *
 * A helper qualifies when its body registers one of its OWN PARAMETERS onto a package-level
 * command — `func f(cmd *cobra.Command) { opsCmd.AddCommand(cmd) }`. That is a shape, not a name,
 * so a second group inventing its own registrar joins without an edit here.
 * @param {Io} io
 * @param {string[]} files
 * @param {Map<string, string>} funcs top-level function bodies, for the helper pass
 * @returns {{edges: Map<string, string[]>, registrars: Map<string, string>}}
 */
export function parseEdges(io, files, funcs) {
	/** @type {Map<string, string[]>} */
	const edges = new Map();
	/** @param {string} parent @param {string[]} kids */
	const add = (parent, kids) => {
		if (kids.length > 0) edges.set(parent, [...(edges.get(parent) ?? []), ...kids]);
	};

	// Pass 1 — registration helpers: name → the package-level command they register onto.
	/** @type {Map<string, string>} */
	const registrars = new Map();
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/^func\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)/gm)) {
			const body = funcs.get(m[1]);
			if (body === undefined) continue;
			const params = m[2]
				.split(",")
				.map((p) => p.trim().split(/\s+/)[0])
				.filter((p) => /^[A-Za-z0-9_]+$/.test(p));
			for (const reg of body.matchAll(/([A-Za-z0-9_]+)\.AddCommand\(\s*([A-Za-z0-9_]+)\s*\)/g)) {
				if (params.includes(reg[2])) registrars.set(m[1], reg[1]);
			}
		}
	}

	// Pass 2 — direct edges, and calls to the helpers found above.
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/([A-Za-z0-9_]+)\.AddCommand\(([^)]*)\)/g)) {
			add(
				m[1],
				m[2]
					.split(",")
					.map((s) => s.trim())
					.filter((s) => /^[A-Za-z0-9_]+$/.test(s)),
			);
		}
		for (const [helper, parent] of registrars) {
			for (const call of src.matchAll(new RegExp(`\\b${helper}\\(\\s*([A-Za-z0-9_]+)\\s*\\)`, "g"))) {
				if (call[1] !== undefined) add(parent, [call[1]]);
			}
		}
	}
	return { edges, registrars };
}

/**
 * Every callable-by-name body in package `cmd`, for the reachability closure. THREE shapes.
 *
 *   func name(…) { … }          the ordinary declaration
 *   var name = func(…) { … }    the package-level indirection (see below)
 *   var name = otherName        an alias to one of the two above
 *
 * The second and third are a RESOLVED blind spot, not a refinement. The CLI writes every seam its
 * tests substitute as a package-level `var` holding a func literal — `runHuhForm`, `askChoice`,
 * `confirm`, `askLine`, `askYesNo`, `askKeyValue`, `promptTokenCreate`, `selectServiceToken`,
 * `promptConfigSet` — and `runHuhForm` is the thing that actually runs a `huh` form. A closure
 * that stopped at `^func` therefore could not see the form kit through the one indirection the
 * whole package uses to reach it, and reported SHIPPED forms as missing (#4513).
 *
 * What is still not followed, stated rather than left to be inferred:
 *
 *   * METHODS (`func (r recv) name(…)`). A receiver makes the call site `x.name(…)`, which a
 *     name-based closure cannot resolve to one declaration; pretending otherwise adds edges that
 *     are not there.
 *   * An indirection whose right-hand side is not a func literal and not a package-local name —
 *     `var exitFunc = os.Exit`, a struct field, a map of funcs. Resolving one means resolving a
 *     value, which is a different program from this one.
 *
 * Both leave the numerator a FLOOR, and the header says so beside the number.
 * @param {Io} io
 * @param {string[]} files
 * @returns {Map<string, string>} function name → body source
 */
export function parseFuncs(io, files) {
	/** @type {Map<string, string>} */
	const funcs = new Map();
	const decl = /^(?:func\s+([A-Za-z0-9_]+)\s*\(|var\s+([A-Za-z0-9_]+)\s*=\s*func\s*\()/gm;
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(decl)) {
			const name = m[1] ?? m[2];
			if (name === undefined) continue;
			const open = funcBodyOpen(src, m.index + m[0].length - 1);
			if (open === -1) continue;
			const close = matchBrace(src, open);
			if (close === -1) continue;
			funcs.set(name, src.slice(open, close + 1));
		}
	}
	// Pass 2 — the aliases, after every body is known: `var askEnvironmentSpec = promptEnvironmentSpec`
	// is the same indirection one step further out, and the target may be declared in any file. It
	// resolves ONLY to a name this parse already holds, so `var exitFunc = os.Exit` gets no edge
	// rather than a wrong one.
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/^var\s+([A-Za-z0-9_]+)\s*=\s*([A-Za-z0-9_]+)\s*$/gm)) {
			const body = funcs.get(m[2]);
			if (body === undefined || funcs.has(m[1])) continue;
			funcs.set(m[1], body);
		}
	}
	return funcs;
}

/**
 * The commands a user can reach, by a walk from `rootCmd` over the parsed `AddCommand` edges: every
 * command below the root except a literal `Hidden: true` one, cobra's own `help` and `completion`,
 * and everything beneath those. Shared by counters 2 and 5 so the two cannot disagree about which
 * commands exist.
 * @param {Map<string, GoCommand>} cmds
 * @param {Map<string, string[]>} edges
 * @returns {{reachable: Array<{cmd: GoCommand, path: string, ancestors: string[]}>, visited: Set<string>}}
 */
export function reachableCommands(cmds, edges) {
	/** @type {Array<{varName: string, path: string[], ancestors: string[]}>} */
	const stack = [{ varName: "rootCmd", path: [], ancestors: [] }];
	/** @type {Array<{cmd: GoCommand, path: string, ancestors: string[]}>} */
	const reachable = [];
	const visited = new Set();
	while (stack.length > 0) {
		const item = stack.pop();
		if (item === undefined) break;
		if (visited.has(item.varName)) continue;
		visited.add(item.varName);
		const cmd = cmds.get(item.varName);
		if (cmd === undefined) continue;
		const isRoot = item.varName === "rootCmd";
		if (!isRoot) {
			if (cmd.hidden || cmd.nameToken === "help" || cmd.nameToken === "completion") continue;
			reachable.push({ cmd, path: ["alethia", ...item.path, cmd.nameToken].join(" "), ancestors: item.ancestors });
		}
		for (const child of edges.get(item.varName) ?? []) {
			stack.push({
				varName: child,
				path: isRoot ? [] : [...item.path, cmd.nameToken],
				ancestors: isRoot ? [] : [...item.ancestors, item.varName],
			});
		}
	}
	return { reachable, visited };
}

/**
 * Every registry entry in the package: each top-level `{…}` inside a `[]cmdmeta.Meta{…}` literal,
 * with its path and how many examples it writes down. Comments and strings between and inside
 * entries are skipped with the same `literalEnd` the brace matcher uses, so a `{` in a note cannot
 * open a phantom entry.
 * @param {Io} io
 * @param {string[]} files repo-relative .go paths
 * @returns {MetaEntry[]}
 */
export function parseRegistry(io, files) {
	/** @type {MetaEntry[]} */
	const out = [];
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(META_SLICE)) {
			const open = (m.index ?? 0) + m[0].length - 1;
			const close = matchBrace(src, open);
			if (close === -1) continue;
			for (let i = open + 1; i < close; i++) {
				const skip = literalEnd(src, i);
				if (skip !== -1) {
					i = skip;
					continue;
				}
				if (src[i] !== "{") continue;
				const end = matchBrace(src, i);
				if (end === -1 || end > close) break;
				const body = src.slice(i, end + 1);
				i = end;
				const path = /\bPath:\s*"((?:[^"\\]|\\.)*)"/.exec(body);
				if (path === null) continue;
				let examples = 0;
				let unreadable = false;
				const ex = /\bExamples:\s*/.exec(body);
				if (ex !== null) {
					const after = body.slice(ex.index + ex[0].length);
					const lit = /^\[\]cmdmeta\.Example\s*\{/.exec(after);
					if (lit === null) {
						unreadable = true;
					} else {
						const litOpen = ex.index + ex[0].length + lit[0].length - 1;
						const litClose = matchBrace(body, litOpen);
						const inner = litClose === -1 ? "" : body.slice(litOpen, litClose + 1);
						examples = [...inner.matchAll(/\bCmd:\s*["`]/g)].length;
						unreadable = litClose === -1;
					}
				}
				out.push({ path: path[1], examples, unreadable, file });
			}
		}
	}
	return out;
}
