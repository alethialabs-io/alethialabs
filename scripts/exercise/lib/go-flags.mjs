// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The CLI section's FLAG scan: which flags each cobra command variable in package `cmd` declares.
//
// A scan that reads only `<cmdVar>.Flags().X("name", …)` sees less than half the surface (#9420).
// The CLI writes most of its shared flags through a same-package HELPER that takes the command —
// `addYesFlag(xCmd, &v)`, `addJobSelectorFlags(xCmd, &sel)`, `registerOpsVerb(xCmd)` — and many
// of those helpers take the flag's NAME from a spec table (`f.Flag` for each entry of
// `jobSelectorFields`, `mustShellField("alethia", shellKeyOutput).Flag`) or from another package's
// constant (`cmdmeta.DryRunFlag`). This file follows each of those, by shape rather than by name:
//
//   * a HELPER is any top-level func with a `*cobra.Command` parameter. Its declarations on that
//     parameter, and its calls to other helpers passing that parameter on, are its EFFECT; a call
//     `helper(xCmd, …)` applies the effect to `xCmd`. Helpers nest (addOpsYesFlag → addYesFlag).
//   * a RECEIVER is a command variable, a `*cobra.Command` parameter, a local bound by
//     `for _, c := range []*cobra.Command{a, b}`, or a local alias `c := aCmd`.
//   * a NAME is a string literal; a constant of the CLI module (`DryRunFlag`, `cmdmeta.DryRunFlag`);
//     or `<v>.Flag` where `<v>` is bound in the same body by `for _, v := range T`, `v := T[i]`, or
//     `v := mustXField("<command>", KEY)`, and `T` is a package-level `[]X{…}` table whose entries
//     carry `Flag: "<literal>"`. An entry that names a `Command:` applies only to the command whose
//     path that is (the `opsFields` shape: one table, filtered per verb).
//
// What is still NOT followed, stated rather than left to be inferred: methods (`func (r T) f(cmd
// *cobra.Command)`), a receiver bound to anything other than the forms above (`group.Commands()`),
// and a name built at run time. Each such declaration is counted in `computed` and named nowhere,
// so the per-command lists are a FLOOR and the header number says how far below.

import { META_SLICE, funcBodyOpen, literalEnd, matchBrace } from "./go-parse.mjs";

export const FLAG_DECL =
	/^(?:String|Bool|Int|Int8|Int16|Int32|Int64|Uint|Uint8|Uint16|Uint32|Uint64|Float32|Float64|Duration|StringArray|StringSlice|IntSlice|Int32Slice|Int64Slice|UintSlice|Float32Slice|Float64Slice|BoolSlice|DurationSlice|Count|StringToString|StringToInt|IP|IPSlice|IPMask|IPNet|BytesHex|BytesBase64)?(?:Var)?P?$/;

/** @typedef {{read: (rel: string) => string}} Io */

/**
 * A flag name as declared: a literal, a table (filtered per command at attribution), or unknown.
 * @typedef {{lit: string} | {table: TableEntry[]} | {computed: true}} NameSpec
 */

/** @typedef {{flag: string, command: string|null, key: string|null}} TableEntry */

/**
 * One declaration: which receiver, persistent or not, and the name.
 * @typedef {{target: string, persistent: boolean, name: NameSpec, guards: Guard[]}} Effect
 */

/**
 * The argument text of the call whose `(` is at `open`, Go literals respected.
 * @param {string} src
 * @param {number} open
 * @returns {string}
 */
export function goCallArgs(src, open) {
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
 * Split call-argument text on its TOP-LEVEL commas: a comma inside a nested call, a composite
 * literal or a string does not split.
 * @param {string} args
 * @returns {string[]} trimmed arguments
 */
export function splitArgs(args) {
	const out = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < args.length; i++) {
		const skip = literalEnd(args, i);
		if (skip !== -1) {
			i = skip;
			continue;
		}
		const c = args[i];
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") depth--;
		else if (c === "," && depth === 0) {
			out.push(args.slice(start, i).trim());
			start = i + 1;
		}
	}
	const last = args.slice(start).trim();
	if (last !== "") out.push(last);
	return out;
}

/**
 * The parameter names of a Go parameter list, with the type each one has. `a, b *cobra.Command`
 * gives both names the type written once after them.
 * @param {string} list the text between the parentheses
 * @returns {Array<{name: string, type: string}>}
 */
export function goParams(list) {
	const parts = splitArgs(list);
	/** @type {Array<{name: string, type: string}>} */
	const out = parts.map((p) => {
		const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.+))?$/s.exec(p);
		return { name: m?.[1] ?? "", type: m?.[2]?.trim() ?? "" };
	});
	for (let i = out.length - 2; i >= 0; i--) if (out[i].type === "") out[i].type = out[i + 1].type;
	return out;
}

/**
 * Every top-level `func name(…) {…}` (not methods), each with its parameters and body. A name may
 * repeat — Go allows any number of `init` — so this is a list, not a map.
 * @param {Io} io
 * @param {string[]} files
 * @returns {Array<{name: string, params: Array<{name: string, type: string}>, body: string}>}
 */
export function topLevelFuncs(io, files) {
	const out = [];
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/^func\s+([A-Za-z0-9_]+)\s*\(/gm)) {
			const parenOpen = (m.index ?? 0) + m[0].length - 1;
			const open = funcBodyOpen(src, parenOpen);
			if (open === -1) continue;
			const close = matchBrace(src, open);
			if (close === -1) continue;
			out.push({ name: m[1], params: goParams(goCallArgs(src, parenOpen)), body: src.slice(open, close + 1) });
		}
	}
	return out;
}

/**
 * Every package-level `var T = []X{…}` table, as the top-level text of each entry (nested literals
 * blanked). The flag tables and the catalog guards below are both read from this.
 * @param {Io} io
 * @param {string[]} files
 * @returns {Map<string, string[]>}
 */
export function packageTables(io, files) {
	/** @type {Map<string, string[]>} */
	const tables = new Map();
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/^var\s+([A-Za-z0-9_]+)\s*=\s*\[\][A-Za-z0-9_.]+\s*\{/gm)) {
			const open = (m.index ?? 0) + m[0].length - 1;
			const close = matchBrace(src, open);
			if (close === -1) continue;
			/** @type {string[]} */
			const entries = [];
			for (let i = open + 1; i < close; i++) {
				const skip = literalEnd(src, i);
				if (skip !== -1) {
					i = skip;
					continue;
				}
				if (src[i] !== "{") continue;
				const end = matchBrace(src, i);
				if (end === -1 || end > close) break;
				entries.push(topLevelOf(src.slice(i, end + 1)));
				i = end;
			}
			tables.set(m[1], entries);
		}
	}
	return tables;
}

/**
 * The tables whose entries carry a `Flag:` — a literal, or a constant `consts` resolves. An entry
 * with no `Flag:` (a positional argument row) is dropped; `Command:` and `Key:` are kept to filter by.
 * @param {Map<string, string[]>} raw from `packageTables`
 * @param {Map<string, string|null>} consts
 * @returns {Map<string, TableEntry[]>}
 */
export function flagTables(raw, consts) {
	/** @type {Map<string, TableEntry[]>} */
	const tables = new Map();
	const value = (body, field) => {
		const m = new RegExp(`\\b${field}:\\s*(?:"([^"]+)"|([A-Za-z0-9_.]+))`).exec(body);
		if (m === null) return null;
		if (m[1] !== undefined) return m[1];
		const v = consts.get(m[2].split(".").at(-1) ?? "");
		return typeof v === "string" ? v : null;
	};
	for (const [name, bodies] of raw) {
		/** @type {TableEntry[]} */
		const entries = [];
		for (const body of bodies) {
			const flag = value(body, "Flag");
			if (flag === null) continue;
			entries.push({ flag, command: value(body, "Command"), key: /\bKey:\s*([A-Za-z0-9_.]+)/.exec(body)?.[1] ?? null });
		}
		if (entries.length > 0) tables.set(name, entries);
	}
	return tables;
}

/**
 * A CATALOG GUARD: `if a, ok := lookup(path); ok && !a.ReadOnly { … }`, where `lookup` is a
 * top-level func that ranges over a package table and returns the entry whose `Command` equals its
 * argument. What the block registers applies to a command only when the command's catalog entry
 * exists and the field holds (`Field: true` written in the entry; `!` inverts).
 *
 * This is the shape `registerOpsVerb` uses to give `--yes` only to a mutating verb and `--wait` only
 * to one that queues a job. Read as unconditional, every ops verb would list both, and a list that
 * claims a flag the binary refuses is worse than one that misses it.
 * @typedef {{table: string, field: string, negate: boolean}} Guard
 */

/**
 * Each catalog guard in `body` with the span of the block it guards.
 * @param {string} body
 * @param {Map<string, string>} lookups lookup func name → the table it ranges over
 * @returns {Array<{start: number, end: number, guard: Guard}>}
 */
function catalogGuards(body, lookups) {
	const out = [];
	const re = /\bif\s+([A-Za-z0-9_]+)\s*,\s*ok\s*:=\s*([A-Za-z0-9_]+)\([^)]*\)\s*;\s*ok\s*&&\s*(!?)\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s*\{/g;
	for (const m of body.matchAll(re)) {
		const table = lookups.get(m[2]);
		if (table === undefined || m[4] !== m[1]) continue;
		const open = (m.index ?? 0) + m[0].length - 1;
		const end = matchBrace(body, open);
		if (end !== -1) out.push({ start: open, end, guard: { table, field: m[5], negate: m[3] === "!" } });
	}
	return out;
}

/**
 * A composite literal's text with every NESTED `{…}` blanked, so a field of an inner literal is not
 * read as the entry's own.
 * @param {string} lit text starting with `{` and ending with its `}`
 * @returns {string}
 */
function topLevelOf(lit) {
	let out = "";
	for (let i = 0; i < lit.length; i++) {
		if (i > 0 && lit[i] === "{") {
			const end = matchBrace(lit, i);
			if (end === -1) break;
			i = end;
			continue;
		}
		out += lit[i];
	}
	return out;
}

/**
 * The string constants of the CLI module, by bare name: `const X = "v"` and `X = "v"` rows of a
 * `const (…)` block. A name two packages define with different values maps to null (ambiguous).
 * @param {Io} io
 * @param {string[]} files every non-test .go file under apps/cli
 * @returns {Map<string, string|null>}
 */
export function stringConstants(io, files) {
	/** @type {Map<string, string|null>} */
	const out = new Map();
	const put = (k, v) => out.set(k, out.has(k) && out.get(k) !== v ? null : v);
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/^const\s+([A-Za-z0-9_]+)(?:\s+[A-Za-z0-9_.]+)?\s*=\s*"([^"\\]*)"\s*(?:\/\/.*)?$/gm)) put(m[1], m[2]);
		for (const block of src.matchAll(/^const\s*\(([\s\S]*?)^\)/gm)) {
			for (const m of block[1].matchAll(/^\s*([A-Za-z0-9_]+)(?:\s+[A-Za-z0-9_.]+)?\s*=\s*"([^"\\]*)"\s*(?:\/\/.*)?$/gm)) put(m[1], m[2]);
		}
	}
	return out;
}

/**
 * Resolve the NAME argument of a declaration to a literal, a table, or nothing.
 * @param {string} expr the argument text
 * @param {string} body the enclosing function body, where `<v>.Flag`'s `v` is bound
 * @param {{tables: Map<string, TableEntry[]>, consts: Map<string, string|null>}} ctx
 * @returns {NameSpec}
 */
export function resolveName(expr, body, ctx) {
	const lit = /^"((?:[^"\\]|\\.)*)"$/.exec(expr);
	if (lit !== null) return { lit: lit[1] };
	const konst = /^(?:[A-Za-z0-9_]+\.)?([A-Za-z0-9_]+)$/.exec(expr);
	if (konst !== null && !expr.endsWith(".Flag")) {
		const v = ctx.consts.get(konst[1]);
		return typeof v === "string" ? { lit: v } : { computed: true };
	}
	const field = /^([A-Za-z0-9_]+)\.Flag$/.exec(expr);
	if (field === null) return { computed: true };
	const v = field[1];
	const ranged = new RegExp(`\\bfor\\s+_\\s*,\\s*${v}\\s*:=\\s*range\\s+([A-Za-z0-9_]+)\\s*\\{`).exec(body);
	if (ranged !== null) {
		const t = ctx.tables.get(ranged[1]);
		return t === undefined ? { computed: true } : { table: t };
	}
	// `a, b := T[0], T[1]` and `v := T[2]`: the index on the same side as the name.
	for (const m of body.matchAll(/^[ \t]*([A-Za-z0-9_, \t]+?)[ \t]*:?=[ \t]*(.+)$/gm)) {
		const names = m[1].split(",").map((s) => s.trim());
		const at = names.indexOf(v);
		if (at === -1) continue;
		const rhs = splitArgs(m[2]);
		const r = rhs.length === names.length ? rhs[at] : names.length === 1 ? m[2].trim() : "";
		const idx = /^([A-Za-z0-9_]+)\[(\d+)\]$/.exec(r);
		if (idx !== null) {
			const e = ctx.tables.get(idx[1])?.[Number(idx[2])];
			return e === undefined ? { computed: true } : { lit: e.flag };
		}
		const must = /^[A-Za-z0-9_]+\(\s*"([^"]+)"\s*,\s*([A-Za-z0-9_.]+)\s*\)$/.exec(r);
		if (must !== null) {
			for (const entries of ctx.tables.values()) {
				const e = entries.find((x) => x.command === must[1] && x.key === must[2]);
				if (e !== undefined) return { lit: e.flag };
			}
		}
		return { computed: true };
	}
	return { computed: true };
}

/**
 * The receivers a body can name, beyond the command variables themselves: `*cobra.Command`
 * parameters (as `param:<i>`), `for _, c := range []*cobra.Command{a, b}` loop variables, and
 * `c := aCmd` aliases.
 * @param {string} body
 * @param {Array<{name: string, type: string}>} params
 * @param {Set<string>} cmdVars
 * @returns {(ident: string) => string[]|null} targets, or null when the ident is not a receiver
 */
function receivers(body, params, cmdVars) {
	/** @type {Map<string, string[]>} */
	const bound = new Map();
	params.forEach((p, i) => {
		if (p.type === "*cobra.Command") bound.set(p.name, [`param:${i}`]);
	});
	for (const m of body.matchAll(/\bfor\s+_\s*,\s*([A-Za-z0-9_]+)\s*:=\s*range\s+\[\]\*cobra\.Command\s*\{([^}]*)\}/g)) {
		const list = m[2].split(",").map((s) => s.trim()).filter((s) => cmdVars.has(s));
		if (list.length > 0) bound.set(m[1], list);
	}
	for (const m of body.matchAll(/^\s*([A-Za-z0-9_]+)\s*:=\s*([A-Za-z0-9_]+)\s*$/gm)) {
		if (cmdVars.has(m[2])) bound.set(m[1], [m[2]]);
	}
	return (ident) => (cmdVars.has(ident) ? [ident] : (bound.get(ident) ?? null));
}

/**
 * Flag declarations per command variable, following helpers, loop receivers and spec tables.
 * @param {Io} io
 * @param {string[]} files the non-test .go files of package `cmd`
 * @param {Set<string>} cmdVars every `var xCmd = &cobra.Command{…}`
 * @param {{consts?: Map<string, string|null>, pathOf?: (cmdVar: string) => string|undefined}} [opts]
 *   `consts` — the CLI module's string constants; `pathOf` — a command's full path, for tables
 *   whose entries name the command they belong to
 * @returns {{flags: Map<string, string[]>, computed: number}} `*--x` marks a persistent flag
 */
export function scanFlags(io, files, cmdVars, opts = {}) {
	const consts = opts.consts ?? new Map();
	const raw = packageTables(io, files);
	const ctx = { tables: flagTables(raw, consts), consts };
	/** @type {Map<string, string[]>} */
	const specs = new Map();
	for (const file of files) {
		const src = io.read(file);
		for (const m of src.matchAll(/^var\s+([A-Za-z0-9_]+)\s*=\s*spec\.Spec\{/gm)) {
			const open = src.indexOf("{", m.index);
			const close = matchBrace(src, open);
			if (close === -1) continue;
			// A field's `Flag:` is a literal or a constant (`Flag: applyKeyTimeout`); one that resolves
			// to neither is dropped here and counted nowhere, as before.
			const names = [...src.slice(open, close + 1).matchAll(/\bFlag:\s*(?:"([^"]+)"|([A-Za-z0-9_.]+))/g)]
				.map((f) => f[1] ?? consts.get(f[2].split(".").at(-1) ?? ""))
				.filter((f) => typeof f === "string");
			specs.set(m[1], names);
		}
	}
	const funcs = topLevelFuncs(io, files);
	// The catalog lookups a guard may call: a func ranging over a package table and matching its
	// argument against an entry's `Command`.
	/** @type {Map<string, string>} */
	const lookups = new Map();
	for (const f of funcs) {
		const ranged = /\bfor\s+_\s*,\s*([A-Za-z0-9_]+)\s*:=\s*range\s+([A-Za-z0-9_]+)\s*\{/.exec(f.body);
		if (ranged === null || !raw.has(ranged[2])) continue;
		if (f.params.some((p) => new RegExp(`\\b${ranged[1]}\\.Command\\s*==\\s*${p.name}\\b`).test(f.body))) lookups.set(f.name, ranged[2]);
	}
	/** @type {Map<string, Array<{name: string, params: Array<{name: string, type: string}>, body: string}>>} */
	const helpers = new Map();
	for (const f of funcs) {
		if (f.params.some((p) => p.type === "*cobra.Command")) helpers.set(f.name, [...(helpers.get(f.name) ?? []), f]);
	}

	/** @type {Map<string, Effect[]>} */
	const memo = new Map();
	/** @type {Set<string>} */
	const active = new Set();

	/**
	 * The effects of one body, each on a command variable or on `param:<i>`.
	 * @param {string} body
	 * @param {Array<{name: string, type: string}>} params
	 * @returns {Effect[]}
	 */
	const effectsOf = (body, params) => {
		const resolve = receivers(body, params, cmdVars);
		const spans = catalogGuards(body, lookups);
		/** @param {number} at @returns {Guard[]} */
		const guardsAt = (at) => spans.filter((g) => g.start < at && at < g.end).map((g) => g.guard);
		/** @type {Effect[]} */
		const out = [];
		const unresolved = (persistent) => out.push({ target: "?", persistent, name: { computed: true }, guards: [] });
		// A FlagSet held in a local — `f := xCmd.Flags()` — declares on the command it came from.
		/** @type {Map<string, {recv: string, persistent: boolean}>} */
		const sets = new Map();
		for (const m of body.matchAll(/^[ \t]*([A-Za-z0-9_]+)\s*:=\s*([A-Za-z0-9_]+)\.(Persistent)?Flags\(\)\s*$/gm)) {
			sets.set(m[1], { recv: m[2], persistent: m[3] !== undefined });
		}
		const decls = [
			...[...body.matchAll(/\b([A-Za-z0-9_]+)\.(Persistent)?Flags\(\)\.([A-Za-z0-9]+)\(/g)].map((m) => ({
				recv: m[1],
				persistent: m[2] !== undefined,
				method: m[3],
				at: m.index ?? 0,
				open: (m.index ?? 0) + m[0].length - 1,
			})),
			...[...body.matchAll(/(?<![.A-Za-z0-9_])([A-Za-z0-9_]+)\.([A-Za-z0-9]+)\(/g)]
				.filter((m) => sets.has(m[1]))
				.map((m) => ({
					recv: sets.get(m[1])?.recv ?? "",
					persistent: sets.get(m[1])?.persistent ?? false,
					method: m[2],
					at: m.index ?? 0,
					open: (m.index ?? 0) + m[0].length - 1,
				})),
		];
		for (const d of decls) {
			if (d.method === "" || !FLAG_DECL.test(d.method)) continue;
			const targets = resolve(d.recv);
			const persistent = d.persistent;
			if (targets === null) {
				unresolved(persistent);
				continue;
			}
			const args = splitArgs(goCallArgs(body, d.open));
			const name = resolveName(args[d.method.includes("Var") ? 1 : 0] ?? "", body, ctx);
			const guards = guardsAt(d.at);
			for (const target of targets) out.push({ target, persistent, name, guards });
		}
		for (const m of body.matchAll(/\bspec\.Register(Persistent)?Flags\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\)/g)) {
			const targets = resolve(m[2]);
			const names = specs.get(m[3]);
			const persistent = m[1] !== undefined;
			if (targets === null || names === undefined) {
				unresolved(persistent);
				continue;
			}
			const guards = guardsAt(m.index ?? 0);
			for (const target of targets) for (const lit of names) out.push({ target, persistent, name: { lit }, guards });
		}
		for (const m of body.matchAll(/(?<![.A-Za-z0-9_])([A-Za-z0-9_]+)\(/g)) {
			const defs = helpers.get(m[1]);
			if (defs === undefined) continue;
			const args = splitArgs(goCallArgs(body, (m.index ?? 0) + m[0].length - 1));
			const here = guardsAt(m.index ?? 0);
			for (const def of defs) {
				// Only what the helper does to its PARAMETERS travels to the call site. What it does to a
				// named command, or to a receiver it cannot resolve, is counted once, when the helper's
				// own body is scanned as a root below.
				for (const e of helperEffects(def)) {
					if (!e.target.startsWith("param:")) continue;
					const targets = resolve(args[Number(e.target.slice(6))] ?? "");
					const guards = [...here, ...e.guards];
					if (targets === null) out.push({ ...e, target: "?", guards });
					else for (const target of targets) out.push({ ...e, target, guards });
				}
			}
		}
		return out;
	};

	/**
	 * A helper's effects, memoised; a recursive helper contributes nothing on re-entry.
	 * @param {{name: string, params: Array<{name: string, type: string}>, body: string}} def
	 * @returns {Effect[]}
	 */
	const helperEffects = (def) => {
		const key = `${def.name}\u0000${def.body.length}\u0000${def.body.slice(0, 200)}`;
		const hit = memo.get(key);
		if (hit !== undefined) return hit;
		if (active.has(key)) return [];
		active.add(key);
		const out = effectsOf(def.body, def.params);
		active.delete(key);
		memo.set(key, out);
		return out;
	};

	/** @type {Map<string, Set<string>>} */
	const flags = new Map();
	let computed = 0;
	const add = (cmd, persistent, name) => {
		if (!flags.has(cmd)) flags.set(cmd, new Set());
		flags.get(cmd)?.add(`${persistent ? "*" : ""}--${name}`);
	};
	/**
	 * Whether every guard on an effect holds for the command at `path`. A command with no path (not
	 * reachable) or no catalog entry fails the guard: nothing says the block runs for it.
	 * @param {Guard[]} guards
	 * @param {string|undefined} path
	 * @returns {boolean}
	 */
	const holds = (guards, path) =>
		guards.every((g) => {
			const entry = path === undefined ? undefined : raw.get(g.table)?.find((b) => new RegExp(`\\bCommand:\\s*"${path}"`).test(b));
			if (entry === undefined) return false;
			const set = new RegExp(`\\b${g.field}:\\s*true\\b`).test(entry);
			return g.negate ? !set : set;
		});
	// Every body is a root. An effect on a helper's PARAMETER is skipped here: it reaches a command
	// through the helper's call sites, above.
	for (const f of funcs) {
		for (const e of effectsOf(f.body, f.params)) {
			if (e.target.startsWith("param:")) continue;
			if (e.target === "?" || "computed" in e.name) {
				computed++;
				continue;
			}
			const path = opts.pathOf?.(e.target);
			if (!holds(e.guards, path)) continue;
			if ("lit" in e.name) {
				add(e.target, e.persistent, e.name.lit);
				continue;
			}
			const scoped = e.name.table.some((x) => x.command !== null);
			for (const x of e.name.table) {
				if (scoped && path !== undefined && x.command !== path) continue;
				add(e.target, e.persistent, x.flag);
			}
		}
	}
	/** @type {Map<string, string[]>} */
	const out = new Map();
	for (const [cmd, set] of flags) out.set(cmd, [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
	return { flags: out, computed };
}

/**
 * The flag the command REGISTRY adds: `cmdmeta.Registry.Apply` registers `--dry-run` on every
 * command whose `[]cmdmeta.Meta{…}` entry declares a dry-run level other than `DryRunNone`.
 * @param {Io} io
 * @param {string[]} files
 * @returns {Map<string, string[]>} full command path ("alethia sso create") → flags
 */
export function registryFlags(io, files) {
	/** @type {Map<string, string[]>} */
	const out = new Map();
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
				const entry = topLevelOf(src.slice(i, end + 1));
				i = end;
				const path = /\bPath:\s*"([^"]+)"/.exec(entry)?.[1];
				const dry = /\bDryRun:\s*([A-Za-z0-9_.]+)/.exec(entry)?.[1];
				if (path !== undefined && dry !== undefined && !dry.endsWith("DryRunNone")) out.set(path, ["--dry-run"]);
			}
		}
	}
	return out;
}
